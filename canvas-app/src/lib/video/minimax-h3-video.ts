/**
 * MiniMax-H3 视频模型的「统一视频轨」参数映射（2026-10-27，按 openaiCompat 模型页 6225 定案的规格实现）。
 *
 * 为什么独立成纯模块：new-api 系网关上这个模型收的是**顶层** `seconds/resolution/size/image_urls`
 * 壳（不是 seedance 的 `duration + metadata{}`，也不是 MiniMax 官方 V2 的 `content[]` 多模态数组），
 * 值域也自有一套（秒 1–15、分辨率 480p/768p/1080p、画幅 16:9/9:16/1:1、模式边界越界一律 400）。
 * 映射表放这里是为了让 video.ts 的适配器只剩「解析参考素材 + POST」，值域规则全部可单测钉死。
 *
 * 模式按传入字段自动选择（页面口径）：
 *   t2v（无图无音频）/ 参考图生视频（image_urls）/ 首尾帧（first+last 成对、与 image_urls 互斥、≤10s）
 *   / 音频同步（audio_url + 恰好一张参考图、时长跟音频走）。
 * 页面没给的细节不做臆测：映射表只产生规格内合法值，不依赖网关 forbidden 剔字段兜底。
 */

/** 分派判据：只认 minimax-h3 家族（含 Highspeed/Lite/Max 变体）。
 *  刻意**不**匹配裸 "hailuo"——那是 Hailuo 2 系（另一套 duration/resolution 档），撞上会发错参数。 */
export function isMinimaxH3VideoModel(model: string) {
    return model.toLowerCase().includes("minimax-h3");
}

/** 规格常量（来源：openaiCompat.ai/models/6225 请求参数表）。 */
export const MINIMAX_H3_LIMITS = {
    /** 秒数档：1–15 整数；首尾帧模式 ≤10；缺省按 6（规格默认 5，画布缺省 6，同在值域内）。 */
    maxSeconds: 15,
    flMaxSeconds: 10,
    maxImages: 9,
    /** 1080p 档参考图只收 1–6 张；其余档 1–9 张。 */
    maxImagesAt1080p: 6,
    /** 1080p 只给参考图生视频；文生/首尾帧模式下按 768p 封顶。 */
    refOnlyResolution: "1080p",
    resolutions: ["480p", "768p", "1080p"] as const,
    /** 画幅枚举。音频同步模式只认 16:9/9:16（规格表该行没有 1:1）。 */
    sizes: ["16:9", "9:16", "1:1"] as const,
    audioModeSizes: ["16:9", "9:16"] as const,
} as const;

export type MinimaxH3Mode = "t2v" | "ref" | "fl" | "audio";

/** 画布 `vquality` → 规格三档。面板存**纯数字**（"360"…"2160"），也兼容命名值（low/medium/high…）。
 *  档距就近：≤540→480p；720/auto/medium 缺省→768p；≥1080 与 high 系→1080p（仅参考图模式放行，其余封 768p）。 */
export function minimaxResolutionFor(vquality: string, mode: MinimaxH3Mode): string {
    const value = (vquality || "").trim().toLowerCase();
    const numeric = /^(\d{3,4})p?$/.exec(value);
    let resolution: string;
    if (numeric) {
        const p = Number(numeric[1]);
        resolution = p <= 540 ? "480p" : p < 1080 ? "768p" : MINIMAX_H3_LIMITS.refOnlyResolution;
    } else if (["low", "480p"].includes(value)) resolution = "480p";
    else if (["high", "hd", "fhd", "2k", "qhd", "4k", "uhd", "1080p", "1440p", "2160p"].includes(value)) resolution = MINIMAX_H3_LIMITS.refOnlyResolution;
    // auto/medium/空串 → 768p（规格三档里的中档；画布体系没有 768p 档，medium 是最接近的默认）
    else resolution = "768p";
    if (resolution === MINIMAX_H3_LIMITS.refOnlyResolution && mode !== "ref") return "768p";
    return resolution;
}

/** 画布秒数串 → 规格整数秒；按模式上限封顶（首尾帧 ≤10、其余 ≤15），缺省/非正回落 6。 */
export function minimaxSecondsFor(secondsValue: string, mode: MinimaxH3Mode): number {
    const seconds = Math.floor(Number(secondsValue) || 6);
    const max = mode === "fl" ? MINIMAX_H3_LIMITS.flMaxSeconds : MINIMAX_H3_LIMITS.maxSeconds;
    return Math.max(1, Math.min(max, seconds));
}

/** 画布 `size` → 规格画幅。面板存**像素串**（"1280x720" 等预设与自填 WxH），也兼容比例串；
 *  按宽高比就近折算到 16:9/9:16/1:1（横 >1.2 → 16:9、竖 <0.83 → 9:16、其余 → 1:1），
 *  折不进去的（auto）整个不发，交给上游默认。 */
export function minimaxSizeFor(size: string): string | null {
    const value = (size || "").trim();
    if (!value || value === "auto") return null;
    if ((MINIMAX_H3_LIMITS.sizes as readonly string[]).includes(value)) return value;
    const pixel = /^(\d{2,5})x(\d{2,5})$/.exec(value);
    if (!pixel) return null;
    const ratio = Number(pixel[1]) / Number(pixel[2]);
    if (!Number.isFinite(ratio) || ratio <= 0) return null;
    if (ratio > 1.2) return "16:9";
    if (ratio < 1 / 1.2) return "9:16";
    return "1:1";
}

export type MinimaxH3PayloadInput = {
    model: string;
    prompt: string;
    secondsValue: string;
    vquality: string;
    size: string;
    /** 已解析成公网 URL / base64 data URI 的参考图（video.ts 负责解析，这里只收结果）。 */
    imageUrls: string[];
    /** 已解析的参考音频公网 URL；无音频传空。 */
    audioUrl?: string;
    /** 画布 videoRefMode：fl=首尾帧语义（两张图）、ref=普通参考图；本地 H3 专属字段，网关轨有就接上。 */
    refMode?: string;
};

/** 按规格组装顶层参数壳。组合非法（音频没配图 / 配多张 / 首尾帧不是恰好两张等）直接抛中文错误。 */
export function buildMinimaxH3VideoPayload(input: MinimaxH3PayloadInput): Record<string, unknown> {
    const images = input.imageUrls.filter(Boolean);
    const audioUrl = (input.audioUrl || "").trim();
    if (audioUrl && images.length !== 1) {
        throw new Error("音频同步模式必须且只能配一张参考图（生成时会自动对口型）");
    }
    if (images.length > MINIMAX_H3_LIMITS.maxImages) {
        throw new Error(`参考图最多 ${MINIMAX_H3_LIMITS.maxImages} 张`);
    }
    const isFl = input.refMode === "fl" && images.length === 2 && !audioUrl;
    const mode: MinimaxH3Mode = audioUrl ? "audio" : isFl ? "fl" : images.length ? "ref" : "t2v";
    const resolution = minimaxResolutionFor(input.vquality, mode);

    const payload: Record<string, unknown> = {
        model: input.model,
        prompt: input.prompt,
        // ⚠️ 必须发字符串：上游是 Go 结构体，seconds 字段类型是 string（OpenAI 视频格式口径），
        // 发数字会 400「json: cannot unmarshal number into Go struct field .seconds of type string」
        //（2026-10-27 真机踩过）。页面写的「integer」是解析后的语义，不是线上传输类型。
        seconds: String(minimaxSecondsFor(input.secondsValue, mode)),
        resolution,
    };
    // 音频同步模式画幅只认 16:9/9:16（规格该行没有 1:1）——先按面板值折算再剔
    const size = minimaxSizeFor(mode === "audio" ? (input.size === "1:1" ? "" : input.size) : input.size);
    if (size && !(mode === "audio" && size === "1:1")) payload.size = size;
    if (mode === "fl") {
        payload.first_frame_image = images[0];
        payload.last_frame_image = images[1];
    } else if (images.length) {
        // 1080p 档参考图只收 1–6 张（480/768p 才是 1–9），超了当场提示而不是发必 400 的请求
        if (resolution === MINIMAX_H3_LIMITS.refOnlyResolution && images.length > MINIMAX_H3_LIMITS.maxImagesAt1080p) {
            throw new Error(`1080p 档最多 ${MINIMAX_H3_LIMITS.maxImagesAt1080p} 张参考图，请减少图片或把分辨率调回 768p`);
        }
        // 规格收 string 或 string[]，统一发数组；单张时多数网关两种都认
        payload.image_urls = images;
    }
    if (audioUrl) payload.audio_url = audioUrl;
    return payload;
}
