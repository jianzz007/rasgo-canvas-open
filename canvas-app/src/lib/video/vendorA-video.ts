/**
 * 坤肉AI（doc.vendorA.com / api.vendorA.com）视频渠道适配器。
 *
 * 协议契约（2026-12 文档）：
 *   提交：POST https://api.vendorA.com/v1/videos
 *   查询：GET  https://api.vendorA.com/v1/videos/{id}
 *   鉴权：Authorization: Bearer <API_KEY>，Content-Type: application/json
 *   状态：queued / in_progress / processing / completed / failed
 *   结果：顶层 url 或 output[].url 数组
 */

import { specDurationFor, specRatioFor, specResolutionFor, validateVideoRefsSpec, type VideoModelSpec } from "./video-model-spec";

export interface VendorAModelSpec {
    minSeconds: number;
    maxSeconds: number;
    defaultSeconds?: number;
    /** 固定秒数列表（例如 seedance-2.0-fast-15s 固定 15s） */
    fixedSeconds?: number;
    resolutions: readonly string[];
    defaultResolution: string;
    ratios: readonly string[];
    maxImages: number;
    maxVideos: number;
    maxAudios: number;
    maxTotalMedia?: number;
    supportsFirstLastFrame?: boolean;
    supportsGenerateAudio?: boolean;
    /** 是否限制仅支持首尾帧/文生视频（如 kling-video-v4.5-preview） */
    firstLastOnly?: boolean;
    /** 1080p 时仅允许的画幅（如 wan-3.0 1080p 仅 16:9） */
    ratioFor1080p?: readonly string[];
    /** 带参考图/尾帧时最高分辨率（如 grok-imagine-video-1.5 最多 720p） */
    maxResolutionWithRef?: string;
}

const DEFAULT_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;

const VENDORA_MODEL_SPECS: Record<string, VendorAModelSpec> = {
    "muse-video": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 6,
        resolutions: ["480p", "720p", "1080p", "2k", "4k"],
        defaultResolution: "720p",
        ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "auto"],
        maxImages: 10,
        maxVideos: 5,
        maxAudios: 5,
        maxTotalMedia: 10,
        supportsFirstLastFrame: true,
        supportsGenerateAudio: true,
    },
    "wan-3.0": {
        minSeconds: 3,
        maxSeconds: 15,
        defaultSeconds: 5,
        resolutions: ["480p", "720p", "1080p"],
        defaultResolution: "720p",
        ratios: ["16:9", "9:16", "1:1", "adaptive"],
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 4,
        supportsFirstLastFrame: true,
        ratioFor1080p: ["16:9"],
    },
    "gemini-omni-1.2-flash-a": {
        minSeconds: 3,
        maxSeconds: 15,
        defaultSeconds: 4,
        resolutions: ["360p", "720p", "1080p", "4k"],
        defaultResolution: "720p",
        ratios: ["16:9", "9:16"],
        maxImages: 14,
        maxVideos: 5,
        maxAudios: 5,
        supportsFirstLastFrame: true,
    },
    "gemini-omni-1.2-flash-v": {
        minSeconds: 3,
        maxSeconds: 15,
        defaultSeconds: 4,
        resolutions: ["720p", "1080p"],
        defaultResolution: "720p",
        ratios: ["16:9", "9:16"],
        maxImages: 7,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: false,
    },
    "grok-imagine-video-1.5": {
        minSeconds: 1,
        maxSeconds: 15,
        defaultSeconds: 8,
        resolutions: ["480p", "720p", "1080p"],
        defaultResolution: "720p",
        ratios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
        maxImages: 8,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
        supportsGenerateAudio: true,
        maxResolutionWithRef: "720p",
    },
    "minimax-h3": {
        minSeconds: 4,
        maxSeconds: 15,
        defaultSeconds: 6,
        resolutions: ["768p", "2k"],
        defaultResolution: "768p",
        ratios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        maxImages: 9,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "kling-video-v4": {
        minSeconds: 3,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p", "1080p"],
        defaultResolution: "720p",
        ratios: ["16:9", "9:16", "1:1", "21:9", "adaptive"],
        maxImages: 10,
        maxVideos: 5,
        maxAudios: 0,
        supportsFirstLastFrame: true,
    },
    // 可灵 V4.5 Preview（2026-12-24 渠道文档）：文生视频 / 首帧 / 首尾帧（不支持参考素材），
    // 分辨率 1080p 必填，时长 10–45 秒整数必填，比例 16:9 / 9:16 / 4:3 / 3:4 / 1:1 / 21:9。
    "kling-video-v4.5-preview": {
        minSeconds: 10,
        maxSeconds: 45,
        defaultSeconds: 10,
        resolutions: ["1080p"],
        defaultResolution: "1080p",
        ratios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
        maxImages: 2,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
        firstLastOnly: true,
    },
    "vidu-q4-nopeak": {
        minSeconds: 2,
        maxSeconds: 16,
        defaultSeconds: 5,
        resolutions: ["480p", "720p", "1080p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "happywan-prime": {
        minSeconds: 4,
        maxSeconds: 45,
        defaultSeconds: 5,
        resolutions: ["480p", "720p", "1080p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 50,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "happywan-deal-720p": {
        minSeconds: 4,
        maxSeconds: 45,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 50,
        maxVideos: 0,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "seedance-2.6-deal": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.6-flash-deal": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.6-flash-deal-t": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "sd2.5-op-480p": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["480p"],
        defaultResolution: "480p",
        ratios: DEFAULT_RATIOS,
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "sd2.5-op-720p": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "sd2.5-op-1080p": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["1080p"],
        defaultResolution: "1080p",
        ratios: DEFAULT_RATIOS,
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-pro": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-v": {
        minSeconds: 5,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-flash-pro": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-flash": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-slow": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-slow-480p": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["480p"],
        defaultResolution: "480p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.0-pro": {
        minSeconds: 4,
        maxSeconds: 15,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.0-fast-slow": {
        minSeconds: 4,
        maxSeconds: 15,
        defaultSeconds: 5,
        resolutions: ["480p", "720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.0-fast-15s": {
        minSeconds: 15,
        maxSeconds: 15,
        fixedSeconds: 15,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.0-933": {
        minSeconds: 4,
        maxSeconds: 15,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.0-720p-933": {
        minSeconds: 5,
        maxSeconds: 15,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: DEFAULT_RATIOS,
        maxImages: 10,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
};

const FALLBACK_SPEC: VendorAModelSpec = {
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
    resolutions: ["480p", "720p", "1080p"],
    defaultResolution: "720p",
    ratios: DEFAULT_RATIOS,
    maxImages: 10,
    maxVideos: 5,
    maxAudios: 5,
    supportsFirstLastFrame: true,
};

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
    "720p": 720,
    "768p": 768,
    "1080p": 1080,
    "2k": 1440,
    "4k": 2160,
};

/** 剥离网关前缀（`gateway::`）和渠道路由后缀（`（渠道名）` / `@渠道id`）。 */
export function normalizeVendorAModel(model: string): string {
    const raw = (model || "").trim();
    if (!raw) return "";
    const tail = raw.includes("::") ? raw.slice(raw.lastIndexOf("::") + 2) : raw;
    return tail.replace(/（[^）]*）$/, "").replace(/@[^@]*$/, "").trim();
}

/** 可灵 V4.5 Preview：参数面板与 Agent 确认卡按该模型的专属值域（1080p / 10–45s / 6 比例）展示。 */
export const KLING_PREVIEW_VIDEO_MODEL = "kling-video-v4.5-preview";

export function isKlingPreviewVideoModel(model: string): boolean {
    return normalizeVendorAModel(model).toLowerCase() === KLING_PREVIEW_VIDEO_MODEL;
}

/** HappyWan Deal 720p：固定 720p / 4–45s / 最多 50 张图 + 10 段音频参考（不支持参考视频）。 */
export const HAPPYWAN_DEAL_VIDEO_MODEL = "happywan-deal-720p";

export function isHappyWanDealVideoModel(model: string): boolean {
    return normalizeVendorAModel(model).toLowerCase() === HAPPYWAN_DEAL_VIDEO_MODEL;
}

/** 参数面板与 Agent 确认卡按渠道规格（固定分辨率 + 整数时长 + 渠道比例列表）展示的坤肉AI模型。 */
export function isVendorASpecVideoModel(model: string): boolean {
    return isKlingPreviewVideoModel(model) || isHappyWanDealVideoModel(model);
}

/** 判断 baseUrl 是否为坤肉AI渠道。 */
export function isVendorABaseUrl(baseUrl: string): boolean {
    const value = (baseUrl || "").trim().toLowerCase();
    if (!value) return false;
    try {
        const host = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`).hostname.toLowerCase();
        return host === "vendorA.com" || host.endsWith(".vendorA.com");
    } catch {
        return value.includes("vendorA.com");
    }
}

export function getVendorAModelSpec(model: string): VendorAModelSpec {
    const bare = normalizeVendorAModel(model).toLowerCase();
    return VENDORA_MODEL_SPECS[bare] || FALLBACK_SPEC;
}

export function vendorADurationFor(secondsValue: string, spec: VendorAModelSpec): number {
    if (spec.fixedSeconds != null) return spec.fixedSeconds;
    const raw = Number(secondsValue);
    const fallback = spec.defaultSeconds ?? spec.minSeconds;
    const seconds = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
    return Math.max(spec.minSeconds, Math.min(spec.maxSeconds, seconds));
}

export function vendorAResolutionFor(vquality: string, spec: VendorAModelSpec, hasRefOrLastFrame = false): string {
    const allowed = spec.resolutions;
    if (allowed.length === 1) return allowed[0];

    const value = (vquality || "").trim().toLowerCase();
    let targetRank = RESOLUTION_RANK[spec.defaultResolution] ?? 720;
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

    let candidates = [...allowed];
    if (hasRefOrLastFrame && spec.maxResolutionWithRef) {
        const cap = RESOLUTION_RANK[spec.maxResolutionWithRef.toLowerCase()] ?? 720;
        const filtered = candidates.filter((res) => (RESOLUTION_RANK[res.toLowerCase()] ?? 720) <= cap);
        if (filtered.length) candidates = filtered;
    }

    let best = candidates[0];
    let bestGap = Infinity;
    for (const res of candidates) {
        const rank = RESOLUTION_RANK[res.toLowerCase()] ?? 720;
        const gap = Math.abs(targetRank - rank);
        if (gap < bestGap) {
            bestGap = gap;
            best = res;
        }
    }
    return best;
}

export function vendorARatioFor(size: string, allowedRatios: readonly string[]): string | null {
    const value = (size || "").trim().toLowerCase();
    if (!value) return null;
    if (value === "auto" || value === "adaptive") {
        if (allowedRatios.includes(value)) return value;
        return null;
    }
    if (allowedRatios.includes(value)) return value;

    let target = 0;
    const pixel = /^(\d{2,5})\s*[xX×*]\s*(\d{2,5})$/.exec(value);
    if (pixel) {
        const width = Number(pixel[1]);
        const height = Number(pixel[2]);
        if (!width || !height) return null;
        target = width / height;
    } else {
        const ratio = /^(\d{1,2})\s*[:/]\s*(\d{1,2})$/.exec(value);
        if (!ratio || !Number(ratio[2])) return null;
        target = Number(ratio[1]) / Number(ratio[2]);
    }
    if (!Number.isFinite(target) || target <= 0) return null;

    const concrete = allowedRatios.filter((r) => Boolean(RATIO_VALUES[r]));
    if (!concrete.length) return null;

    let best = concrete[0];
    let bestGap = Infinity;
    const targetLog = Math.log(target);
    for (const r of concrete) {
        const gap = Math.abs(targetLog - Math.log(RATIO_VALUES[r]));
        if (gap < bestGap) {
            bestGap = gap;
            best = r;
        }
    }
    return best;
}

export type VendorAVideoPayloadInput = {
    model: string;
    prompt: string;
    secondsValue: string;
    vquality: string;
    size: string;
    imageUrls: string[];
    videoUrls?: string[];
    audioUrls?: string[];
    videoDurationsSec?: number[];
    audioDurationsSec?: number[];
    /** 画布 videoRefMode：fl=首尾帧，ref=普通参考 */
    refMode?: string;
    generateAudio?: boolean;
    /** 管理员在 providers.json 中自定义的模型规格，存在时优先生效。 */
    specOverride?: VideoModelSpec | null;
};

/** 组装坤肉AI `/v1/videos` JSON 请求体，非法组合直接抛中文错误。 */
export function buildVendorAVideoPayload(input: VendorAVideoPayloadInput): Record<string, unknown> {
    const model = normalizeVendorAModel(input.model);
    if (!model) throw new Error("请先选择视频模型");
    const prompt = (input.prompt || "").trim();
    if (!prompt) throw new Error("请填写视频提示词");

    const baseSpec = getVendorAModelSpec(model);
    const custom = input.specOverride || null;
    const spec: VendorAModelSpec = custom
        ? {
              ...baseSpec,
              ratios: custom.ratios,
              resolutions: custom.resolutions ?? [],
              defaultResolution: custom.defaultResolution || custom.resolutions?.[0] || "",
              minSeconds: custom.duration.mode === "range" ? custom.duration.min : Math.min(...custom.duration.options.filter((o): o is number => typeof o === "number"), 5),
              maxSeconds: custom.duration.mode === "range" ? custom.duration.max : Math.max(...custom.duration.options.filter((o): o is number => typeof o === "number"), 15),
              maxImages: custom.refs?.maxImages ?? baseSpec.maxImages,
              maxVideos: custom.refs?.maxVideos ?? baseSpec.maxVideos,
              maxAudios: custom.refs?.maxAudios ?? baseSpec.maxAudios,
              firstLastOnly: custom.refs?.firstLastOnly ?? baseSpec.firstLastOnly,
              supportsGenerateAudio: custom.generateAudio?.enabled ?? baseSpec.supportsGenerateAudio,
          }
        : baseSpec;
    const images = (input.imageUrls || []).map((u) => u.trim()).filter(Boolean);
    const videos = (input.videoUrls || []).map((u) => u.trim()).filter(Boolean);
    const audios = (input.audioUrls || []).map((u) => u.trim()).filter(Boolean);

    if (videos.length > 0 && spec.maxVideos === 0) {
        throw new Error(`模型 ${model} 不支持参考视频，请移除后重试`);
    }
    if (audios.length > 0 && spec.maxAudios === 0) {
        throw new Error(`模型 ${model} 不支持参考音频，请移除后重试`);
    }
    if (images.length > spec.maxImages) {
        throw new Error(`模型 ${model} 参考图最多 ${spec.maxImages} 张`);
    }
    if (videos.length > spec.maxVideos) {
        throw new Error(`模型 ${model} 参考视频最多 ${spec.maxVideos} 段`);
    }
    if (audios.length > spec.maxAudios) {
        throw new Error(`模型 ${model} 参考音频最多 ${spec.maxAudios} 段`);
    }
    if (spec.maxTotalMedia != null && images.length + videos.length + audios.length > spec.maxTotalMedia) {
        throw new Error(`模型 ${model} 参考素材总数最多 ${spec.maxTotalMedia} 个`);
    }

    // firstLastOnly 模型（如 kling-video-v4.5-preview）默认 refMode 为 "fl"，0 份素材时视为纯文生视频
    const wantsFrames = input.refMode === "fl" && !(spec.firstLastOnly && images.length === 0 && videos.length === 0 && audios.length === 0);
    if (wantsFrames && spec.supportsFirstLastFrame === false) {
        throw new Error(`模型 ${model} 不支持首尾帧模式，请切回参考图模式`);
    }
    if (wantsFrames && (images.length < 1 || images.length > 2)) {
        throw new Error("首尾帧模式需要 1–2 张参考图（只给 1 张即定首帧）");
    }
    if (spec.firstLastOnly && images.length > 2) {
        throw new Error(`模型 ${model} 仅支持文生视频或首尾帧（最多 2 张图）`);
    }
    if (custom?.refs) {
        validateVideoRefsSpec(custom.refs, {
            imagesCount: images.length,
            videosCount: videos.length,
            audiosCount: audios.length,
            refMode: input.refMode,
            videoDurationsSec: input.videoDurationsSec,
            audioDurationsSec: input.audioDurationsSec,
            modelLabel: model,
        });
    }

    const hasRefOrLastFrame = images.length > 0 || videos.length > 0;
    const resolution = custom
        ? specResolutionFor(input.vquality, custom)
        : vendorAResolutionFor(input.vquality, spec, hasRefOrLastFrame);
    const allowedRatios = resolution === "1080p" && spec.ratioFor1080p ? spec.ratioFor1080p : spec.ratios;
    const aspectRatio = custom ? specRatioFor(input.size, custom) : vendorARatioFor(input.size, allowedRatios);
    const rawDuration = custom ? specDurationFor(input.secondsValue, custom) : vendorADurationFor(input.secondsValue, spec);

    const payload: Record<string, unknown> = {
        model,
        prompt,
        duration: rawDuration === "auto" ? spec.minSeconds : rawDuration,
        ...(resolution ? { resolution } : {}),
    };
    if (aspectRatio) payload.aspect_ratio = aspectRatio;

    if (images.length > 0) {
        if (wantsFrames || (spec.firstLastOnly && images.length <= 2)) {
            payload.reference_images = images.map((url, idx) => ({
                url,
                role: idx === 0 ? "first_frame" : "last_frame",
            }));
        } else {
            payload.reference_images = images;
        }
    }
    if (videos.length > 0) payload.reference_videos = videos;
    if (audios.length > 0) payload.reference_audios = audios;
    if (spec.supportsGenerateAudio && typeof input.generateAudio === "boolean") {
        payload.generate_audio = input.generateAudio;
    }
    return payload;
}
