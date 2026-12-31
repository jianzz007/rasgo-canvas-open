/**
 * 生图模型可配置参数规格（ImageModelSpec）。
 *
 * 设计目标：与 VideoModelSpec 同构，把「渠道协议传输」与「模型参数规格」（比例、自定义尺寸、
 * 分辨率、画质、最大张数、透明底、提示与悬停说明）解耦。
 * 管理员在渠道编辑器中为任意生图模型配置 imageSpec 后，
 * 画布参数面板、工具弹窗、生图工作台、首页创作卡、Agent 面板与请求构建全链路同源读取，免改代码、热生效。
 */

export type ImageModelSpec = {
    /** 仅保存说明/顶部提示时为 true：不覆盖模型内置参数规格或默认行为。 */
    metaOnly?: boolean;
    /** 允许的宽高比（如 ["1:1", "16:9", "9:16", "auto"]） */
    ratios: string[];
    /** 是否允许自定义 W×H 像素尺寸（默认 true） */
    allowCustomSize?: boolean;
    /** 允许的分辨率档位；null 或空数组表示隐藏分辨率栏且请求省略 resolution 字段 */
    resolutions: string[] | null;
    defaultResolution?: string;
    /** 允许的画质档位；null 或空数组表示隐藏画质栏且请求省略 quality 字段 */
    qualities: string[] | null;
    defaultQuality?: string;
    /** 单次最大出图张数（1–16，默认 8） */
    maxCount?: number;
    /** 是否支持透明背景（显示透明开关并透传 background: "transparent"） */
    transparentBackground?: boolean;
    /** 面板顶部展示的一行自定义小字提示 */
    hint?: string;
    /** 模型下拉列表悬停时在右侧浮出的说明卡片文字（支持多行换行，留空不显示） */
    description?: string;
};

export const ALL_IMAGE_RATIOS = ["1:1", "2:3", "3:2", "4:3", "3:4", "16:9", "9:16", "21:9", "auto"] as const;
export const DEFAULT_IMAGE_RATIOS = ["1:1", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9", "auto"] as const;
export const ALL_IMAGE_RESOLUTIONS = ["auto", "1k", "2k", "4k", "8k"] as const;
export const ALL_IMAGE_QUALITIES = ["auto", "high", "medium", "low"] as const;

const VALID_IMAGE_RESOLUTIONS = new Set(["auto", "512", "1k", "2k", "4k", "8k"]);
const VALID_IMAGE_QUALITIES = new Set(["auto", "low", "medium", "high", "standard", "hd"]);

export const IMAGE_SPEC_PRESETS: Array<{ key: string; label: string; description: string; spec: ImageModelSpec }> = [
    {
        key: "standard-4k",
        label: "通用 · 1K–4K",
        description: "8 种比例 + 1K/2K/4K + 全画质档",
        spec: {
            ratios: [...DEFAULT_IMAGE_RATIOS],
            allowCustomSize: true,
            resolutions: ["auto", "1k", "2k", "4k"],
            defaultResolution: "auto",
            qualities: ["auto", "high", "medium", "low"],
            defaultQuality: "auto",
            maxCount: 8,
            transparentBackground: false,
        },
    },
    {
        key: "nano-8k-alpha",
        label: "8K + 透明底",
        description: "适合 nano-banana-3 等高分透明模型",
        spec: {
            ratios: [...DEFAULT_IMAGE_RATIOS],
            allowCustomSize: true,
            resolutions: ["auto", "1k", "2k", "4k", "8k"],
            defaultResolution: "2k",
            qualities: ["auto", "high", "medium", "low"],
            defaultQuality: "auto",
            maxCount: 4,
            transparentBackground: true,
        },
    },
    {
        key: "gpt-image-alpha",
        label: "GPT 生图 · 透明底",
        description: "无 resolution 字段，支持画质与透明背景",
        spec: {
            ratios: ["1:1", "2:3", "3:2", "4:3", "3:4", "16:9", "9:16", "auto"],
            allowCustomSize: true,
            resolutions: null,
            qualities: ["auto", "high", "medium", "low"],
            defaultQuality: "high",
            maxCount: 4,
            transparentBackground: true,
        },
    },
    {
        key: "fixed-no-quality",
        label: "精简 · 仅比例+分辨率",
        description: "隐藏画质档，适合固定画质上游",
        spec: {
            ratios: ["1:1", "4:3", "3:4", "16:9", "9:16", "auto"],
            allowCustomSize: false,
            resolutions: ["1k", "2k", "4k"],
            defaultResolution: "2k",
            qualities: null,
            maxCount: 4,
            transparentBackground: false,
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
    "512": 512,
    "1k": 1024,
    "2k": 2048,
    "4k": 4096,
    "8k": 8192,
};

const QUALITY_RANK: Record<string, number> = {
    low: 1,
    standard: 1,
    medium: 2,
    hd: 2,
    high: 3,
};

const TIE_EPSILON = 1e-9;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(n)));
}

/** 清洗并校验任意来源的 ImageModelSpec；非法或空值返回 null。 */
export function sanitizeImageModelSpec(raw: unknown): ImageModelSpec | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const hint = typeof obj.hint === "string" ? obj.hint.replace(/\r?\n/g, " ").trim().slice(0, 120) : "";
    const description = typeof obj.description === "string" ? obj.description.replace(/\r\n/g, "\n").trim().slice(0, 600) : "";
    if (obj.metaOnly === true) {
        if (!hint && !description) return null;
        return {
            metaOnly: true,
            ratios: [...DEFAULT_IMAGE_RATIOS],
            resolutions: null,
            qualities: null,
            ...(hint ? { hint } : {}),
            ...(description ? { description } : {}),
        };
    }

    const rawRatios = Array.isArray(obj.ratios) ? obj.ratios : [];
    const ratios = Array.from(
        new Set(
            rawRatios
                .map((item) => String(item || "").trim().toLowerCase())
                .filter((item) => item === "auto" || /^\d{1,2}:\d{1,2}$/.test(item)),
        ),
    );
    const safeRatios = ratios.length ? ratios : [...DEFAULT_IMAGE_RATIOS];

    let resolutions: string[] | null = null;
    if (Array.isArray(obj.resolutions)) {
        const cleaned = Array.from(
            new Set(
                obj.resolutions
                    .map((item) => String(item || "").trim().toLowerCase())
                    .filter((item) => VALID_IMAGE_RESOLUTIONS.has(item)),
            ),
        );
        resolutions = cleaned.length ? cleaned : null;
    }
    const defaultResolution =
        resolutions && resolutions.length
            ? (() => {
                  const candidate = String(obj.defaultResolution || "").trim().toLowerCase();
                  return resolutions.find((r) => r === candidate) || resolutions[0];
              })()
            : undefined;

    let qualities: string[] | null = null;
    if (Array.isArray(obj.qualities)) {
        const cleaned = Array.from(
            new Set(
                obj.qualities
                    .map((item) => String(item || "").trim().toLowerCase())
                    .filter((item) => VALID_IMAGE_QUALITIES.has(item)),
            ),
        );
        qualities = cleaned.length ? cleaned : null;
    }
    const defaultQuality =
        qualities && qualities.length
            ? (() => {
                  const candidate = String(obj.defaultQuality || "").trim().toLowerCase();
                  return qualities.find((q) => q === candidate) || qualities[0];
              })()
            : undefined;

    return {
        ratios: safeRatios,
        allowCustomSize: obj.allowCustomSize !== false,
        resolutions,
        ...(defaultResolution ? { defaultResolution } : {}),
        qualities,
        ...(defaultQuality ? { defaultQuality } : {}),
        maxCount: clampInt(obj.maxCount, 1, 16, 8),
        transparentBackground: Boolean(obj.transparentBackground),
        ...(hint ? { hint } : {}),
        ...(description ? { description } : {}),
    };
}

type ChannelLike = {
    id: string;
    models: Array<{ name: string; imageSpec?: ImageModelSpec }>;
};

function stripModelDecorators(name: string): string {
    const raw = (name || "").trim();
    if (!raw) return "";
    const tail = raw.includes("::") ? raw.slice(raw.lastIndexOf("::") + 2) : raw;
    return tail.replace(/（[^）]*）$/, "").replace(/@[^@]*$/, "").trim().toLowerCase();
}

function lookupRawImageModelSpec(
    channels: ChannelLike[] | undefined,
    rawModel: string | undefined,
): ImageModelSpec | null {
    const query = (rawModel || "").trim();
    if (!query || !Array.isArray(channels) || !channels.length) return null;

    if (query.includes("::")) {
        const idx = query.indexOf("::");
        const channelId = query.slice(0, idx);
        const modelName = query.slice(idx + 2);
        const channel = channels.find((c) => c.id === channelId);
        const exact = channel?.models.find((m) => m.name === modelName);
        if (exact?.imageSpec) return sanitizeImageModelSpec(exact.imageSpec);
    }

    for (const channel of channels) {
        const exact = channel.models.find((m) => m.name === query);
        if (exact?.imageSpec) return sanitizeImageModelSpec(exact.imageSpec);
    }

    const bare = stripModelDecorators(query);
    if (!bare) return null;
    for (const channel of channels) {
        const hit = channel.models.find((m) => stripModelDecorators(m.name) === bare && m.imageSpec);
        if (hit?.imageSpec) return sanitizeImageModelSpec(hit.imageSpec);
    }
    return null;
}

/**
 * 从渠道表里查找当前模型绑定的自定义 imageSpec（参数级）。
 * metaOnly（仅保存了悬停说明/顶部提示）返回 null，避免覆盖模型内置默认参数。
 */
export function findCustomImageModelSpec(
    channels: ChannelLike[] | undefined,
    rawModel: string | undefined,
): ImageModelSpec | null {
    const spec = lookupRawImageModelSpec(channels, rawModel);
    return spec && !spec.metaOnly ? spec : null;
}

/** 读取生图模型的展示元信息（下拉悬停说明 / 面板顶部提示），兼容 metaOnly 与完整自定义规格。 */
export function findImageModelMeta(
    channels: ChannelLike[] | undefined,
    rawModel: string | undefined,
): { description?: string; hint?: string } | null {
    const spec = lookupRawImageModelSpec(channels, rawModel);
    if (!spec || (!spec.description && !spec.hint)) return null;
    return {
        ...(spec.description ? { description: spec.description } : {}),
        ...(spec.hint ? { hint: spec.hint } : {}),
    };
}

/** 把任意分辨率值夹到自定义 spec 允许的集合里；spec.resolutions 为 null 时返回 null（请求省略）。 */
export function specImageResolutionFor(rawValue: string | undefined, spec: ImageModelSpec): string | null {
    if (!spec.resolutions || !spec.resolutions.length) return null;
    const value = String(rawValue || "").trim().toLowerCase();
    const hit = spec.resolutions.find((r) => r === value);
    if (hit) return hit;
    if ((!value || value === "auto") && spec.defaultResolution) {
        return spec.defaultResolution;
    }
    if (value === "auto") return spec.resolutions.includes("auto") ? "auto" : spec.defaultResolution || spec.resolutions[0];

    const numeric = spec.resolutions.filter((r) => r !== "auto");
    if (!numeric.length) return "auto";
    const targetRank = RESOLUTION_RANK[value] ?? RESOLUTION_RANK[spec.defaultResolution || numeric[0]] ?? 2048;
    let best = numeric[0];
    let bestGap = Infinity;
    for (const candidate of numeric) {
        const rank = RESOLUTION_RANK[candidate] ?? 2048;
        const gap = Math.abs(targetRank - rank);
        if (gap < bestGap - TIE_EPSILON) {
            bestGap = gap;
            best = candidate;
        }
    }
    return best;
}

/** 把任意画质值夹到自定义 spec 允许的集合里；spec.qualities 为 null 时返回 null（请求省略）。 */
export function specImageQualityFor(rawValue: string | undefined, spec: ImageModelSpec): string | null {
    if (!spec.qualities || !spec.qualities.length) return null;
    const value = String(rawValue || "").trim().toLowerCase();
    const hit = spec.qualities.find((q) => q === value);
    if (hit) return hit;
    if ((!value || value === "auto") && spec.defaultQuality) {
        return spec.defaultQuality;
    }
    if (value === "auto") return spec.qualities.includes("auto") ? "auto" : spec.defaultQuality || spec.qualities[0];

    const concrete = spec.qualities.filter((q) => q !== "auto");
    if (!concrete.length) return "auto";
    const targetRank = QUALITY_RANK[value] ?? QUALITY_RANK[spec.defaultQuality || concrete[0]] ?? 2;
    let best = concrete[0];
    let bestGap = Infinity;
    for (const candidate of concrete) {
        const rank = QUALITY_RANK[candidate] ?? 2;
        const gap = Math.abs(targetRank - rank);
        if (gap < bestGap - TIE_EPSILON) {
            bestGap = gap;
            best = candidate;
        }
    }
    return best;
}

/** 把任意比例或像素尺寸夹到自定义 spec 允许的集合里；allowCustomSize=true 时保留合法 WxH。 */
export function specImageSizeFor(rawSize: string | undefined, spec: ImageModelSpec): string {
    const allowed = spec.ratios.length ? spec.ratios : [...DEFAULT_IMAGE_RATIOS];
    const value = String(rawSize || "").trim().toLowerCase();
    if (value && allowed.includes(value)) return value;
    if (/^\d+x\d+$/i.test(value)) {
        if (spec.allowCustomSize !== false) return value;
        const [w, h] = value.split("x").map(Number);
        if (w > 0 && h > 0) return nearestRatioInList(w / h, allowed);
    }
    if (!value || value === "auto") {
        return allowed.includes("auto") ? "auto" : allowed[0];
    }
    const ratio = /^(\d{1,2})\s*[:/]\s*(\d{1,2})$/.exec(value);
    if (ratio && Number(ratio[2])) {
        return nearestRatioInList(Number(ratio[1]) / Number(ratio[2]), allowed);
    }
    return allowed.includes("auto") ? "auto" : allowed.includes("1:1") ? "1:1" : allowed[0];
}

function nearestRatioInList(target: number, allowed: string[]): string {
    const concrete = allowed.filter((r) => Boolean(RATIO_VALUES[r]));
    if (!Number.isFinite(target) || target <= 0 || !concrete.length) {
        return allowed.includes("1:1") ? "1:1" : allowed[0];
    }
    const targetLog = Math.log(target);
    let best = concrete[0];
    let bestGap = Infinity;
    for (const r of concrete) {
        const gap = Math.abs(targetLog - Math.log(RATIO_VALUES[r]));
        if (gap < bestGap - TIE_EPSILON) {
            bestGap = gap;
            best = r;
        }
    }
    return best;
}

export const NON_ADMIN_IMAGE_COUNT_DEFAULT = 4;
export const NON_ADMIN_IMAGE_COUNT_CEILING = 8;

export function specImageMaxCount(spec: ImageModelSpec | null | undefined, fallback = 8): number {
    if (!spec || spec.metaOnly) return fallback;
    return clampInt(spec.maxCount, 1, 16, fallback);
}

/** 与服务端 requestGuard.assertImageParams 同口径：管理员放行至 spec.maxCount（默认 fallback）；非管理员无 spec 兜底 4、有 spec 硬封顶 8。 */
export function specImageMaxCountForRole(spec: ImageModelSpec | null | undefined, isAdmin: boolean, fallback = 8): number {
    if (isAdmin) return specImageMaxCount(spec, fallback);
    if (!spec || spec.metaOnly) return Math.min(fallback, NON_ADMIN_IMAGE_COUNT_DEFAULT);
    return Math.min(NON_ADMIN_IMAGE_COUNT_CEILING, specImageMaxCount(spec, NON_ADMIN_IMAGE_COUNT_DEFAULT));
}

export function specImageCountFor(rawCount: unknown, spec: ImageModelSpec | null | undefined, fallbackCap = 8): number {
    const cap = specImageMaxCount(spec, fallbackCap);
    const n = Math.floor(Math.abs(Number(rawCount)) || 1);
    return Math.max(1, Math.min(cap, n));
}

export type ImageModelDefaults = {
    size?: string;
    resolution?: string;
    quality?: string;
    count?: string;
    background?: string;
};

/**
 * 切换生图模型时按自定义 imageSpec 计算默认/夹取后的参数补丁。
 * 未配置自定义 imageSpec 的模型返回空对象，保留用户当前配置不变。
 */
export function imageModelDefaults(
    channels: ChannelLike[] | undefined,
    model: string | undefined,
    current?: { size?: string; resolution?: string; quality?: string; count?: string | number; background?: string },
): ImageModelDefaults {
    const spec = findCustomImageModelSpec(channels, model);
    if (!spec) return {};
    const patch: ImageModelDefaults = {};
    if (spec.defaultResolution && spec.resolutions?.length) {
        patch.resolution = spec.defaultResolution;
    } else if (spec.resolutions && spec.resolutions.length) {
        const nextRes = specImageResolutionFor(current?.resolution, spec);
        if (nextRes && nextRes !== (current?.resolution || "").toLowerCase()) patch.resolution = nextRes;
    } else if (spec.resolutions === null && current?.resolution && current.resolution !== "auto") {
        patch.resolution = "auto";
    }
    if (spec.defaultQuality && spec.qualities?.length) {
        patch.quality = spec.defaultQuality;
    } else if (spec.qualities && spec.qualities.length) {
        const nextQuality = specImageQualityFor(current?.quality, spec);
        if (nextQuality && nextQuality !== (current?.quality || "").toLowerCase()) patch.quality = nextQuality;
    } else if (spec.qualities === null && current?.quality && current.quality !== "auto") {
        patch.quality = "auto";
    }
    if (current?.size) {
        const nextSize = specImageSizeFor(current.size, spec);
        if (nextSize !== current.size) patch.size = nextSize;
    } else if (!spec.ratios.includes("auto")) {
        patch.size = spec.ratios[0];
    }
    if (current?.count != null) {
        const max = specImageMaxCount(spec);
        if (Number(current.count) > max) patch.count = String(max);
    }
    if (!spec.transparentBackground && current?.background === "transparent") {
        patch.background = "";
    }
    return patch;
}

/** 分辨率显示标签（"auto" 交给调用方走 i18n）。 */
export function formatImageResolutionLabel(value: string): string {
    const lower = value.trim().toLowerCase();
    if (lower === "512") return "512";
    if (lower === "1k") return "1K";
    if (lower === "2k") return "2K";
    if (lower === "4k") return "4K";
    if (lower === "8k") return "8K";
    return value;
}

/** 汇总一段简洁的参数摘要（给渠道列表副标题 / 弹窗顶部胶囊复用）。 */
export function summarizeImageModelSpec(spec: ImageModelSpec | null | undefined): string {
    if (!spec || spec.metaOnly) return "";
    const ratioPart = `${spec.ratios.length} 比例`;
    const resPart = spec.resolutions?.length ? spec.resolutions.filter((r) => r !== "auto").map(formatImageResolutionLabel).join("/") || "自动" : "无分辨率";
    const qualityPart = spec.qualities?.length ? `${spec.qualities.length} 画质` : "无画质";
    const extras: string[] = [];
    if (spec.maxCount && spec.maxCount !== 8) extras.push(`≤${spec.maxCount}张`);
    if (spec.transparentBackground) extras.push("透明底");
    return [ratioPart, resPart, qualityPart, ...extras].join(" · ");
}
