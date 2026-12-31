// 成片工作台的纯逻辑（不依赖 React / DOM / localStorage）：
// 文档类型、默认值、草稿归一化、撤销/重做历史栈。抽出来是为了能被 node 单测直接跑。

export type Motion = "in" | "out" | "left" | "right";
export type Transition = "fade" | "slide" | "wipe" | "none";

export type Shot = {
    id: string;
    description: string;
    duration: number;
    motion: Motion;
    transition: Transition;
    characterIds: string[];
    sceneId: string;
    subtitle: string;
    thumb?: string;
    voiceUrl?: string;
    voiceMs?: number;
    videoUrl?: string;
    videoMs?: number;
    videoModel?: string;
};
export type Entity = { id: string; name: string; description: string; ref?: string; voiceRef?: string };

export type SubtitleStyle = { size: number; stroke: number; color: string; position: "top" | "center" | "bottom"; maxChars: number };
export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = { size: 34, stroke: 5, color: "#ffffff", position: "bottom", maxChars: 16 };

export type FilmDoc = {
    projectName: string;
    ratio: "16:9" | "9:16" | "1:1";
    shots: Shot[];
    characters: Entity[];
    scenes: Entity[];
    subtitleStyle: SubtitleStyle;
};

// M3④：模板预设（一键套镜头数/时长/比例/转场/字幕样式）
export type FilmTemplate = { id: string; name: string; ratio: "16:9" | "9:16" | "1:1"; shotCount: number; duration: number; transition: Transition; motion: Motion; subtitleStyle: SubtitleStyle };
export const FILM_TEMPLATES: FilmTemplate[] = [
    { id: "drama", name: "短剧", ratio: "9:16", shotCount: 6, duration: 4, transition: "fade", motion: "in", subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, size: 32 } },
    { id: "ad", name: "广告", ratio: "16:9", shotCount: 4, duration: 3, transition: "wipe", motion: "left", subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, size: 36 } },
    { id: "mv", name: "MV", ratio: "16:9", shotCount: 8, duration: 3, transition: "fade", motion: "out", subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, size: 30 } },
];

export const MOTION_LABEL: Record<Motion, string> = { in: "推近", out: "拉远", left: "左移", right: "右移" };
export const TRANS_LABEL: Record<Transition, string> = { fade: "叠化", slide: "推移", wipe: "擦除", none: "硬切" };
export const TRANS_SYMBOL: Record<Transition, string> = { fade: "叠", slide: "移", wipe: "擦", none: "切" };

const MOTIONS: Motion[] = ["in", "out", "left", "right"];
const TRANSITIONS: Transition[] = ["fade", "slide", "wipe", "none"];

export function uid(prefix = "id"): string {
    const c = globalThis.crypto as Crypto | undefined;
    if (c && typeof c.randomUUID === "function") return `${prefix}_${c.randomUUID().slice(0, 8)}`;
    return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function emptyDoc(): FilmDoc {
    return { projectName: "未命名成片", ratio: "16:9", shots: [], characters: [], scenes: [], subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE } };
}

// M2④：示例载入时给第 index 个镜头轮取一张画布真实图；无图返回 null（由上层回退到内置占位图）。
export function pickCycleImage(images: string[], index: number): string | null {
    const imgs = (images || []).filter(Boolean);
    if (!imgs.length) return null;
    const n = imgs.length;
    return imgs[(((index - 1) % n) + n) % n];
}

// 均衡字幕折行：按总行数均分 + 优先就近标点断行 + 避免标点落行首
export function wrapSubtitle(text: string, maxPerLine = 16): string {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return "";
    const limit = Math.max(6, Math.round(maxPerLine));
    if (clean.length <= limit) return clean;
    const totalLines = Math.max(2, Math.ceil(clean.length / limit));
    const lines: string[] = [];
    let rest = clean;
    for (let li = 0; li < totalLines - 1 && rest.length > limit; li += 1) {
        const remainingLines = totalLines - li;
        const ideal = Math.min(limit, Math.ceil(rest.length / remainingLines));
        let split = -1;
        for (let d = 0; d <= 3; d += 1) {
            if (ideal + d <= limit && ideal + d < rest.length && /[，。！？、；：,.!?;:]/.test(rest[ideal + d - 1])) {
                split = ideal + d;
                break;
            }
            if (ideal - d >= 4 && /[，。！？、；：,.!?;:]/.test(rest[ideal - d - 1])) {
                split = ideal - d;
                break;
            }
        }
        if (split <= 0) split = ideal;
        while (split < rest.length && /[，。！？、；：,.!?;:]/.test(rest[split])) split += 1;
        lines.push(rest.slice(0, split).trim());
        rest = rest.slice(split).trim();
    }
    if (rest) lines.push(rest);
    return lines.join("\n");
}

export function newShot(index: number): Shot {
    return {
        id: uid("shot"),
        description: `镜头 ${index}`,
        duration: 3,
        motion: "in",
        transition: "fade",
        characterIds: [],
        sceneId: "",
        subtitle: "",
    };
}

// 草稿归一化：把任意（可能损坏/旧版）JSON 收敛成合法 FilmDoc，字段缺失/越界一律回默认。
export function normalizeDoc(raw: unknown): FilmDoc {
    const d = (raw && typeof raw === "object" ? raw : {}) as Partial<FilmDoc>;
    const shots: Shot[] = Array.isArray(d.shots) ? d.shots.map((s) => ({
        id: String(s?.id || uid("shot")),
        description: String(s?.description || ""),
        duration: Number(s?.duration) > 0 ? Math.min(15, Math.max(1, Number(s.duration))) : 3,
        motion: MOTIONS.includes(s?.motion as Motion) ? (s!.motion as Motion) : "in",
        transition: TRANSITIONS.includes(s?.transition as Transition) ? (s!.transition as Transition) : "fade",
        characterIds: Array.isArray(s?.characterIds) ? s!.characterIds.map(String) : [],
        sceneId: String(s?.sceneId || ""),
        subtitle: String(s?.subtitle || ""),
        thumb: s?.thumb ? String(s.thumb) : undefined,
        voiceUrl: s?.voiceUrl ? String(s.voiceUrl) : undefined,
        voiceMs: Number(s?.voiceMs) > 0 ? Number(s!.voiceMs) : undefined,
        videoUrl: s?.videoUrl ? String(s.videoUrl) : undefined,
        videoMs: Number(s?.videoMs) > 0 ? Number(s!.videoMs) : undefined,
        videoModel: s?.videoModel ? String(s.videoModel) : undefined,
    })) : [];
    const mapEntities = (arr: unknown): Entity[] => (Array.isArray(arr) ? arr.map((e) => ({ id: String(e?.id || uid("ent")), name: String(e?.name || ""), description: String(e?.description || ""), ref: e?.ref ? String(e.ref) : undefined, voiceRef: e?.voiceRef ? String(e.voiceRef) : undefined })) : []);
    return {
        projectName: String(d.projectName || "未命名成片"),
        ratio: d.ratio === "9:16" || d.ratio === "1:1" ? d.ratio : "16:9",
        shots,
        characters: mapEntities(d.characters),
        scenes: mapEntities(d.scenes),
        subtitleStyle: normalizeSubtitleStyle((d as { subtitleStyle?: unknown }).subtitleStyle),
    };
}

export function normalizeSubtitleStyle(raw: unknown): SubtitleStyle {
    const s = (raw && typeof raw === "object" ? raw : {}) as Partial<SubtitleStyle>;
    return {
        size: Number(s.size) > 0 ? Math.min(120, Math.max(10, Number(s.size))) : DEFAULT_SUBTITLE_STYLE.size,
        stroke: Number(s.stroke) >= 0 ? Math.min(20, Number(s.stroke)) : DEFAULT_SUBTITLE_STYLE.stroke,
        color: /^#[0-9a-fA-F]{6}$/.test(String(s.color || "")) ? String(s.color) : DEFAULT_SUBTITLE_STYLE.color,
        position: s.position === "top" || s.position === "center" || s.position === "bottom" ? s.position : DEFAULT_SUBTITLE_STYLE.position,
        maxChars: Number(s.maxChars) > 0 ? Math.min(40, Math.max(6, Number(s.maxChars))) : DEFAULT_SUBTITLE_STYLE.maxChars,
    };
}

// 历史栈：present 为文档；selection/tab 属 UI 态，不进历史。
export type HState = { past: FilmDoc[]; present: FilmDoc; future: FilmDoc[] };
export type HAction =
    | { type: "init"; doc: FilmDoc }
    | { type: "checkpoint" }
    | { type: "set"; doc: FilmDoc }
    | { type: "silent"; fn: (d: FilmDoc) => FilmDoc }
    | { type: "undo" }
    | { type: "redo" };
export const HISTORY_LIMIT = 60;

export function histReducer(state: HState, action: HAction): HState {
    switch (action.type) {
        case "init":
            return { past: [], present: action.doc, future: [] };
        case "checkpoint":
            return { past: [...state.past.slice(-HISTORY_LIMIT), state.present], present: state.present, future: [] };
        case "set": {
            if (action.doc === state.present) return state;
            return { past: [...state.past.slice(-HISTORY_LIMIT), state.present], present: action.doc, future: [] };
        }
        case "silent":
            return { ...state, present: action.fn(state.present) };
        case "undo": {
            if (!state.past.length) return state;
            const prev = state.past[state.past.length - 1];
            return { past: state.past.slice(0, -1), present: prev, future: [state.present, ...state.future].slice(0, HISTORY_LIMIT) };
        }
        case "redo": {
            if (!state.future.length) return state;
            const next = state.future[0];
            return { past: [...state.past, state.present].slice(-HISTORY_LIMIT), present: next, future: state.future.slice(1) };
        }
        default:
            return state;
    }
}
