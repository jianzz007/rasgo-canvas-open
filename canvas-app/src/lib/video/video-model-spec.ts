/**
 * 视频模型可配置参数规格（VideoModelSpec）。
 *
 * 设计目标：把「协议传输」（由渠道适配器负责）与「模型参数规格」（画幅、清晰度、时长、参考上限、提示）解耦。
 * 管理员在 providers.json / 渠道编辑器中为任意视频模型配置 videoSpec 后，
 * 画布参数面板、摘要标签、Agent 视频确认卡、渠道提交校验四处同源读取，免改代码、免重新构建。
 */

export type VideoDurationSpec =
    | {
          mode: "range";
          min: number;
          max: number;
          default?: number;
      }
    | {
          mode: "enum";
          options: Array<number | "auto">;
          default?: number | "auto";
      };

export type VideoRefsSpec = {
    maxImages?: number;
    maxVideos?: number;
    maxAudios?: number;
    /** 视觉素材合计上限（图片 + 视频，不含音频；如 H3 文档「图+视频合计 ≤12」） */
    maxTotalVisual?: number;
    /** 参考视频总时长上限（秒） */
    videoMaxTotalSeconds?: number;
    /** 参考音频时长约束（秒）：单段上下限与全部音频合计上限 */
    audioDuration?: { min?: number; max?: number; maxTotal?: number };
    /** 面板是否显示「多图参考 / 首尾帧」切换 */
    refModeSwitch?: boolean;
    /** 缺省参考方式（缺省 ref） */
    defaultRefMode?: "ref" | "fl";
    /** 首尾帧模式下禁止参考视频/参考音频，图片只当首尾帧（1–2 张） */
    framesExclusive?: boolean;
    /** 仅支持文生视频 / 首帧 / 首尾帧（最多 2 张图） */
    firstLastOnly?: boolean;
    /** 是否禁止纯文生视频（必须至少提供 1 个参考素材） */
    requiresMedia?: boolean;
};

export type VideoModelSpec = {
    /** 仅保存说明/顶部提示时为 true：不覆盖模型内置参数规格、默认时长或定价档位。 */
    metaOnly?: boolean;
    ratios: string[];
    /** 传 null 或空数组表示该模型不接受 resolution 字段（面板隐藏清晰度栏，请求省略 resolution） */
    resolutions: string[] | null;
    defaultResolution?: string;
    duration: VideoDurationSpec;
    refs?: VideoRefsSpec;
    /** 高级参数控件开关（值仍在 AiConfig / 节点 metadata：videoSeed / videoMartialArts / videoMotionSpeed） */
    advanced?: {
        seed?: boolean;
        martialArts?: boolean;
        motionSpeed?: { min: number; max: number; step: number };
    };
    generateAudio?: {
        enabled?: boolean;
        default?: boolean;
    };
    /** 面板顶部展示的一行自定义小字提示 */
    hint?: string;
    /** 视频模型下拉列表悬停时在右侧浮出的说明卡片文字（支持多行换行，留空不显示） */
    description?: string;
};

export const ALL_VIDEO_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3", "auto", "adaptive"] as const;
export const ALL_VIDEO_RESOLUTIONS = ["360p", "480p", "540p", "720p", "768p", "1080p", "2k", "4k"] as const;

const RATIO_ORDER = new Map<string, number>(ALL_VIDEO_RATIOS.map((r, i) => [r, i]));
const RESOLUTION_ORDER = new Map<string, number>(ALL_VIDEO_RESOLUTIONS.map((r, i) => [r.toLowerCase(), i]));

export function sortVideoRatios(list: readonly string[]): string[] {
    return [...list].sort((a, b) => (RATIO_ORDER.get(a.toLowerCase()) ?? 999) - (RATIO_ORDER.get(b.toLowerCase()) ?? 999));
}

export function sortVideoResolutions(list: readonly string[]): string[] {
    return [...list].sort((a, b) => {
        const ia = RESOLUTION_ORDER.get(a.toLowerCase());
        const ib = RESOLUTION_ORDER.get(b.toLowerCase());
        if (ia != null && ib != null) return ia - ib;
        if (ia != null) return -1;
        if (ib != null) return 1;
        return a.localeCompare(b, undefined, { numeric: true });
    });
}

export const VIDEO_SPEC_PRESETS: Array<{ key: string; label: string; description: string; spec: VideoModelSpec }> = [
    {
        key: "fixed-720p-4-30",
        label: "固定 720p · 4–30s",
        description: "如 seedance-2.6-flash / 2.5-plus-9 等",
        spec: {
            ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            resolutions: ["720p"],
            defaultResolution: "720p",
            duration: { mode: "range", min: 4, max: 30, default: 5 },
            refs: { maxImages: 10, maxVideos: 5, maxAudios: 5, firstLastOnly: false, requiresMedia: false },
        },
    },
    {
        key: "tri-res-2-45",
        label: "480p/720p/1080p · 2–45s",
        description: "如 HappyWan / 全画质长时长模型",
        spec: {
            ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            resolutions: ["480p", "720p", "1080p"],
            defaultResolution: "720p",
            duration: { mode: "range", min: 2, max: 45, default: 5 },
            refs: { maxImages: 50, maxVideos: 10, maxAudios: 10, firstLastOnly: false, requiresMedia: false },
        },
    },
    {
        key: "kling-fl-1080p",
        label: "首尾帧 1080p · 10–45s",
        description: "如可灵 V4.5 Preview（仅首尾帧，最多 2 图）",
        spec: {
            ratios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
            resolutions: ["1080p"],
            defaultResolution: "1080p",
            duration: { mode: "range", min: 10, max: 45, default: 10 },
            refs: { maxImages: 2, maxVideos: 0, maxAudios: 0, firstLastOnly: true, requiresMedia: false },
            hint: "支持文生视频、首帧及首尾帧（不支持参考素材）",
        },
    },
    {
        key: "no-res-enum-5-10-15",
        label: "无清晰度 · 5/10/15s",
        description: "如大趴菜 seedance-2.0（不传 resolution 字段）",
        spec: {
            ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            resolutions: null,
            duration: { mode: "enum", options: [5, 10, 15], default: 5 },
            refs: { maxImages: 10, maxVideos: 0, maxAudios: 0, firstLastOnly: false, requiresMedia: false },
        },
    },
    {
        key: "hd-dual-5-15",
        label: "720p/1080p · 5–15s",
        description: "通用高清视频模型",
        spec: {
            ratios: ["16:9", "9:16", "1:1"],
            resolutions: ["720p", "1080p"],
            defaultResolution: "720p",
            duration: { mode: "range", min: 5, max: 15, default: 5 },
            refs: { maxImages: 10, maxVideos: 3, maxAudios: 3, firstLastOnly: false, requiresMedia: false },
        },
    },
];

const RATIO_VALUES: Record<string, number> = {
    "21:9": 21 / 9,
    "16:9": 16 / 9,
    "3:2": 3 / 2,
    "4:3": 4 / 3,
    "1:1": 1,
    "3:4": 3 / 4,
    "2:3": 2 / 3,
    "9:16": 9 / 16,
};

const RESOLUTION_RANK: Record<string, number> = {
    "360p": 360,
    "480p": 480,
    "540p": 540,
    "720p": 720,
    "768p": 768,
    "1080p": 1080,
    "1440p": 1440,
    "2k": 1440,
    "2160p": 2160,
    "4k": 2160,
};

const TIE_EPSILON = 1e-9;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(n)));
}

/** 清洗并校验任意来源的 VideoModelSpec；非法或空值返回 null。 */
export function sanitizeVideoModelSpec(raw: unknown): VideoModelSpec | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const hint = typeof obj.hint === "string" ? obj.hint.replace(/\r?\n/g, " ").trim().slice(0, 120) : "";
    const description = typeof obj.description === "string" ? obj.description.replace(/\r\n/g, "\n").trim().slice(0, 600) : "";
    if (obj.metaOnly === true) {
        if (!hint && !description) return null;
        return {
            metaOnly: true,
            ratios: ["16:9", "9:16", "1:1"],
            resolutions: null,
            duration: { mode: "range", min: 4, max: 15, default: 4 },
            ...(hint ? { hint } : {}),
            ...(description ? { description } : {}),
        };
    }

    const rawRatios = Array.isArray(obj.ratios) ? obj.ratios : [];
    const ratios = sortVideoRatios(
        Array.from(
            new Set(
                rawRatios
                    .map((item) => String(item || "").trim().toLowerCase())
                    .filter((item) => item === "auto" || item === "adaptive" || /^\d{1,2}:\d{1,2}$/.test(item)),
            ),
        ),
    );
    const safeRatios = ratios.length ? ratios : ["16:9", "9:16", "1:1"];

    let resolutions: string[] | null = null;
    if (Array.isArray(obj.resolutions)) {
        const cleaned = sortVideoResolutions(
            Array.from(
                new Set(
                    obj.resolutions
                        .map((item) => String(item || "").trim())
                        .filter((item) => /^(\d{3,4}p|[24]k)$/i.test(item)),
                ),
            ),
        );
        resolutions = cleaned.length ? cleaned : null;
    }

    const defaultResolution =
        resolutions && resolutions.length
            ? (() => {
                  const candidate = String(obj.defaultResolution || "").trim();
                  const hit = resolutions.find((r) => r.toLowerCase() === candidate.toLowerCase());
                  return hit || resolutions[0];
              })()
            : undefined;

    const rawDur = (obj.duration && typeof obj.duration === "object" ? obj.duration : {}) as Record<string, unknown>;
    let duration: VideoDurationSpec;
    if (rawDur.mode === "enum" && Array.isArray(rawDur.options)) {
        const options: Array<number | "auto"> = [];
        for (const opt of rawDur.options) {
            if (String(opt).trim().toLowerCase() === "auto" || Number(opt) === -1) {
                if (!options.includes("auto")) options.push("auto");
            } else {
                const sec = clampInt(opt, 1, 120, 0);
                if (sec > 0 && !options.includes(sec)) options.push(sec);
            }
        }
        const safeOptions: Array<number | "auto"> = options.length ? options : [5, 10, 15];
        const rawDef = rawDur.default;
        const defVal =
            rawDef === "auto" && safeOptions.includes("auto")
                ? "auto"
                : safeOptions.includes(Number(rawDef))
                  ? Number(rawDef)
                  : safeOptions[0];
        duration = { mode: "enum", options: safeOptions, default: defVal };
    } else {
        const min = clampInt(rawDur.min, 1, 120, 4);
        const max = Math.max(min, clampInt(rawDur.max, min, 120, Math.max(min, 15)));
        const def = clampInt(rawDur.default, min, max, min);
        duration = { mode: "range", min, max, default: def };
    }

    const rawRefs = (obj.refs && typeof obj.refs === "object" ? obj.refs : undefined) as Record<string, unknown> | undefined;
    const rawAudioDur = rawRefs && rawRefs.audioDuration && typeof rawRefs.audioDuration === "object" ? (rawRefs.audioDuration as Record<string, unknown>) : undefined;
    const audioDuration = rawAudioDur
        ? (() => {
              const min = rawAudioDur.min != null ? clampInt(rawAudioDur.min, 0, 3600, 0) : undefined;
              const max = rawAudioDur.max != null ? clampInt(rawAudioDur.max, 0, 3600, 0) : undefined;
              const maxTotal = rawAudioDur.maxTotal != null ? clampInt(rawAudioDur.maxTotal, 0, 3600, 0) : undefined;
              return { min, max: max != null && min != null ? Math.max(min, max) : max, maxTotal };
          })()
        : undefined;
    const refs: VideoRefsSpec | undefined = rawRefs
        ? {
              ...(rawRefs.maxImages != null ? { maxImages: clampInt(rawRefs.maxImages, 0, 100, 10) } : {}),
              ...(rawRefs.maxVideos != null ? { maxVideos: clampInt(rawRefs.maxVideos, 0, 50, 0) } : {}),
              ...(rawRefs.maxAudios != null ? { maxAudios: clampInt(rawRefs.maxAudios, 0, 50, 0) } : {}),
              ...(rawRefs.maxTotalVisual != null ? { maxTotalVisual: clampInt(rawRefs.maxTotalVisual, 0, 200, 0) } : {}),
              ...(rawRefs.videoMaxTotalSeconds != null ? { videoMaxTotalSeconds: clampInt(rawRefs.videoMaxTotalSeconds, 0, 3600, 0) } : {}),
              ...(audioDuration && (audioDuration.min != null || audioDuration.max != null || audioDuration.maxTotal != null) ? { audioDuration } : {}),
              ...(rawRefs.refModeSwitch != null ? { refModeSwitch: Boolean(rawRefs.refModeSwitch) } : {}),
              ...(rawRefs.defaultRefMode === "ref" || rawRefs.defaultRefMode === "fl" ? { defaultRefMode: rawRefs.defaultRefMode } : {}),
              ...(rawRefs.framesExclusive != null ? { framesExclusive: Boolean(rawRefs.framesExclusive) } : {}),
              ...(rawRefs.firstLastOnly != null ? { firstLastOnly: Boolean(rawRefs.firstLastOnly) } : {}),
              ...(rawRefs.requiresMedia != null ? { requiresMedia: Boolean(rawRefs.requiresMedia) } : {}),
          }
        : undefined;

    const rawAdvanced = (obj.advanced && typeof obj.advanced === "object" ? obj.advanced : undefined) as Record<string, unknown> | undefined;
    const rawMotion = rawAdvanced && rawAdvanced.motionSpeed && typeof rawAdvanced.motionSpeed === "object" ? (rawAdvanced.motionSpeed as Record<string, unknown>) : undefined;
    const advanced = rawAdvanced
        ? {
              ...(rawAdvanced.seed != null ? { seed: Boolean(rawAdvanced.seed) } : {}),
              ...(rawAdvanced.martialArts != null ? { martialArts: Boolean(rawAdvanced.martialArts) } : {}),
              ...(rawMotion
                  ? (() => {
                        const minRaw = Number(rawMotion.min);
                        const maxRaw = Number(rawMotion.max);
                        const stepRaw = Number(rawMotion.step);
                        const min = Number.isFinite(minRaw) ? Math.max(-8, Math.min(8, minRaw)) : -8;
                        const max = Number.isFinite(maxRaw) ? Math.max(min, Math.min(8, maxRaw)) : Math.max(min, 8);
                        const step = Number.isFinite(stepRaw) && stepRaw > 0 ? Math.max(0.1, Math.min(2, stepRaw)) : 0.5;
                        return { motionSpeed: { min, max, step } };
                    })()
                  : {}),
          }
        : undefined;

    const rawAudio = (obj.generateAudio && typeof obj.generateAudio === "object" ? obj.generateAudio : undefined) as Record<string, unknown> | undefined;
    const generateAudio = rawAudio?.enabled
        ? { enabled: true, default: rawAudio.default !== false }
        : undefined;

    return {
        ratios: safeRatios,
        resolutions,
        ...(defaultResolution ? { defaultResolution } : {}),
        duration,
        ...(refs && Object.keys(refs).length ? { refs } : {}),
        ...(advanced && Object.keys(advanced).length ? { advanced } : {}),
        ...(generateAudio ? { generateAudio } : {}),
        ...(hint ? { hint } : {}),
        ...(description ? { description } : {}),
    };
}

/** 按 VideoModelSpec.refs 校验参考素材组合与时长；只校验显式声明的约束字段，不合法时抛中文错误。 */
export function validateVideoRefsSpec(
    refs: VideoRefsSpec | undefined,
    input: {
        imagesCount: number;
        videosCount: number;
        audiosCount: number;
        refMode?: string;
        videoDurationsSec?: number[];
        audioDurationsSec?: number[];
        modelLabel?: string;
    },
): void {
    if (!refs) return;
    const prefix = input.modelLabel ? `模型 ${input.modelLabel} ` : "";
    const totalMedia = input.imagesCount + input.videosCount + input.audiosCount;
    if (refs.requiresMedia && totalMedia === 0) {
        throw new Error(`${prefix}不支持纯文生视频，请至少添加 1 个参考素材`);
    }
    if (refs.maxTotalVisual != null && refs.maxTotalVisual > 0 && input.imagesCount + input.videosCount > refs.maxTotalVisual) {
        throw new Error(`${prefix}图片+视频视觉素材合计最多 ${refs.maxTotalVisual} 个`);
    }
    if (refs.firstLastOnly && input.imagesCount > 2) {
        throw new Error(`${prefix}仅支持文生视频或首尾帧（最多 2 张图）`);
    }
    if (refs.framesExclusive && input.refMode === "fl") {
        if (input.videosCount > 0) {
            throw new Error("首尾帧模式不能搭配参考视频，请切到参考图模式或移除视频");
        }
        if (input.audiosCount > 0) {
            throw new Error("首尾帧模式不能搭配参考音频，请切到参考图模式或移除音频");
        }
    }
    const videoDurs = (input.videoDurationsSec || []).filter((n) => Number.isFinite(n));
    if (refs.videoMaxTotalSeconds != null && refs.videoMaxTotalSeconds > 0 && videoDurs.length > 0) {
        const total = videoDurs.reduce((sum, sec) => sum + sec, 0);
        if (total > refs.videoMaxTotalSeconds) {
            throw new Error(`${prefix}参考视频总时长不能超过 ${refs.videoMaxTotalSeconds} 秒`);
        }
    }
    const audioDurs = (input.audioDurationsSec || []).filter((n) => Number.isFinite(n));
    if (refs.audioDuration && audioDurs.length > 0) {
        const min = refs.audioDuration.min;
        const max = refs.audioDuration.max;
        const maxTotal = refs.audioDuration.maxTotal;
        for (const sec of audioDurs) {
            if ((min != null && min > 0 && sec < min) || (max != null && max > 0 && sec > max)) {
                throw new Error(`${prefix}参考音频每段需 ${min ?? 0}–${max ?? "∞"} 秒`);
            }
        }
        if (maxTotal != null && maxTotal > 0) {
            const total = audioDurs.reduce((sum, sec) => sum + sec, 0);
            if (total > maxTotal) {
                throw new Error(`${prefix}参考音频合计不能超过 ${maxTotal} 秒`);
            }
        }
    }
}

export function specDurationFor(secondsValue: string, spec: VideoModelSpec): number | "auto" {
    const rawStr = String(secondsValue || "").trim().toLowerCase();
    if (spec.duration.mode === "enum") {
        const opts = spec.duration.options;
        if ((rawStr === "auto" || rawStr === "-1") && opts.includes("auto")) return "auto";
        const num = Number(secondsValue);
        const numericOpts = opts.filter((o): o is number => typeof o === "number");
        if (!Number.isFinite(num) || num <= 0) {
            return spec.duration.default ?? opts[0] ?? 5;
        }
        if (!numericOpts.length) return "auto";
        let best = numericOpts[0];
        let bestGap = Infinity;
        for (const candidate of numericOpts) {
            const gap = Math.abs(num - candidate);
            if (gap < bestGap - TIE_EPSILON) {
                bestGap = gap;
                best = candidate;
            }
        }
        return best;
    }
    const { min, max } = spec.duration;
    const fallback = spec.duration.default ?? min;
    const raw = Number(secondsValue);
    const seconds = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
    return Math.max(min, Math.min(max, seconds));
}

export function specResolutionFor(vquality: string, spec: VideoModelSpec): string | null {
    if (!spec.resolutions || !spec.resolutions.length) return null;
    if (spec.resolutions.length === 1) return spec.resolutions[0];

    const value = (vquality || "").trim().toLowerCase();
    const defaultKey = (spec.defaultResolution || spec.resolutions[0]).toLowerCase();
    let targetRank = RESOLUTION_RANK[defaultKey] ?? 720;
    const numeric = /^(\d{3,4})p?$/.exec(value);
    if (numeric) {
        targetRank = Number(numeric[1]);
    } else if (value === "4k" || value === "uhd") {
        targetRank = 2160;
    } else if (value === "2k" || value === "qhd") {
        targetRank = 1440;
    } else if (["high", "hd", "fhd"].includes(value)) {
        targetRank = 1080;
    } else if (["sd", "low"].includes(value)) {
        targetRank = 480;
    }

    let best = spec.resolutions[0];
    let bestGap = Infinity;
    for (const res of spec.resolutions) {
        const rank = RESOLUTION_RANK[res.toLowerCase()] ?? 720;
        const gap = Math.abs(targetRank - rank);
        if (gap < bestGap - TIE_EPSILON) {
            bestGap = gap;
            best = res;
        }
    }
    return best;
}

export function specRatioFor(size: string, spec: VideoModelSpec): string {
    const allowed = spec.ratios.length ? spec.ratios : ["16:9"];
    const value = (size || "").trim().toLowerCase();
    if (value && allowed.includes(value)) return value;
    if (value === "auto" || value === "adaptive") {
        if (allowed.includes(value)) return value;
        if (allowed.includes("auto")) return "auto";
        if (allowed.includes("adaptive")) return "adaptive";
        return allowed[0];
    }

    let target = 0;
    const pixel = /^(\d{2,5})\s*[xX×*]\s*(\d{2,5})$/.exec(value);
    if (pixel) {
        const w = Number(pixel[1]);
        const h = Number(pixel[2]);
        if (w > 0 && h > 0) target = w / h;
    } else {
        const ratio = /^(\d{1,2})\s*[:/]\s*(\d{1,2})$/.exec(value);
        if (ratio && Number(ratio[2])) target = Number(ratio[1]) / Number(ratio[2]);
    }

    const concrete = allowed.filter((r) => Boolean(RATIO_VALUES[r]));
    if (!Number.isFinite(target) || target <= 0 || !concrete.length) {
        return allowed.includes("16:9") ? "16:9" : allowed[0];
    }

    let best = concrete[0];
    let bestGap = Infinity;
    const targetLog = Math.log(target);
    for (const r of concrete) {
        const gap = Math.abs(targetLog - Math.log(RATIO_VALUES[r]));
        if (gap < bestGap - TIE_EPSILON) {
            bestGap = gap;
            best = r;
        }
    }
    return best;
}

type ChannelLike = {
    id: string;
    models: Array<{ name: string; videoSpec?: VideoModelSpec }>;
};

function stripModelDecorators(name: string): string {
    const raw = (name || "").trim();
    if (!raw) return "";
    const tail = raw.includes("::") ? raw.slice(raw.lastIndexOf("::") + 2) : raw;
    return tail.replace(/（[^）]*）$/, "").replace(/@[^@]*$/, "").trim().toLowerCase();
}

function lookupRawVideoModelSpec(
    channels: ChannelLike[] | undefined,
    rawModel: string | undefined,
): VideoModelSpec | null {
    const query = (rawModel || "").trim();
    if (!query || !Array.isArray(channels) || !channels.length) return null;

    if (query.includes("::")) {
        const idx = query.indexOf("::");
        const channelId = query.slice(0, idx);
        const modelName = query.slice(idx + 2);
        const channel = channels.find((c) => c.id === channelId);
        const exact = channel?.models.find((m) => m.name === modelName);
        if (exact?.videoSpec) return sanitizeVideoModelSpec(exact.videoSpec);
    }

    for (const channel of channels) {
        const exact = channel.models.find((m) => m.name === query);
        if (exact?.videoSpec) return sanitizeVideoModelSpec(exact.videoSpec);
    }

    const bare = stripModelDecorators(query);
    if (!bare) return null;
    for (const channel of channels) {
        const hit = channel.models.find((m) => stripModelDecorators(m.name) === bare && m.videoSpec);
        if (hit?.videoSpec) return sanitizeVideoModelSpec(hit.videoSpec);
    }
    return null;
}

/**
 * 从渠道表里查找当前模型绑定的自定义 videoSpec（参数级）。
 * metaOnly（仅保存了悬停说明/顶部提示）返回 null，避免覆盖模型内置默认参数或定价档位。
 */
export function findCustomVideoModelSpec(
    channels: ChannelLike[] | undefined,
    rawModel: string | undefined,
): VideoModelSpec | null {
    const spec = lookupRawVideoModelSpec(channels, rawModel);
    return spec && !spec.metaOnly ? spec : null;
}

/** 读取视频模型的展示元信息（下拉悬停说明 / 面板顶部提示），兼容 metaOnly 与完整自定义规格。 */
export function findVideoModelMeta(
    channels: ChannelLike[] | undefined,
    rawModel: string | undefined,
): { description?: string; hint?: string } | null {
    const spec = lookupRawVideoModelSpec(channels, rawModel);
    if (!spec || (!spec.description && !spec.hint)) return null;
    return {
        ...(spec.description ? { description: spec.description } : {}),
        ...(spec.hint ? { hint: spec.hint } : {}),
    };
}
