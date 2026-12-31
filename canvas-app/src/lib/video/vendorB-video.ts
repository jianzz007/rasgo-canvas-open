/**
 * 大趴菜API（api.vendorB.com/docs#section-3，文档 v3）视频渠道适配器。
 *
 * 协议契约：
 *   提交：POST https://api.vendorB.com/v1/videos （返回 HTTP 200，任务 ID 在 id 字段，无幂等键）
 *   查询：GET  https://api.vendorB.com/v1/videos/{video_id} （10–30s 推荐；unknown 视为 pending）
 *   下载：GET  https://api.vendorB.com/v1/videos/{video_id}/content （video/mp4，Bearer 鉴权）
 *   约束：仅接受公网 HTTPS URL，拒绝内联 base64；不支持 resolution 的模型必须省略该字段。
 */

import { specDurationFor, specRatioFor, specResolutionFor, validateVideoRefsSpec, type VideoModelSpec } from "./video-model-spec";

export interface VendorBModelSpec {
    minSeconds: number;
    maxSeconds: number;
    defaultSeconds: number;
    /** 离散可选时长（如 seedance-2.0 仅 5|10|15） */
    discreteSeconds?: readonly number[];
    /** 支持的分辨率列表；null 表示该模型不接受 resolution 字段，必须省略 */
    resolutions: readonly string[] | null;
    defaultResolution?: string;
    ratios: readonly string[];
    maxImages: number;
    maxVideos: number;
    maxAudios: number;
    requiresMedia?: boolean;
    supportsFirstLastFrame?: boolean;
}

const RATIOS_6 = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
const RATIOS_3 = ["16:9", "9:16", "1:1"] as const;

const VENDORB_MODEL_SPECS: Record<string, VendorBModelSpec> = {
    "seedance-2.0": {
        minSeconds: 5,
        maxSeconds: 15,
        defaultSeconds: 5,
        discreteSeconds: [5, 10, 15],
        resolutions: null,
        ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
    },
    "seedance-2.0-plus": {
        minSeconds: 5,
        maxSeconds: 15,
        defaultSeconds: 5,
        discreteSeconds: [5, 10, 15],
        resolutions: ["480p", "720p", "1080p"],
        defaultResolution: "720p",
        ratios: RATIOS_3,
        maxImages: 9,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.0-4": {
        minSeconds: 4,
        maxSeconds: 15,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: RATIOS_6,
        maxImages: 9,
        maxVideos: 3,
        maxAudios: 3,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus": {
        minSeconds: 4,
        maxSeconds: 10,
        defaultSeconds: 5,
        resolutions: ["480p"],
        defaultResolution: "480p",
        ratios: ["adaptive", "16:9", "4:3", "1:1", "3:4", "9:16", "21:9"],
        maxImages: 30,
        maxVideos: 0,
        maxAudios: 10,
        requiresMedia: true,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus-1": {
        minSeconds: 5,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: null,
        ratios: RATIOS_3,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus-2": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: RATIOS_6,
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus-3": {
        minSeconds: 30,
        maxSeconds: 30,
        defaultSeconds: 30,
        discreteSeconds: [30],
        resolutions: ["720p", "1080p"],
        defaultResolution: "720p",
        ratios: ["16:9", "9:16", "1:1", "3:4"],
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus-4": {
        minSeconds: 5,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p", "1080p", "2k", "4k"],
        defaultResolution: "720p",
        ratios: ["auto", ...RATIOS_6],
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus-5": {
        minSeconds: 5,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: null,
        ratios: RATIOS_3,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus-6": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["480p", "720p", "1080p", "4K"],
        defaultResolution: "720p",
        ratios: RATIOS_6,
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "seedance-2.5-plus-7": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["480p", "720p"],
        defaultResolution: "720p",
        ratios: RATIOS_6,
        maxImages: 30,
        maxVideos: 0,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    // seedance-2.5-plus-9（大趴菜API 渠道文档）：固定 720p，时长 5–30 秒，最多 30 图 / 10 音频参考，不支持参考视频。
    "seedance-2.5-plus-9": {
        minSeconds: 5,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: RATIOS_6,
        maxImages: 30,
        maxVideos: 0,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    // seedance-2.6-flash-2（大趴菜API 渠道文档）：固定 720p，时长 4–30 秒，最多 10 图 / 5 视频 / 5 音频参考。
    "seedance-2.6-flash-2": {
        minSeconds: 4,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: ["720p"],
        defaultResolution: "720p",
        ratios: RATIOS_6,
        maxImages: 10,
        maxVideos: 5,
        maxAudios: 5,
        supportsFirstLastFrame: true,
    },
    // HappyWan（大趴菜API 渠道文档）：480p / 720p / 1080p 三档，时长 2–45 秒，最多 50 图 / 10 视频 / 10 音频参考。
    "happywan": {
        minSeconds: 2,
        maxSeconds: 45,
        defaultSeconds: 5,
        resolutions: ["480p", "720p", "1080p"],
        defaultResolution: "720p",
        ratios: RATIOS_6,
        maxImages: 50,
        maxVideos: 10,
        maxAudios: 10,
        supportsFirstLastFrame: true,
    },
    "wan-3.0": {
        minSeconds: 5,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: null,
        ratios: RATIOS_3,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
    },
    "minimax-h3": {
        minSeconds: 5,
        maxSeconds: 30,
        defaultSeconds: 5,
        resolutions: null,
        ratios: RATIOS_3,
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 0,
        supportsFirstLastFrame: true,
    },
};

const FALLBACK_SPEC: VendorBModelSpec = {
    minSeconds: 5,
    maxSeconds: 15,
    defaultSeconds: 5,
    resolutions: null,
    ratios: RATIOS_6,
    maxImages: 10,
    maxVideos: 3,
    maxAudios: 3,
    supportsFirstLastFrame: true,
};

const RATIO_VALUES: Record<string, number> = {
    "21:9": 21 / 9,
    "16:9": 16 / 9,
    "4:3": 4 / 3,
    "1:1": 1,
    "3:4": 3 / 4,
    "9:16": 9 / 16,
};

const RESOLUTION_RANK: Record<string, number> = {
    "480p": 480,
    "720p": 720,
    "1080p": 1080,
    "2k": 1440,
    "4k": 2160,
};

/** 剥离网关前缀（`gateway::`）和渠道路由后缀（`（渠道名）` / `@渠道id`）。 */
export function normalizeVendorBModel(model: string): string {
    const raw = (model || "").trim();
    if (!raw) return "";
    const tail = raw.includes("::") ? raw.slice(raw.lastIndexOf("::") + 2) : raw;
    return tail.replace(/（[^）]*）$/, "").replace(/@[^@]*$/, "").trim();
}

/** 判断 baseUrl 是否为大趴菜API渠道。 */
export function isVendorBBaseUrl(baseUrl: string): boolean {
    const value = (baseUrl || "").trim().toLowerCase();
    if (!value) return false;
    try {
        const host = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`).hostname.toLowerCase();
        return host === "vendorB.com" || host.endsWith(".vendorB.com");
    } catch {
        return value.includes("vendorB.com");
    }
}

/** 大趴菜仅接受公网 HTTPS URL，拒绝 base64 data URI、blob 与内网相对路径。 */
export function isVendorBPublicHttpsUrl(url: string): boolean {
    const value = (url || "").trim();
    if (!/^https:\/\//i.test(value)) return false;
    try {
        const host = new URL(value).hostname.toLowerCase();
        if (host === "localhost" || host === "127.0.0.1" || host === "::1") return false;
        return true;
    } catch {
        return false;
    }
}

export function getVendorBModelSpec(model: string): VendorBModelSpec {
    const bare = normalizeVendorBModel(model).toLowerCase();
    return VENDORB_MODEL_SPECS[bare] || FALLBACK_SPEC;
}

/** 参数面板与 Agent 确认卡按渠道规格（固定档位 + 整数时长 + 渠道比例列表）展示的大趴菜API模型。 */
export function isVendorBSpecVideoModel(model: string): boolean {
    const bare = normalizeVendorBModel(model).toLowerCase();
    return bare === "seedance-2.5-plus-9" || bare === "seedance-2.6-flash-2" || bare === "happywan";
}

export function vendorBDurationFor(secondsValue: string, spec: VendorBModelSpec): number {
    const raw = Number(secondsValue);
    const seconds = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : spec.defaultSeconds;
    if (spec.discreteSeconds?.length) {
        let best = spec.discreteSeconds[0];
        let bestGap = Infinity;
        for (const candidate of spec.discreteSeconds) {
            const gap = Math.abs(seconds - candidate);
            if (gap < bestGap) {
                bestGap = gap;
                best = candidate;
            }
        }
        return best;
    }
    return Math.max(spec.minSeconds, Math.min(spec.maxSeconds, seconds));
}

export function vendorBResolutionFor(vquality: string, spec: VendorBModelSpec): string | null {
    if (!spec.resolutions?.length) return null;
    if (spec.resolutions.length === 1) return spec.resolutions[0];

    const value = (vquality || "").trim().toLowerCase();
    let targetRank = RESOLUTION_RANK[(spec.defaultResolution || "720p").toLowerCase()] ?? 720;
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
        if (gap < bestGap) {
            bestGap = gap;
            best = res;
        }
    }
    return best;
}

export function vendorBRatioFor(size: string, allowedRatios: readonly string[]): string {
    const value = (size || "").trim().toLowerCase();
    if (value && allowedRatios.includes(value)) return value;
    if (value === "auto" || value === "adaptive") {
        if (allowedRatios.includes("auto")) return "auto";
        if (allowedRatios.includes("adaptive")) return "adaptive";
        return allowedRatios[0] || "16:9";
    }

    let target = 0;
    const pixel = /^(\d{2,5})\s*[xX×*]\s*(\d{2,5})$/.exec(value);
    if (pixel) {
        const width = Number(pixel[1]);
        const height = Number(pixel[2]);
        if (width > 0 && height > 0) target = width / height;
    } else {
        const ratio = /^(\d{1,2})\s*[:/]\s*(\d{1,2})$/.exec(value);
        if (ratio && Number(ratio[2])) target = Number(ratio[1]) / Number(ratio[2]);
    }

    const concrete = allowedRatios.filter((r) => Boolean(RATIO_VALUES[r]));
    if (!Number.isFinite(target) || target <= 0 || !concrete.length) {
        return allowedRatios.includes("16:9") ? "16:9" : allowedRatios[0] || "16:9";
    }

    let best = concrete[0];
    let bestGap = Infinity;
    const targetLog = Math.log(target);
    // 对数距离相等的对称情形（如 4:3 到 16:9 与 1:1、3:4 到 9:16 与 1:1）受浮点误差影响会差 1e-16 量级，
    // 这里按容差视为并列，保留允许列表靠前的画幅（16:9 → 9:16 → 1:1）。
    const TIE_EPSILON = 1e-9;
    for (const r of concrete) {
        const gap = Math.abs(targetLog - Math.log(RATIO_VALUES[r]));
        if (gap < bestGap - TIE_EPSILON) {
            bestGap = gap;
            best = r;
        }
    }
    return best;
}

export type VendorBVideoPayloadInput = {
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
    /** 管理员在 providers.json 中自定义的模型规格，存在时优先生效。 */
    specOverride?: VideoModelSpec | null;
};

/** 组装大趴菜API `/v1/videos` JSON 请求体；严格校验 HTTPS URL 并对不支持 resolution 的模型省略该字段。 */
export function buildVendorBVideoPayload(input: VendorBVideoPayloadInput): Record<string, unknown> {
    const model = normalizeVendorBModel(input.model);
    if (!model) throw new Error("请先选择视频模型");
    const prompt = (input.prompt || "").trim();
    if (!prompt) throw new Error("请填写视频提示词");

    const baseSpec = getVendorBModelSpec(model);
    const custom = input.specOverride || null;
    const spec: VendorBModelSpec = custom
        ? {
              ...baseSpec,
              ratios: custom.ratios,
              resolutions: custom.resolutions,
              defaultResolution: custom.defaultResolution,
              minSeconds: custom.duration.mode === "range" ? custom.duration.min : Math.min(...custom.duration.options.filter((o): o is number => typeof o === "number"), 5),
              maxSeconds: custom.duration.mode === "range" ? custom.duration.max : Math.max(...custom.duration.options.filter((o): o is number => typeof o === "number"), 15),
              defaultSeconds: custom.duration.mode === "range" ? (custom.duration.default ?? custom.duration.min) : (typeof custom.duration.default === "number" ? custom.duration.default : 5),
              discreteSeconds: custom.duration.mode === "enum" ? custom.duration.options.filter((o): o is number => typeof o === "number") : undefined,
              maxImages: custom.refs?.maxImages ?? baseSpec.maxImages,
              maxVideos: custom.refs?.maxVideos ?? baseSpec.maxVideos,
              maxAudios: custom.refs?.maxAudios ?? baseSpec.maxAudios,
              requiresMedia: custom.refs?.requiresMedia ?? baseSpec.requiresMedia,
          }
        : baseSpec;
    const images = (input.imageUrls || []).map((u) => u.trim()).filter(Boolean);
    const videos = (input.videoUrls || []).map((u) => u.trim()).filter(Boolean);
    const audios = (input.audioUrls || []).map((u) => u.trim()).filter(Boolean);

    const allMedia = [...images, ...videos, ...audios];
    for (const url of allMedia) {
        if (!isVendorBPublicHttpsUrl(url)) {
            throw new Error("当前视频模型仅接受公网 HTTPS 参考素材链接，不支持 base64 或本地地址");
        }
    }

    if (spec.requiresMedia && allMedia.length === 0) {
        throw new Error(`模型 ${model} 不支持纯文生视频，请至少添加 1 个参考素材`);
    }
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

    const wantsFrames = input.refMode === "fl";
    if (wantsFrames && (images.length < 1 || images.length > 2)) {
        throw new Error("首尾帧模式需要 1–2 张参考图（只给 1 张即定首帧）");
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

    const rawDuration = custom ? specDurationFor(input.secondsValue, custom) : vendorBDurationFor(input.secondsValue, spec);
    const payload: Record<string, unknown> = {
        model,
        prompt,
        duration: rawDuration === "auto" ? spec.defaultSeconds : rawDuration,
        ratio: custom ? specRatioFor(input.size, custom) : vendorBRatioFor(input.size, spec.ratios),
    };

    const resolution = custom ? specResolutionFor(input.vquality, custom) : vendorBResolutionFor(input.vquality, spec);
    if (resolution) payload.resolution = resolution;

    if (wantsFrames) {
        const media: Array<{ type: string; url: string }> = [
            { type: "first_frame", url: images[0] },
            ...(images[1] ? [{ type: "last_frame", url: images[1] }] : []),
            ...videos.map((url) => ({ type: "video", url })),
            ...audios.map((url) => ({ type: "reference_audio", url })),
        ];
        payload.input = { media };
        payload.mode = "image_reference";
    } else if (allMedia.length > 0) {
        if (images.length) payload.images = images;
        if (videos.length) payload.videos = videos;
        if (audios.length) payload.audios = audios;
        payload.mode = "image_reference";
    } else {
        payload.mode = "text_to_video";
    }

    return payload;
}
