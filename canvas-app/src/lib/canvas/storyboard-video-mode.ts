import type { VideoModelSpec } from "@/lib/video/video-model-spec";
import type { CanvasCharacterProfile } from "@/types/canvas";

export type StoryboardVideoRefMode = "fl" | "ref";

/**
 * 计算单镜实际提交的视频参考模式：
 * - 分镜天生是「首帧图生视频」，默认 `fl`（首帧锁定），绝不继承画布多图参考的全局习惯；
 * - 遇到首帧与音频互斥的模型（如 vendorC-h3 `framesExclusive: true`）且该镜绑定了角色参考音色：
 *   默认自动切为 `ref` 保留音色参考（Option A），并可通过 `rowModeOverride = "fl"` 单镜改回锁首帧（跳过参考音）。
 */
export function resolveEffectiveStoryboardVideoMode({
    preferredMode,
    hasRefAudio,
    spec,
    rowModeOverride,
}: {
    preferredMode?: StoryboardVideoRefMode;
    hasRefAudio: boolean;
    spec?: VideoModelSpec | null;
    rowModeOverride?: StoryboardVideoRefMode;
}): {
    mode: StoryboardVideoRefMode;
    sendRefAudio: boolean;
    autoSwitchedForAudio: boolean;
} {
    const base: StoryboardVideoRefMode = rowModeOverride || preferredMode || "fl";
    if (spec?.refs?.firstLastOnly) {
        return { mode: "fl", sendRefAudio: false, autoSwitchedForAudio: false };
    }
    if (hasRefAudio && spec?.refs?.framesExclusive) {
        if (!rowModeOverride && base === "fl") {
            return { mode: "ref", sendRefAudio: true, autoSwitchedForAudio: true };
        }
        if (base === "fl") {
            return { mode: "fl", sendRefAudio: false, autoSwitchedForAudio: false };
        }
        return { mode: "ref", sendRefAudio: true, autoSwitchedForAudio: false };
    }
    return { mode: base, sendRefAudio: hasRefAudio, autoSwitchedForAudio: false };
}

/**
 * 构建分镜生视频 Prompt：
 * - 首帧锁定模式下自动省略 `scene` / `prop` 资产描述，防止场景卡文字与已锁定首帧图冲突重绘。
 */
export function buildStoryboardVideoPrompt({
    shotSize,
    cameraMove,
    prompt,
    dialogue,
    boundProfiles,
    lockFirstFrame,
}: {
    shotSize: string;
    cameraMove?: string;
    prompt: string;
    dialogue?: string;
    boundProfiles: CanvasCharacterProfile[];
    lockFirstFrame: boolean;
}): string {
    const dialogueText = (dialogue || "").trim();
    const speaker = boundProfiles.find((c) => c.roleType !== "scene" && c.roleType !== "prop")?.name?.trim() || boundProfiles[0]?.name?.trim() || "旁白";
    const voiceProfile = boundProfiles.find((c) => Boolean(c.voiceNote?.trim())) || boundProfiles[0];
    const voiceNote = voiceProfile?.voiceNote?.trim() || "";
    const moveClause = cameraMove ? `，${cameraMove}运镜` : "";
    const visibleProfiles = lockFirstFrame
        ? boundProfiles.filter((c) => c.roleType !== "scene" && c.roleType !== "prop")
        : boundProfiles;
    const charClause = visibleProfiles.length
        ? `\n出镜角色：${visibleProfiles.map((c) => `${c.name}${c.appearance?.trim() ? `（${c.appearance.trim()}）` : ""}`).join("；")}`
        : "";
    const dialogueClause = dialogueText
        ? `\n角色对白（${speaker}${voiceNote ? `，${voiceNote}` : ""}）：“${dialogueText}”，口型、停顿与情绪自然同步。`
        : "";
    return `${shotSize}镜头${moveClause}，${prompt.trim() || "自然流畅镜头运动"}${charClause}${dialogueClause}`;
}
