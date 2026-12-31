/**
 * WeNew / vendorC（ai.vendorC.com）H3 视频的**渠道级**参数映射（2026-11-06）。
 *
 * 为什么单独成模块、而不是改 `minimax-h3-video.ts` 的默认值域：
 * 这条链和 openaiCompat 那条**是同一个协议家族、不同的字段契约**。openaiCompat 收的是
 * `seconds/resolution/size/image_urls/first_frame_image/last_frame_image`；本站收的是
 * `seconds/resolution/aspect_ratio/images/audios/first_frame/last_frame`，模型 ID 还必须叫 `h3_video`。
 * 两套别名并不交叉（`image_urls`、`first_frame_image`、`last_frame_image` 都不在对方的别名表里，
 * 而对方会「忽略未知字段」→ 改了全局默认值就会让 openaiCompat 轨静默丢参考图）。
 * 所以这里按渠道独立成一套映射，`minimax-h3-video.ts` 一行不动。
 *
 * 值域（来源：https://ai.vendorC.com/docs/ 的 H3 段与 OpenAI 兼容轨参数表，2026-12-27 按文档更新）：
 *   秒 4–15 整数（文档 768p 4–30 / 1080p 4–15，用户拍板 768p 也封顶 15）｜画质仅 768p/1080p
 *   画幅 21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16（比 openaiCompat 那三档宽）
 *   参考图 ≤9 张、参考视频 ≤3 段（总时长 ≤15 s）、参考音频 ≤3 段（每段 2–15 s，合计 ≤15 s）；
 *   图片+视频视觉素材合计 ≤12；传音频时至少要有 1 个视觉素材
 *   首尾帧「给一个就够」，与参考图/参考视频/参考音频互斥
 *   高级：seed（顶层）、martial_arts / motion_speed（放 metadata 对象里，仅 martial_arts=true 时）
 */

import { specDurationFor, specResolutionFor, type VideoModelSpec } from "./video-model-spec";

/** 上游唯一的模型 ID。渠道里看到的名字（`h3_video` / `h3-video`）只是展示别名。 */
export const VENDORC_H3_PRODUCT = "h3_video";

export const VENDORC_H3_LIMITS = {
    minSeconds: 4,
    maxSeconds: 15,
    /** 只有这两档；480p 在该站不存在。 */
    qualities: ["768p", "1080p"] as const,
    /** 按宽高比就近折算的合法画幅，顺序即"首选"顺序。 */
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const,
    maxImages: 9,
    maxVideos: 3,
    maxAudios: 3,
    /** 图片+视频视觉素材合计上限（不含音频） */
    maxTotalVisual: 12,
    videoMaxTotalSeconds: 15,
    audioMinSeconds: 2,
    audioMaxSeconds: 15,
    audioMaxTotalSeconds: 15,
} as const;

/**
 * 分派判据（模型名）。
 * 认 `h3_video` / `h3-video` / `h3video` 以及带渠道前缀（`gateway::h3_video`）的写法；
 * **显式排除含 minimax 的名字** —— 那是 openaiCompat 轨的 `minimax-h3` 家族，撞进来就会发错字段名。
 * 内置网关的模型值带「（渠道名）」路由后缀（如 `h3_video（SEE）`），这里先剥掉后缀再判，
 * 否则正则认不出、vendorC 适配器被跳过、请求落到通用 multipart 轨（2026-11-20 定位）。
 */
export function isVendorCH3VideoModel(model: string) {
    const raw = (model || "").trim().toLowerCase();
    if (!raw) return false;
    const tail = raw.includes("::") ? raw.slice(raw.lastIndexOf("::") + 2) : raw;
    // 剥掉渠道路由后缀：「（渠道名）」与旧写法「@渠道id」两种都认。
    const bare = tail.replace(/（[^）]*）$/, "").replace(/@[^@]*$/, "");
    if (bare.includes("minimax")) return false;
    return /^h3[_\-\s]?video$/.test(bare.replace(/\s+/g, ""));
}

/** 分派判据（渠道地址）：同一个渠道里用户把模型命名成 `minimax-h3` 也照这条轨走。 */
export function isVendorCH3BaseUrl(baseUrl: string) {
    const value = (baseUrl || "").trim().toLowerCase();
    if (!value) return false;
    try {
        const host = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`).hostname.toLowerCase();
        return host === "vendorC.com" || host.endsWith(".vendorC.com");
    } catch {
        return value.includes("ai.vendorC.com");
    }
}

export type VendorCH3Mode = "t2v" | "ref" | "fl" | "audio";

/** 画布 `vquality` → 上游两档。**永远不产生 480p**（该站没有这档，发了必 422）。
 *  面板存纯数字（"360"…"2160"），也兼容命名值；≤720 落 768p，≥1080 落 1080p。
 *  传了自定义 videoSpec 时按 spec.resolutions 就近取。 */
export function vendorCQualityFor(vquality: string, spec?: VideoModelSpec | null): string {
    if (spec?.resolutions?.length) {
        const picked = specResolutionFor(vquality, spec);
        if (picked) return picked;
    }
    const value = (vquality || "").trim().toLowerCase();
    const numeric = /^(\d{3,4})p?$/.exec(value);
    if (numeric) return Number(numeric[1]) >= 1080 ? "1080p" : "768p";
    if (["high", "hd", "fhd", "2k", "qhd", "4k", "uhd", "1080p", "1440p", "2160p"].includes(value)) return "1080p";
    return "768p";
}

/** 画布秒数 → 4–15 整数（默认 5）。上游下限是 4（openaiCompat 是 1），面板能选到的 1–3 秒在这里抬到 4，
 *  否则就是一个必然 422 的请求。传了自定义 videoSpec 时按 spec.duration 取值。 */
export function vendorCSecondsFor(secondsValue: string, spec?: VideoModelSpec | null): number {
    if (spec) {
        const value = specDurationFor(secondsValue, spec);
        if (typeof value === "number") return value;
    }
    const seconds = Math.floor(Number(secondsValue) || 5);
    return Math.max(VENDORC_H3_LIMITS.minSeconds, Math.min(VENDORC_H3_LIMITS.maxSeconds, seconds));
}

const RATIO_VALUES: Record<string, number> = { "21:9": 21 / 9, "16:9": 16 / 9, "4:3": 4 / 3, "1:1": 1, "3:4": 3 / 4, "9:16": 9 / 16 };

/** 画布 `size` → 合法画幅（就近）。面板存像素串（"1280x720" 与自填 WxH），也兼容比例串；
 *  `auto`/空/垃圾值返回 null，整个不发，交给上游默认。
 *
 *  为什么用「六选一就近」而不是 openaiCompat 那套三档阈值：这条链有 6 个合法画幅，
 *  960x720（1.33）在三档口径里会被判成 16:9，在这里能正确落到 4:3。
 *
 *  比较用**对数距离**而不是折成「长边/短边」：折了就把 4:3 与 3:4 压成同一个数，
 *  竖版 720x960 会被判成横版 4:3；对数距离对倒数等价、又保留横竖方向。 */
export function vendorCRatioFor(size: string, allowedRatios?: readonly string[] | null): string | null {
    const value = (size || "").trim();
    if (!value || value === "auto") return null;
    if (RATIO_VALUES[value]) return value;
    const candidates = ((allowedRatios && allowedRatios.length ? allowedRatios : VENDORC_H3_LIMITS.ratios) as readonly string[]).filter((r) => RATIO_VALUES[r]);
    if (!candidates.length) return null;
    const pixel = /^(\d{2,5})\s*[xX×*]\s*(\d{2,5})$/.exec(value);
    let target = 0;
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
    let best = candidates[0] as string;
    let bestGap = Infinity;
    const targetLog = Math.log(target);
    for (const ratio of candidates) {
        const gap = Math.abs(targetLog - Math.log(RATIO_VALUES[ratio]));
        if (gap < bestGap) {
            bestGap = gap;
            best = ratio;
        }
    }
    return best;
}

export type VendorCH3PayloadInput = {
    prompt: string;
    secondsValue: string;
    vquality: string;
    size: string;
    /** 已解析成公网 URL 的参考图（video.ts 负责解析，这里只收结果）。 */
    imageUrls: string[];
    /** 已解析的参考视频公网 URL（≤3 段）。 */
    videoUrls?: string[];
    /** 已解析的参考音频公网 URL（≤3 段）。 */
    audioUrls?: string[];
    /** 单条参考音频的老写法，等于 audioUrls: [audioUrl]（保留兼容）。 */
    audioUrl?: string;
    /** 参考视频 / 音频时长（秒）：有就校验时长，没有就跳过（上游会拒）。 */
    videoDurationsSec?: number[];
    audioDurationsSec?: number[];
    /** 画布 videoRefMode：fl=首尾帧语义，ref=普通参考图。 */
    refMode?: string;
    /** 高级参数：seed 顶层发；martial_arts / motion_speed 放 metadata 对象（仅 martialArts=true 时）。 */
    seed?: number;
    martialArts?: boolean;
    motionSpeed?: number;
    /** 管理员在 providers.json 里配的自定义 videoSpec；有则按它的上限。 */
    specOverride?: VideoModelSpec | null;
};

/**
 * 按本站的字段契约组装请求体。组合非法（超张数、首尾帧混素材、音频无视觉素材）直接抛中文错误，
 * 不发出必然 422 的请求。
 *
 * 字段选择说明：
 *   - 画质发 `resolution`、画幅发 `aspect_ratio`：这两个是专用字段，优先级最高；
 *     **不发 `size`** —— 它的语义是"只在未指定时补充"，同时发会和显式字段抢语义。
 *   - 参考图发 `images`、参考视频发 `videos`、音频发 `audios`：都是规范数组名。
 *   - 首尾帧发 `first_frame` / `last_frame`：`first_frame_image`、`last_frame_image` 不在本站别名表里。
 *   - seed 顶层发（0 以上整数）；martial_arts / motion_speed 必须放 `metadata` 对象里
 *     （文档明写「未知客户端扩展字段忽略且不保存」，顶层发会被静默丢掉）。
 */
export function buildVendorCH3VideoPayload(input: VendorCH3PayloadInput): Record<string, unknown> {
    const prompt = (input.prompt || "").trim();
    if (!prompt) throw new Error("请填写视频提示词");
    const spec = input.specOverride || null;
    const refs = spec?.refs;
    const maxImages = refs?.maxImages ?? VENDORC_H3_LIMITS.maxImages;
    const maxVideos = refs?.maxVideos ?? VENDORC_H3_LIMITS.maxVideos;
    const maxAudios = refs?.maxAudios ?? VENDORC_H3_LIMITS.maxAudios;
    const maxTotalVisual = refs?.maxTotalVisual ?? VENDORC_H3_LIMITS.maxTotalVisual;
    const videoMaxTotalSeconds = refs?.videoMaxTotalSeconds ?? VENDORC_H3_LIMITS.videoMaxTotalSeconds;
    const audioMin = refs?.audioDuration?.min ?? VENDORC_H3_LIMITS.audioMinSeconds;
    const audioMax = refs?.audioDuration?.max ?? VENDORC_H3_LIMITS.audioMaxSeconds;
    const audioMaxTotal = refs?.audioDuration?.maxTotal ?? VENDORC_H3_LIMITS.audioMaxTotalSeconds;

    const images = input.imageUrls.filter(Boolean);
    const videos = (input.videoUrls || []).filter(Boolean);
    const audioUrls = (input.audioUrls && input.audioUrls.length ? input.audioUrls : input.audioUrl ? [input.audioUrl] : [])
        .map((url) => (url || "").trim())
        .filter(Boolean);

    if (refs?.requiresMedia && images.length + videos.length + audioUrls.length === 0) {
        throw new Error("该模型不支持纯文生视频，请至少添加 1 个参考素材");
    }
    if (images.length > maxImages) throw new Error(`参考图最多 ${maxImages} 张`);
    if (videos.length > maxVideos) throw new Error(`参考视频最多 ${maxVideos} 段`);
    if (audioUrls.length > maxAudios) throw new Error(`参考音频最多 ${maxAudios} 段`);
    if (images.length + videos.length > maxTotalVisual) throw new Error(`图片+视频视觉素材合计最多 ${maxTotalVisual} 个`);

    const framesExclusive = refs?.framesExclusive ?? true;
    const wantsFrames = input.refMode === "fl";
    if (wantsFrames) {
        if (framesExclusive && videos.length) throw new Error("首尾帧模式不能搭配参考视频，请切到参考图模式或移除视频");
        if (framesExclusive && audioUrls.length) throw new Error("首尾帧模式不能搭配参考音频，请切到参考图模式或移除音频");
        if (images.length < 1 || images.length > 2) throw new Error("首尾帧模式需要 1–2 张图（只给一张即只定首帧）");
    } else if (audioUrls.length && images.length + videos.length === 0) {
        throw new Error("传参考音频时至少要有 1 个视觉素材（参考图或参考视频）");
    }

    const audioDurations = (input.audioDurationsSec || []).filter((n) => Number.isFinite(n));
    if (audioDurations.length) {
        for (const sec of audioDurations) {
            if (sec < audioMin || sec > audioMax) throw new Error(`参考音频每段需 ${audioMin}–${audioMax} 秒`);
        }
        const total = audioDurations.reduce((sum, sec) => sum + sec, 0);
        if (total > audioMaxTotal) throw new Error(`参考音频合计不能超过 ${audioMaxTotal} 秒`);
    }
    const videoDurations = (input.videoDurationsSec || []).filter((n) => Number.isFinite(n));
    if (videoDurations.length) {
        const total = videoDurations.reduce((sum, sec) => sum + sec, 0);
        if (total > videoMaxTotalSeconds) throw new Error(`参考视频总时长不能超过 ${videoMaxTotalSeconds} 秒`);
    }

    const payload: Record<string, unknown> = {
        model: VENDORC_H3_PRODUCT,
        prompt,
        seconds: vendorCSecondsFor(input.secondsValue, spec),
        resolution: vendorCQualityFor(input.vquality, spec),
    };
    const ratio = vendorCRatioFor(input.size, spec?.ratios);
    if (ratio) payload.aspect_ratio = ratio;
    if (wantsFrames) {
        payload.first_frame = images[0];
        if (images[1]) payload.last_frame = images[1];
    } else if (images.length) {
        payload.images = images;
    }
    if (videos.length) payload.videos = videos;
    if (audioUrls.length) payload.audios = audioUrls;

    if (typeof input.seed === "number" && Number.isInteger(input.seed) && input.seed >= 0) payload.seed = input.seed;
    if (input.martialArts === true) {
        const motionSpec = spec?.advanced?.motionSpeed || { min: -8, max: 8, step: 0.5 };
        const metadata: Record<string, unknown> = { martial_arts: true };
        if (typeof input.motionSpeed === "number" && Number.isFinite(input.motionSpeed)) {
            const clamped = Math.max(motionSpec.min, Math.min(motionSpec.max, input.motionSpeed));
            metadata.motion_speed = Math.round(clamped / motionSpec.step) * motionSpec.step;
        }
        payload.metadata = metadata;
    }
    return payload;
}
