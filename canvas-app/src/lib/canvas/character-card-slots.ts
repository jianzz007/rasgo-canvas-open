import type { CanvasCharacterImageSlot, CanvasCharacterProfile } from "@/types/canvas";

export type CharacterSlotDef = {
    slot: CanvasCharacterImageSlot;
    idx: number;
    label: string;
    short: string;
    genLabel: string;
    ratio: "3:4" | "16:9";
};

export const ROLE_OPTIONS: Array<{ value: CanvasCharacterProfile["roleType"]; label: string }> = [
    { value: "character", label: "角色" },
    { value: "scene", label: "场景" },
    { value: "prop", label: "道具" },
];

export const SLOT_DEFS_BY_ROLE: Record<CanvasCharacterProfile["roleType"], CharacterSlotDef[]> = {
    character: [
        { slot: "hero", idx: 0, label: "正面定妆", short: "定妆", genLabel: "定妆照", ratio: "3:4" },
        { slot: "turnaround", idx: 1, label: "多视角三视图", short: "三视图", genLabel: "三视图", ratio: "16:9" },
        { slot: "detail", idx: 2, label: "细节特写", short: "细节", genLabel: "细节特写", ratio: "3:4" },
    ],
    scene: [
        { slot: "hero", idx: 0, label: "主视角", short: "主视角", genLabel: "主视角", ratio: "16:9" },
        { slot: "turnaround", idx: 1, label: "多角度", short: "多角度", genLabel: "多角度", ratio: "16:9" },
        { slot: "detail", idx: 2, label: "氛围细节", short: "氛围", genLabel: "氛围细节", ratio: "16:9" },
    ],
    prop: [
        { slot: "hero", idx: 0, label: "主图", short: "主图", genLabel: "主图", ratio: "3:4" },
        { slot: "turnaround", idx: 1, label: "多角度", short: "多角度", genLabel: "多角度", ratio: "16:9" },
        { slot: "detail", idx: 2, label: "材质特写", short: "材质", genLabel: "材质特写", ratio: "3:4" },
    ],
};

export function getSlotDefs(roleType: CanvasCharacterProfile["roleType"] | undefined): CharacterSlotDef[] {
    return SLOT_DEFS_BY_ROLE[roleType || "character"] || SLOT_DEFS_BY_ROLE.character;
}

export function getSlotDef(roleType: CanvasCharacterProfile["roleType"] | undefined, slot: CanvasCharacterImageSlot): CharacterSlotDef {
    const defs = getSlotDefs(roleType);
    return defs.find((d) => d.slot === slot) || defs[0];
}

export function buildCharacterSlotPrompt(
    profile: CanvasCharacterProfile,
    slot: CanvasCharacterImageSlot,
    hasHeroRef: boolean,
): string {
    const roleType = profile.roleType || "character";
    const roleLabel = roleType === "scene" ? "场景" : roleType === "prop" ? "道具" : "角色";
    const base = [
        `${roleLabel}名：${profile.name || "未命名"}`,
        profile.appearance?.trim() ? `特征描述：${profile.appearance.trim()}` : "",
        profile.avoidTags?.length ? `严格避免：${profile.avoidTags.join("、")}` : "",
    ]
        .filter(Boolean)
        .join("；");

    if (roleType === "scene") {
        if (slot === "turnaround") {
            return hasHeroRef
                ? `保持参考图中的场景空间结构、建筑材质、植被与光影风格完全一致，生成同一场景多角度设定拼板（反打视角、高处俯瞰、侧角透视），无人物、无文字水印。${base}`
                : `生成同一电影感场景的多角度设定拼板（反打视角、俯瞰视角、侧角透视），空间结构与光影统一，无人物无文字。${base}`;
        }
        if (slot === "detail") {
            return hasHeroRef
                ? `保持参考图中的场景风格完全一致，生成该场景的氛围细节拼板（关键光影变化、地面与墙面纹理、陈设局部），电影写实摄影质感，无人物无文字。${base}`
                : `生成电影感场景氛围与材质细节图，突出光影氛围、环境肌理与关键陈设，无人物无文字。${base}`;
        }
        return `高质量电影感空镜场景主视角设定图，广角构图、前中后景层次分明、真实自然光影与材质，无人物无文字水印。${base}`;
    }

    if (roleType === "prop") {
        if (slot === "turnaround") {
            return hasHeroRef
                ? `保持参考图中的道具造型、比例、配色与材质完全一致，生成干净纯浅灰背景的标准道具多角度设定板（正面、侧面、背面与俯视），均匀棚拍光，无多余文字水印。${base}`
                : `生成标准道具多角度设定板（正面、侧面、背面），干净浅灰棚拍背景，结构清晰无文字水印。${base}`;
        }
        if (slot === "detail") {
            return hasHeroRef
                ? `保持参考图中的道具完全一致，生成高质量微距材质特写图（表面纹理、工艺接缝、做旧/反光细节），柔和棚拍光，写实质感，无文字水印。${base}`
                : `生成高质量道具微距材质特写图，突出工艺细节与表面肌理，柔和棚拍光，无文字水印。${base}`;
        }
        return `高质量道具主图，纯浅中性棚拍背景，主体居中完整清晰、比例真实、均匀柔和光影，商业静物写实质感，无文字水印。${base}`;
    }

    // character
    if (slot === "turnaround") {
        return hasHeroRef
            ? `保持参考图中的角色五官、发型、服饰、配色与材质完全一致，生成干净纯浅灰背景的标准角色三视图设定板（正面全身、侧面全身、背面全身），均匀棚拍光，无多余文字水印。${base}`
            : `生成标准角色三视图设定板（正面、侧面、背面全身），干净浅灰棚拍背景，细节锐利无文字。${base}`;
    }
    if (slot === "detail") {
        return hasHeroRef
            ? `保持参考图中的角色完全一致，生成高质量局部细节特写拼板（面部神态、服饰材质纹理、标志性配饰），柔和自然棚拍光，真实质感。${base}`
            : `生成高质量角色细节特写图，突出材质纹理与关键设计特征，柔和棚拍光。${base}`;
    }
    return `高质量角色正面半身/全身定妆照，纯浅中性棚拍背景，主体居中清晰、神态自然、真实光影材质，无文字水印。${base}`;
}
