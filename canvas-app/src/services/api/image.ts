import axios from "axios";

import i18n from "@/i18n";
import { isGatewayModel } from "@/services/gateway-channel";
import { invalidateModelHealth } from "@/services/api/model-health";
import { recordGenerationHistory } from "@/services/api/generation-history";
import { findCustomImageModelSpec, specImageCountFor, specImageQualityFor, specImageResolutionFor, specImageSizeFor, type ImageModelSpec } from "@/lib/image/image-model-spec";
import { buildApiUrl, decodeChannelModel, isLocalComfyChannel, resolveModelRequestConfig, resolveModelScript, supportsImage8k, withCorsProxy, type AiConfig, type ModelChannel } from "@/stores/use-config-store";

/** 当前请求是否落在「本地 ComfyUI」这条内置渠道上（它必须改走本机 server，见 requestLocalComfyImages）。 */
function isLocalComfyRequest(config: AiConfig) {
    return isLocalComfyChannel(decodeChannelModel(config.model || config.imageModel)?.channelId);
}

/**
 * 本地 ComfyUI（Qwen-Image 2.1）出图：转交本机 server 的 `/api/canvas/generate`。
 *
 * 为什么必须走服务端：本地引擎要由 server 拉起并驱动本机的 ComfyUI 实例（生命周期与超分 V3
 * 同一套：用时自动起、闲置自动关），浏览器够不到它；这条渠道本来就没有 baseUrl，
 * 直连只会打到一个空地址 —— 那比不给选更糟。
 *
 * 返回结构刻意与云端路径**同构**：服务端落盘后回 `results:[{nodeId,url,width,height,bytes,mime}]`，
 * 这里直接映射成带 serverPersisted 的 GeneratedImagePayload，于是画布侧（project.tsx 的 5 处调用）
 * 一行都不用改，也不需要为本地引擎写第二套结果处理。
 */
async function requestLocalComfyImages(
    config: AiConfig,
    prompt: string,
    options?: RequestOptions,
    references?: ReferenceImage[],
    mask?: ReferenceImage,
): Promise<GeneratedImagePayload[]> {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.imageModel);
    // 本地引擎一次采样出多张（batch），上限与 server 侧一致
    const n = Math.max(1, Math.min(4, Math.floor(Math.abs(Number(config.count)) || 1)));
    const resolution = normalizeResolution(config.resolution);
    // 本地引擎的尺寸必须显式落到像素上：服务端按「请求像素」吸附原生档（1k/2k）并据此计价，
    // 只给档位不给尺寸时它会兜底 2048×2048 —— 选 1K/4K 也会出 2K 并按 2K 扣费（与预估不符）。
    // 所以 size=auto 时按档位展开成具体尺寸（无档位才留空，由服务端默认）。
    const requestSize = resolveRequestSize(resolution, config.size) || (resolution ? resolveRatioSize(resolution, "1:1") : undefined);
    const background = normalizeBackground(config.background);
    // 本地引擎的全局避让条款（负面提示词）。只在这条分支发：云端渠道没有负面字段，
    // 并进正向会改变现有出图观感，而共享请求体里塞一个只有本地引擎认的键更糟。
    const avoidPrompt = String(config.comfyAvoidPrompt || "").trim();
    const refs = references && references.length ? await Promise.all(references.map((image) => imageToDataUrl(image))) : [];
    // 局部修改走 Toonflow 式引导图方案（本地引擎没有 mask 载体）：
    // 参考图 = [原图, 红色标注引导图]，提示词带固定指令前缀，body.mask 供服务端做
    // 「区域外像素=原图」的就地合成（server/maskComposite.js）。三件缺一不可。
    let effectiveRefs = refs;
    let effectivePrompt = prompt;
    let maskDataUrl: string | undefined;
    if (mask && refs.length) {
        maskDataUrl = await imageToDataUrl(mask);
        const guide = await buildInpaintGuideDataUrl(refs[0], maskDataUrl);
        effectiveRefs = [refs[0], guide, ...refs.slice(1)];
        effectivePrompt = buildInpaintPrompt(prompt);
    }
    const requestBody = {
        platform: "comfy",
        mode: refs.length ? "i2i" : "t2i",
        prompt: withSystemPrompt(requestConfig, effectivePrompt),
        params: { n, ...(requestSize ? { size: requestSize } : {}), ...(resolution ? { resolution } : {}), ...(background ? { background } : {}), ...(avoidPrompt ? { avoidPrompt } : {}) },
        // 参考图直接以 data URL 直传（本地链路不需要先上传到某个中转站）
        ...(effectiveRefs.length ? { references: effectiveRefs } : {}),
        ...(maskDataUrl ? { mask: maskDataUrl } : {}),
        ...(options?.persistCanvasId ? { canvasId: options.persistCanvasId } : {}),
    };
    // 本地引擎也走「提交 → 轮询」：刷新 / 关页不再丢任务，重开画布自动接回。
    // 服务端把结果映射成与云端 persist 同形的 `data:[{serverPersisted…}]`，所以这里能直接
    // 复用 requestViaImageTask 的收口，不必为本地引擎写第二套落图逻辑。
    // 拿不到 taskId（旧服务端 / 连不上）就退回下面那条同步长连接，行为与改造前一致。
    if (options?.persistCanvasId) {
        options = {
            ...options,
            historyMeta: options.historyMeta ?? {
                prompt,
                model: requestConfig.model || config.imageModel || config.model || "",
            },
        };
        const viaTask = await requestViaImageTask("/api/canvas/generate", requestBody, options);
        if (viaTask) return viaTask;
    }
    try {
        const response = await axios.post<{
            ok?: boolean;
            error?: string;
            results?: Array<{ nodeId: string; url: string; width?: number; height?: number; bytes?: number; mime?: string }>;
        }>("/api/canvas/generate", requestBody, { signal: options?.signal });
        const results = response.data?.results || [];
        if (!results.length) throw new Error(response.data?.error || apiText("requestFailed"));
        // 服务端已把图落到画布资产，这里不再回传字节（与云端 persist 路径同形）。
        if (options?.persistCanvasId) {
            const canvasId = options.persistCanvasId;
            for (const item of results) {
                if (!item.url) continue;
                recordGenerationHistory({
                    source: "canvas",
                    kind: "image",
                    prompt,
                    model: config.imageModel || config.model || "",
                    url: item.url,
                    storageKey: item.nodeId || undefined,
                    mimeType: item.mime || "image/png",
                    width: Number(item.width) || 0,
                    height: Number(item.height) || 0,
                    projectId: canvasId,
                    dedupeKey: `canvas:${canvasId}:${item.nodeId || item.url}`,
                });
            }
        }
        return results.map((item) => ({
            id: nanoid(),
            dataUrl: "",
            serverPersisted: {
                serverNodeId: item.nodeId,
                serverUrl: item.url,
                width: Number(item.width) || 0,
                height: Number(item.height) || 0,
                bytes: Number(item.bytes) || 0,
                mimeType: item.mime || "image/png",
            },
        }));
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
}
import { useUserStore } from "@/stores/use-user-store";
import { normalizePluginImages, runModelPlugin } from "./model-plugin";
import { ImageDownloadError, mediaFailureOf, wrapRequestError, type MediaFailure } from "./image-error";
import { canSendStorageKeyRefs, isDispatchableUpstreamBaseUrl, isInternalApiBaseUrl, shouldRouteCanvasThroughServer, shouldRouteMaskEditThroughServer } from "./image-routing";
import {
    IMAGE_TASK_MAX_CONSECUTIVE_POLL_ERRORS,
    IMAGE_TASK_MAX_WAIT_MS,
    IMAGE_TASK_POLL_INTERVAL_MS,
    IMAGE_TASK_POLL_REQUEST_TIMEOUT_MS,
    IMAGE_TASK_SUBMIT_TIMEOUT_MS,
    isTaskEndpointMissing,
    readTaskFailureMessage,
    readTaskPollAction,
    shouldToleratePollFailure,
    shouldUseImageTask,
} from "./image-task-state";
import { nanoid } from "nanoid";
import { dataUrlToFile, getDataUrlByteSize, normalizeImageDataUrlForUpload } from "@/lib/image-utils";
import { buildInpaintGuideDataUrl, buildInpaintPrompt } from "@/lib/canvas/canvas-image-inpaint";
import { buildImageReferencePromptText } from "@/lib/image-reference-prompt";
import { blobToDataUrl, imageToDataUrl } from "@/services/image-storage";
import type { ReferenceImage } from "@/types/image";

const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

export type AiTextMessage = {
    role: "system" | "user" | "assistant";
    content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
};

type ResponseToolCall = {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
    thoughtSignature?: string;
};

type ResponseInputMessage =
    | AiTextMessage
    | { type: "function_call"; call_id: string; name: string; arguments: string; thoughtSignature?: string }
    | { role: "tool"; tool_call_id: string; content: string };

type ResponseFunctionTool = {
    type: "function";
    function: {
        name: string;
        description?: string;
        parameters: Record<string, unknown>;
        strict?: boolean;
    };
};

type ToolResponseResult = {
    content: string;
    toolCalls: ResponseToolCall[];
};

type ToolChoice = "auto" | "required" | { type: "function"; name: string };
type ResponseMessageContent = AiTextMessage["content"] | string;
type ResponseInputContent = { type: "input_text"; text: string } | { type: "input_image"; image_url: string };
type ResponseInputItem =
    | { role: "system" | "user" | "assistant"; content: string | ResponseInputContent[] }
    | { type: "function_call"; call_id: string; name: string; arguments: string }
    | { type: "function_call_output"; call_id: string; output: string };
type ResponseApiToolDefinition = {
    type: "function";
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
};
type ResponseApiOutputItem =
    | { type?: "message"; content?: Array<{ type?: string; text?: string }> }
    | { type?: "function_call"; id?: string; call_id?: string; name?: string; arguments?: string };
type ResponseApiPayload = {
    id?: string;
    output?: ResponseApiOutputItem[];
    output_text?: string;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type ResponseStreamState = { buffer: string; text: string; payload?: ResponseApiPayload; error?: string };

type ImageApiResponse = {
    data?: Array<Record<string, unknown>>;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type ChatImagePayload = {
    choices?: Array<{ message?: { content?: string; images?: Array<{ image_url?: { url?: string }; url?: string } | string> } }>;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type ChatStreamState = { buffer: string; raw: string; text: string; error?: string };
type GeminiPart = {
    text?: string;
    inlineData?: { mimeType?: string; data?: string };
    inline_data?: { mime_type?: string; mimeType?: string; data?: string };
    fileData?: { mimeType?: string; fileUri?: string };
    functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
    functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
    thoughtSignature?: string;
    thought_signature?: string;
};
type GeminiContent = { role?: "user" | "model"; parts: GeminiPart[] };
type GeminiPayload = {
    candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
    models?: Array<{ name?: string }>;
    error?: { message?: string };
    promptFeedback?: { blockReason?: string };
};
type GeminiStreamState = { buffer: string; text: string; toolCalls: ResponseToolCall[]; error?: string };
type RequestOptions = {
    signal?: AbortSignal;
    /** 画布页专用：让本机服务端把生成图直接落库，前端跳过回传。 */
    persistCanvasId?: string;
    /**
     * 任务化专用：提交一成功就回调，把 `taskId` 交给调用方（project.tsx 写进本机映射）。
     * 这是刷新后能续跑的唯一凭据，也是「停止」能掐上游的前提 —— 丢了它就等于回到改造前的行为。
     */
    onGenerationTask?: (taskId: string) => void;
    /** 内部透传：记录到全站生成历史流水时的元数据（提示词 / 模型 / 标题）。 */
    historyMeta?: { prompt?: string; model?: string; title?: string };
};

const QUALITY_BASE: Record<string, number> = {
    low: 1024,
    medium: 2048,
    high: 2880,
    standard: 1024,
    hd: 2048,
};
const QUALITY_ALIASES: Record<string, string> = {
    "1k": "low",
    "2k": "medium",
    "4k": "high",
    "8k": "high",
};
/** 分辨率档位对应的长边像素；4k 用 UHD 的 3840，和拆分前那批固定尺寸按钮保持一致 */
const RESOLUTION_LONG_EDGE: Record<string, number> = {
    "1k": 1024,
    "2k": 2048,
    "4k": 3840,
    // 8k 按中转站文档：1:1 是 8192×8192，其它比例以长边 8192 按比例算（9:16 → 4608×8192）
    "8k": 8192,
};
const DEFAULT_IMAGE_SHORT_SIDE = 1024;
const IMAGE_SIZE_STEP = 16;
const IMAGE_MIN_PIXELS = 655360;
const IMAGE_MAX_PIXELS = 8294400;
const IMAGE_MAX_EDGE = 3840;
/** 8K 档单独的上限（仅 8K 生效）：1:1 8K = 8192×8192 = 67,108,864 像素，普通档上限不复用 */
const IMAGE_8K_MAX_PIXELS = 8192 * 8192;
const IMAGE_8K_MAX_EDGE = 8192;
function imageSizeLimits(resolution: string | undefined) {
    const is8k = normalizeResolution(resolution) === "8K";
    return is8k ? { maxPixels: IMAGE_8K_MAX_PIXELS, maxEdge: IMAGE_8K_MAX_EDGE } : { maxPixels: IMAGE_MAX_PIXELS, maxEdge: IMAGE_MAX_EDGE };
}
const IMAGE_MAX_RATIO = 3;
const IMAGE_OUTPUT_FORMAT = "png";

/**
 * gpt-image 系列的输出格式由服务端固定，带上 response_format / output_format 会被判 invalid_request；
 * agnes 的图像队列也不接受 output_format。这类模型会返回图片 URL，交由 ensureImageDataUrl 经服务端代理转存。
 */
export function supportsImageFormatParams(model: string) {
    const value = model.toLowerCase();
    return !value.includes("gpt-image") && !value.includes("agnes");
}

/** 走内置网关时后端会扣算力点并写 usage_events，出图后立即刷新余额并失效可用度缓存。 */
function refreshGatewayUser(config: AiConfig, model: string) {
    if (isGatewayModel(config, model)) {
        void useUserStore.getState().hydrateUser();
        invalidateModelHealth();
    }
}

const GEMINI_SUPPORTED_RATIOS = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];
const GEMINI_IMAGE_SIZE_BY_QUALITY: Record<string, string> = { low: "1K", medium: "2K", high: "4K", standard: "1K", hd: "2K" };

function normalizeQuality(quality: string) {
    const value = quality.trim().toLowerCase();
    const normalized = QUALITY_ALIASES[value] || value;
    return QUALITY_BASE[normalized] ? normalized : undefined;
}

/** auto / 空值返回 undefined，表示不指定分辨率档位，由模型自己决定尺寸。 */
const RESOLUTION_CASE: Record<string, string> = { "1k": "1K", "2k": "2K", "4k": "4K", "8k": "8K" };

export function normalizeResolution(resolution: string | undefined) {
    const value = (resolution || "").trim().toLowerCase();
    if (!RESOLUTION_CASE[value]) return undefined;
    // ⚠️ 必须输出**大写** "1K"/"2K"/"4K"/"8K"：toapis 这类渠道的档位是大小写敏感的，
    // 实测传小写 "4k" 会被当成无效值、静默回退成 1K 出图（选 4K 只拿到 1536x864），
    // 传 "4K" 才按 4K（3840x2160）。内部查表一律用小写，见 resolveRatioSize。
    return RESOLUTION_CASE[value] || value.toUpperCase();
}

function resolveEffectiveResolution(
    config: Pick<AiConfig, "channels" | "baseUrl" | "apiFormat" | "model" | "imageModel" | "resolution">,
    modelValue: string,
    customSpec?: ImageModelSpec | null,
) {
    const spec = customSpec === undefined ? findCustomImageModelSpec(config.channels, modelValue) : customSpec;
    if (spec) {
        const clamped = specImageResolutionFor(config.resolution, spec);
        if (!clamped || clamped === "auto") return undefined;
        return normalizeResolution(clamped);
    }
    const normalized = normalizeResolution(config.resolution);
    if (normalized === "8K" && !supportsImage8k(config, modelValue)) return "4K";
    return normalized;
}

function resolveEffectiveQuality(rawQuality: string, customSpec?: ImageModelSpec | null) {
    if (customSpec) {
        const clamped = specImageQualityFor(rawQuality, customSpec);
        if (!clamped || clamped === "auto") return undefined;
        return normalizeQuality(clamped);
    }
    return normalizeQuality(rawQuality);
}

function resolveEffectiveBackground(rawBackground: string | undefined, customSpec?: ImageModelSpec | null) {
    if (customSpec && !customSpec.transparentBackground) return undefined;
    return normalizeBackground(rawBackground);
}

function resolveEffectiveSize(rawSize: string, customSpec?: ImageModelSpec | null) {
    return customSpec ? specImageSizeFor(rawSize, customSpec) : rawSize;
}

/** Only "transparent" is forwarded; any other value (incl. empty) means keep the default opaque background. */
function normalizeBackground(background: string | undefined) {
    return background?.trim().toLowerCase() === "transparent" ? "transparent" : undefined;
}

/**
 * 比例 + 分辨率档位 → 具体像素尺寸，如 "3840x2160"。
 * 档位定义为长边像素（4k 取 UHD 的 3840 而非 4096），auto 则按固定短边 1024 展开。
 * 设置面板的预览尺寸也走这里，避免界面显示和实际请求算出两个值。
 */
export function resolveRatioSize(resolution: string | undefined, ratio: string): string {
    const parsedRatio = parseImageRatio(ratio);
    const isLandscape = parsedRatio.width >= parsedRatio.height;
    const longRatio = isLandscape ? parsedRatio.width / parsedRatio.height : parsedRatio.height / parsedRatio.width;
    // 查表用小写：normalizeResolution 现在返回大写，这里要转回来
    const targetLongSide = RESOLUTION_LONG_EDGE[(normalizeResolution(resolution) || "").toLowerCase()];
    const limits = imageSizeLimits(resolution);

    let longSide: number;
    if (targetLongSide) {
        // 长边先按档位取，再夹到像素上下限之间——例如 1:1 的 4k 会被压到 2880，否则超出像素上限
        const minLongSide = ceilToStep(Math.sqrt(IMAGE_MIN_PIXELS * longRatio));
        const maxLongSide = floorToStep(Math.min(Math.sqrt(limits.maxPixels * longRatio), limits.maxEdge));
        longSide = Math.min(Math.max(floorToStep(targetLongSide), minLongSide), maxLongSide);
    } else {
        longSide = roundToStep(DEFAULT_IMAGE_SHORT_SIDE * longRatio);
    }
    const shortSide = targetLongSide ? floorToStep(longSide / longRatio) : DEFAULT_IMAGE_SHORT_SIDE;

    const width = isLandscape ? longSide : shortSide;
    const height = isLandscape ? shortSide : longSide;
    validateImageSize(width, height, limits);
    return `${width}x${height}`;
}

function ceilToStep(value: number) {
    return Math.ceil(value / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
}

function floorToStep(value: number) {
    return Math.floor(value / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
}

function roundToStep(value: number) {
    return Math.round(value / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
}

function parseRatioValue(value: string) {
    const parts = value.split(":");
    if (parts.length !== 2) throw new Error(apiText("invalidImageSizeFormat"));
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error(apiText("positiveImageRatio"));
    return { width: w, height: h };
}

function parseImageRatio(value: string) {
    const ratio = parseRatioValue(value);
    if (Math.max(ratio.width, ratio.height) / Math.min(ratio.width, ratio.height) > IMAGE_MAX_RATIO) throw new Error(apiText("imageRatioLimit"));
    return ratio;
}

function parseImageDimensions(value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

function validateImageSize(width: number, height: number, limits: { maxPixels: number; maxEdge: number } = { maxPixels: IMAGE_MAX_PIXELS, maxEdge: IMAGE_MAX_EDGE }) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error(apiText("positiveImageDimensions"));
    if (width % IMAGE_SIZE_STEP !== 0 || height % IMAGE_SIZE_STEP !== 0) throw new Error(apiText("imageDimensionStep"));
    if (Math.max(width, height) > limits.maxEdge) throw new Error(apiText("imageEdgeLimit"));
    if (Math.max(width, height) / Math.min(width, height) > IMAGE_MAX_RATIO) throw new Error(apiText("imageRatioLimit"));
    const pixels = width * height;
    if (pixels < IMAGE_MIN_PIXELS || pixels > limits.maxPixels) throw new Error(apiText("imagePixelLimit"));
}

/**
 * 把用户/节点里存的像素尺寸夹到允许范围内（保比例、按 16 对齐），而不是直接报错。
 * 理由：比例型渠道（如 toapis）的像素尺寸只用来反推画面比例，真正的输出尺寸由
 * resolution 档位决定 —— 用户填 4096x4096 时直接抛「最长边不能超过 3840」会把请求
 * 拦死，而夹到 2880x2880 后反推的比例仍是 1:1，上游照样按 4K 出 4096。只缩不放，
 * 避免把小尺寸意外放大。
 */
export function clampImageSize(width: number, height: number, resolution?: string) {
    let w = Math.max(IMAGE_SIZE_STEP, roundToStep(width));
    let h = Math.max(IMAGE_SIZE_STEP, roundToStep(height));
    const ratio = w / h;
    if (ratio > IMAGE_MAX_RATIO || ratio < 1 / IMAGE_MAX_RATIO) throw new Error(apiText("imageRatioLimit"));
    const limits = imageSizeLimits(resolution);
    const scale = Math.min(1, limits.maxEdge / Math.max(w, h), Math.sqrt(limits.maxPixels / (w * h)));
    if (scale < 1) {
        w = Math.max(IMAGE_SIZE_STEP, floorToStep(w * scale));
        h = Math.max(IMAGE_SIZE_STEP, floorToStep(h * scale));
    }
    return { width: w, height: h };
}

function resolveRequestSize(resolution: string | undefined, size: string) {
    const value = size.trim();
    if (!value || value.toLowerCase() === "auto") return undefined;
    const dimensions = parseImageDimensions(value);
    if (dimensions) {
        if (!Number.isInteger(dimensions.width) || !Number.isInteger(dimensions.height) || dimensions.width <= 0 || dimensions.height <= 0) {
            throw new Error(apiText("positiveImageDimensions"));
        }
        const safe = clampImageSize(dimensions.width, dimensions.height, resolution);
        // 下限仍按原样拦（上游对过小的图会直接报错，这里给更清楚的提示；只缩不放，不会把用户的小图放大）
        if (safe.width * safe.height < IMAGE_MIN_PIXELS) throw new Error(apiText("imagePixelLimit"));
        return `${safe.width}x${safe.height}`;
    }
    if (value.includes(":")) return resolveRatioSize(resolution, value);
    throw new Error(apiText("invalidImageSizeFormat"));
}

function resolveGeminiImageConfig(config: AiConfig, customSpec?: ImageModelSpec | null) {
    const spec = customSpec === undefined ? findCustomImageModelSpec(config.channels, config.model || config.imageModel) : customSpec;
    const value = resolveEffectiveSize(config.size.trim(), spec);
    const dimensions = parseImageDimensions(value);
    const ratio = dimensions ? `${dimensions.width}:${dimensions.height}` : value;
    const aspectRatio = value && value.toLowerCase() !== "auto" ? closestGeminiAspectRatio(ratio) : undefined;
    const allowGeminiSize = spec ? Boolean(spec.resolutions?.length) : supportsGeminiImageSize(config.model);
    const effectiveRes = spec ? resolveEffectiveResolution(config, config.model || config.imageModel, spec) : config.resolution;
    const effectiveQuality = spec ? resolveEffectiveQuality(config.quality, spec) || "" : config.quality;
    const allow8k = spec ? Boolean(spec.resolutions?.some((r) => r.toLowerCase() === "8k")) : config.model.toLowerCase().includes("nano-banana-3");
    const imageSize = allowGeminiSize ? resolveGeminiImageSize(config.model, effectiveRes, effectiveQuality, dimensions, allow8k) : undefined;
    const allowsTransparent = spec ? Boolean(spec.transparentBackground) : config.model.toLowerCase().includes("nano-banana-3");
    const background = normalizeBackground(config.background) === "transparent" && allowsTransparent ? "transparent" : undefined;
    const imageConfig = {
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(imageSize ? { imageSize } : {}),
        ...(background ? { background } : {}),
    };
    return Object.keys(imageConfig).length ? { imageConfig } : {};
}

function closestGeminiAspectRatio(value: string) {
    const ratio = parseImageRatio(value);
    const target = ratio.width / ratio.height;
    return GEMINI_SUPPORTED_RATIOS.reduce((best, item) => {
        const current = parseRatioValue(item);
        const bestRatio = parseRatioValue(best);
        return Math.abs(current.width / current.height - target) < Math.abs(bestRatio.width / bestRatio.height - target) ? item : best;
    });
}

function resolveGeminiImageSize(
    model: string,
    resolution: string | undefined,
    quality: string,
    dimensions: { width: number; height: number } | null,
    allow8kOverride?: boolean,
) {
    const allow8k = allow8kOverride ?? model.toLowerCase().includes("nano-banana-3");
    const res = (resolution || "").trim().toLowerCase();
    if (res === "512") return "512";
    if (res === "1k") return "1K";
    if (res === "2k") return "2K";
    if (res === "4k") return "4K";
    if (res === "8k") return allow8k ? "8K" : "4K";
    const normalizedQuality = normalizeQuality(quality);
    if (normalizedQuality) return GEMINI_IMAGE_SIZE_BY_QUALITY[normalizedQuality];
    if (!dimensions) return undefined;
    const edge = Math.max(dimensions.width, dimensions.height);
    if (edge <= 768) return "512";
    if (edge <= 1536) return "1K";
    if (edge <= 3072) return "2K";
    if (edge > 4096 && allow8k) return "8K";
    return "4K";
}

function supportsGeminiImageSize(model: string) {
    const value = model.toLowerCase();
    return value.includes("nano-banana") || value.includes("gemini-3") || value.includes("3.1") || value.includes("3-pro");
}

/**
 * 单张生成结果。`serverPersisted` 非空表示**服务端已代为落库**：字节没下发到浏览器，
 * 调用方必须走 `storeServerImage()` 登记（不要走 `uploadImage` —— 那条路会去 fetch 一个
 * 并不存在的 URL）。元数据（宽高/字节数/mime）也由服务端给出，前端没有 blob 可读。
 *
 * 其余情况（直连上游且未开 persist、老服务端、persist 落盘失败）`dataUrl` 有值，走原有流程。
 */
export type ServerPersistedImage = { serverNodeId: string; serverUrl: string; width: number; height: number; bytes: number; mimeType: string };
export type GeneratedImagePayload = { id: string; dataUrl: string; serverPersisted?: ServerPersistedImage };

/**
 * 把服务端回的一条图片结果映射成「字节」或「已代存的引用」。
 * 超分（`upscale.ts`）的响应与这里的线形状一致，所以导出复用，避免两套解析各说各话。
 */
export function resolveImageDataUrl(item: Record<string, unknown>): { dataUrl: string; serverPersisted?: ServerPersistedImage } | null {
    // 服务端已落库：只回 nodeId + 元数据，没有字节可读。dataUrl 留空串。
    if (item.serverPersisted === true && typeof item.url === "string" && item.url && typeof item.nodeId === "string") {
        return {
            dataUrl: "",
            serverPersisted: {
                serverNodeId: item.nodeId,
                serverUrl: item.url,
                width: Number(item.width) || 0,
                height: Number(item.height) || 0,
                bytes: Number(item.bytes) || 0,
                mimeType: typeof item.mime === "string" && item.mime ? item.mime : "image/png",
            },
        };
    }
    if (typeof item.b64_json === "string" && item.b64_json) {
        return { dataUrl: `data:image/png;base64,${item.b64_json}` };
    }
    if (typeof item.url === "string" && item.url) {
        return { dataUrl: item.url };
    }
    return null;
}

function parseImagePayload(payload: ImageApiResponse) {
    if (typeof payload.code === "number" && payload.code !== 0) {
        throw new Error(payload.msg || apiText("requestFailed"));
    }
    /**
     * 长请求走心跳时（服务端已 `flushHeaders()` 发出 200），错误只能写在 body 里而不是状态码里。
     * 判据**只看 `error` 字段**，不要用整个 `readApiErrorMessage` —— 那个还会读 `message` / `msg`，
     * 而部分上游的成功响应里也带 `message`（如 "success"），会误伤正常结果。
     */
    if (payload.error) {
        const message = readApiErrorMessage(payload.error);
        if (message) throw new Error(message);
    }
    // Support data, images, and results response fields used by different APIs.
    const imageList = payload.data
        || (payload as Record<string, unknown>).images as Array<Record<string, unknown>> | undefined
        || (payload as Record<string, unknown>).results as Array<Record<string, unknown>> | undefined
        || [];
    const images = imageList
        .map(resolveImageDataUrl)
        .filter((value): value is NonNullable<ReturnType<typeof resolveImageDataUrl>> => Boolean(value))
        .map((item) => ({ id: nanoid(), dataUrl: item.dataUrl, ...(item.serverPersisted ? { serverPersisted: item.serverPersisted } : {}) }));

    if (images.length === 0) {
        // Check whether the response contains data in an unrecognized format.
        const rawKeys = Object.keys(payload).filter((k) => k !== "code" && k !== "msg" && k !== "error");
        throw new Error(rawKeys.length > 0
            ? apiText("unknownImageResponse", { fields: rawKeys.join(", ") })
            : apiText("noImageReturned"));
    }

    return images;
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        // The value may be serialized JSON, such as error.message, or a plain-text error.
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            // Treat an empty parsed object such as "{}" as having no useful message.
            if (inner === value && typeof parsed === "object" && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
            // Detect HTML error pages.
            if (/<[a-z][\s\S]*>/i.test(value)) return apiText("htmlError", { preview: `${value.slice(0, 80)}...` });
            return value;
        }
    }
    if (typeof value !== "object") return "";
    const payload = value as { msg?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    // error may be a string or an object containing a message.
    const errorMsg =
        typeof payload.error === "string"
            ? payload.error
            : (payload.error as { message?: unknown })?.message;
    return (
        readApiErrorMessage(payload.msg) ||
        readApiErrorMessage(payload.message) ||
        readApiErrorMessage(errorMsg) ||
        readApiErrorMessage(payload.detail) ||
        ""
    );
}

/** 响应体是否被服务端标记为「上游渠道内部报错」（见 server/aiGateway.js 的 upstreamHttpError）。 */
function isUpstreamErrorPayload(responseData: unknown): boolean {
    if (!responseData || typeof responseData !== "object") return false;
    const error = (responseData as { error?: unknown }).error;
    if (!error || typeof error !== "object") return false;
    return (error as { upstreamError?: unknown }).upstreamError === true;
}

/** 请求是否直接打在渠道上（绝对 http(s) 地址），与本机服务端（/api 相对路径）区分。 */
function isDirectUpstreamRequest(error: unknown): boolean {
    const url = String((error as { config?: { url?: string } } | undefined)?.config?.url || "");
    return /^https?:\/\//i.test(url);
}

/**
 * 这条失败是不是「用户自己取消的」，不该弹红字。
 *
 * 为什么单独一个判定：取消在画布上是常态（切节点、关灯箱、滚动让图片出视口，
 * 浏览器都会取消在途请求，DevTools 显示 net::ERR_ABORTED）。调用方用它决定「静默」，
 * 避免把取消误报成「网络连接中断，请稍后重试」（2026-12-06 审查员实测到这条误报）。
 */
export function isCanceledFailure(error: unknown): boolean {
    if (axios.isCancel(error)) return true;
    if (error instanceof DOMException && error.name === "AbortError") return true;
    const record = error as { code?: unknown; name?: unknown } | null | undefined;
    const code = String(record?.code || "");
    if (code === "ERR_CANCELED" || code === "ERR_ABORTED") return true;
    return record?.name === "CanceledError" || record?.name === "AbortError";
}

export function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError(error)) {
        // 主动取消不是故障：浏览器/组件在切页、关灯箱、换节点时会取消在途请求
        // （DevTools 里就是 net::ERR_ABORTED）。把它报成「网络连接中断」是误报，
        // 用户会以为服务坏了（2026-12-06 审查员在画布上实测到这条红字）。
        if (error.code === "ERR_CANCELED" || error.name === "CanceledError") return apiText("requestCanceled");
        if (!error.response && error.code === "ERR_NETWORK") {
            // 同源相对路径请求（`/api/...`）不可能被跨域策略拦 —— 那种 ERR_NETWORK 的真实含义是
            // 「连接被掐断 / 等不到响应」。画布图生图的参考图走 storageKey 由服务端读盘、浏览器零上传，
            // 所以这里与「图有多大」无关：常见成因是隧道抖动、出站被上游掐断，或轮询连续失败被判死。
            // 直连 http(s) 上游的请求维持「跨域」文案 —— 那种场景下它确实是对的。
            const url = String((error.config as { url?: string } | undefined)?.url || "");
            if (/^\/api(\/|$)/i.test(url)) return apiText("connectionInterrupted");
            return apiText("corsRequired");
        }
        const responseData = error.response?.data;
        // Prefer the API error from the response body.
        const apiMsg = readApiErrorMessage(responseData);
        if (apiMsg) {
            // 上游渠道内部报错（渠道回的 5xx / 内部计费额度话术）对用户没有意义，统一中性化；
            // 原文进 console 供排查。我方业务错误不带标记、原样透出。
            if (isUpstreamErrorPayload(responseData) || (isDirectUpstreamRequest(error) && (error.response?.status ?? 0) >= 500)) {
                console.warn(`[upstream] 上游渠道原始报错（已中性化）：${apiMsg}`);
                return apiText("upstreamUnavailable");
            }
            return apiMsg;
        }
        // Infer the error from the HTTP status when the response body has no usable message.
        const statusMsg = readStatusError(error.response?.status, fallback, !isDirectUpstreamRequest(error));
        if (statusMsg) return statusMsg;
        // Fall back to Axios's own error message.
        return error.message || fallback;
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

/**
 * 任务化失败响应 → 给用户看的一句话。上游渠道内部报错（带 `upstreamError` 标记）换成中性文案、
 * 原文进 console 供排查；我方业务错误原样透出。
 */
function taskFailureMessage(body: unknown, fallback: string) {
    const record = (body || {}) as { error?: { message?: string; upstreamError?: boolean }; upstreamError?: boolean };
    const isUpstream = record.upstreamError === true || record.error?.upstreamError === true;
    const raw = typeof record.error === "string" ? record.error : record.error?.message;
    if (isUpstream && raw) console.warn(`[upstream] 上游渠道原始报错（已中性化）：${raw}`);
    return readTaskFailureMessage(body as { status?: string; error?: string | { message?: string; upstreamError?: boolean }; upstreamError?: boolean } | null, fallback, apiText("upstreamUnavailable"));
}

/**
 * 状态码 → 给用户看的一句话。
 *
 * `sameOriginApi` 表示这次请求打的是**我们自己的服务端**（相对路径 `/api/...`）而不是直连上游：
 * 那种 5xx 是「服务端 / Cloudflare 边缘那一跳」出了问题，与用户的 Base URL、API Key 无关，
 * 所以一律给中性文案；教用户「检查 Base URL 和 API Key」只在直连上游时才有意义。
 */
function readStatusError(status: number | undefined, fallback: string, sameOriginApi = false) {
    if (status === 401 || status === 403) return apiText("authenticationFailed");
    if (status === 429) return apiText("rateLimited");
    if (status === 404) return apiText("notFound");
    if (status === 502) return apiText("badGateway");
    if (status === 503) return apiText("serviceBusy");
    if (sameOriginApi && typeof status === "number" && status >= 500) return apiText("serviceUnavailable");
    return status ? apiText("httpFailed", { status }) : fallback;
}

function withSystemPrompt(config: AiConfig, prompt: string) {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
}

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

function geminiBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiModelName(model: string) {
    return model.trim().replace(/^models\//, "");
}

function geminiApiUrl(config: Pick<AiConfig, "baseUrl" | "model">, action?: "generateContent" | "streamGenerateContent") {
    const baseUrl = geminiBaseUrl(config);
    if (!action) return withCorsProxy(`${baseUrl}/models`);
    return withCorsProxy(`${baseUrl}/models/${encodeURIComponent(geminiModelName(config.model))}:${action}`);
}

function geminiHeaders(config: Pick<AiConfig, "apiKey">) {
    return {
        "x-goog-api-key": config.apiKey,
        "Content-Type": "application/json",
    };
}

function withSystemMessage<T extends ResponseInputMessage>(config: AiConfig, messages: T[]): ResponseInputMessage[] {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? [{ role: "system" as const, content: systemPrompt }, ...messages] : messages;
}

function toResponseInput(messages: ResponseInputMessage[]): ResponseInputItem[] {
    return messages.flatMap((message): ResponseInputItem[] => {
        if ("type" in message) return [message];
        if (message.role === "tool") return [{ type: "function_call_output", call_id: message.tool_call_id, output: message.content }];
        return [{ role: message.role, content: toResponseContent(message.content || "") }];
    });
}

function toResponseContent(content: ResponseMessageContent): string | ResponseInputContent[] {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? { type: "input_text" as const, text: item.text } : { type: "input_image" as const, image_url: item.image_url.url }));
}

function toResponseTool(tool: ResponseFunctionTool): ResponseApiToolDefinition {
    return {
        type: "function",
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
        strict: tool.function.strict,
    };
}

function parseToolResponse(payload: ResponseApiPayload): ToolResponseResult {
    const output = payload.output || [];
    const content =
        payload.output_text ||
        output
            .flatMap((item) => (item.type === "message" ? item.content || [] : []))
            .map((item) => item.text || "")
            .join("");
    const toolCalls = output
        .filter((item): item is Extract<ResponseApiOutputItem, { type?: "function_call" }> => item.type === "function_call")
        .map((item) => ({
            id: item.call_id || item.id || "",
            type: "function" as const,
            function: { name: item.name || "", arguments: item.arguments || "{}" },
        }))
        .filter((item) => item.id && item.function.name);
    return { content, toolCalls };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function responseErrorMessage(value: unknown) {
    if (!isRecord(value)) return "";
    const error = isRecord(value.error) ? value.error : undefined;
    const response = isRecord(value.response) ? value.response : undefined;
    const responseError = response && isRecord(response.error) ? response.error : undefined;
    return stringValue(value.msg) || stringValue(error?.message) || stringValue(responseError?.message);
}

function stringValue(value: unknown) {
    return typeof value === "string" ? value : "";
}

function validateResponsePayload(payload: ResponseApiPayload) {
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || apiText("requestFailed"));
    if (payload.error?.message) throw new Error(payload.error.message);
}

function validateGeminiPayload(payload: GeminiPayload) {
    if (payload.error?.message) throw new Error(payload.error.message);
    if (payload.promptFeedback?.blockReason) throw new Error(apiText("geminiRejected", { reason: payload.promptFeedback.blockReason }));
}

async function readFetchError(response: Response, fallback: string) {
    const text = await response.text();
    if (!text) return readStatusError(response.status, fallback);
    try {
        return responseErrorMessage(JSON.parse(text)) || readStatusError(response.status, fallback);
    } catch {
        return text.slice(0, 300) || readStatusError(response.status, fallback);
    }
}

function consumeResponseStreamBlock(block: string, state: ResponseStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data) as Record<string, unknown>;
    const type = stringValue(event.type);
    const errorMessage = responseErrorMessage(event);
    if (errorMessage) state.error = errorMessage;
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
        state.text += event.delta;
        onDelta?.(state.text);
    }
    if (type === "response.output_text.done" && !state.text && typeof event.text === "string") {
        state.text = event.text;
        onDelta?.(state.text);
    }
    if (type === "response.completed" && isRecord(event.response)) {
        state.payload = event.response as ResponseApiPayload;
    } else if (Array.isArray(event.output)) {
        state.payload = event as ResponseApiPayload;
    }
}

function consumeResponseStreamText(state: ResponseStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeResponseStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeResponseStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

async function requestStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(aiApiUrl(config, "/responses"), {
        method: "POST",
        headers: { ...aiHeaders(config, "application/json"), Accept: "text/event-stream" },
        body: JSON.stringify({ ...body, stream: true }),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, apiText("requestFailed")));
    if (!response.body) {
        const payload = (await response.json()) as ResponseApiPayload;
        validateResponsePayload(payload);
        return parseToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: ResponseStreamState = { buffer: "", text: "" };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        consumeResponseStreamText(state, decoder.decode(value, { stream: true }), onDelta);
        if (state.error) throw new Error(state.error);
    }
    consumeResponseStreamText(state, decoder.decode(), onDelta, true);
    if (state.error) throw new Error(state.error);
    if (!state.payload) return { content: state.text, toolCalls: [] };
    validateResponsePayload(state.payload);
    const result = parseToolResponse(state.payload);
    return { ...result, content: state.text || result.content };
}

/**
 * 带参考图的文本请求（如「反推提示词」）必须走 /chat/completions，不能走 /responses。
 *
 * 原因是上游中转站（实测 apihub.agnes-ai.com，LiteLLM 系）的 /responses 只是把请求
 * 转成 ChatCompletionRequest 再校验：Responses 的 `input_image` 块在转换中会被归一化成
 * `{"type": "unknown"}`，于是 content 联合（text / image_url / video_url / audio_url /
 * tool_reference）全部分支 literal_error，直接 400 —— 前端只会看到一坨 Pydantic 校验报错。
 * 而 chat 协议里图片块本来就是 `{"type":"image_url","image_url":{"url":...}}` 的原生形状，
 * 中转站无需做任何转换，实测同一上游该路径可正常返回。
 */
function isPlainChatMessages(messages: ResponseInputMessage[]): messages is AiTextMessage[] {
    return messages.every((message) => !("type" in message) && message.role !== "tool");
}

function hasImageContent(messages: ResponseInputMessage[]) {
    return messages.some(
        (message) => !("type" in message) && message.role !== "tool" && Array.isArray(message.content) && message.content.some((part) => part.type !== "text"),
    );
}

function readChatMessageContent(raw: string) {
    try {
        const payload = JSON.parse(raw) as ChatImagePayload & { choices?: Array<{ message?: { content?: string } }> };
        return typeof payload.choices?.[0]?.message?.content === "string" ? payload.choices[0]?.message?.content || "" : "";
    } catch {
        return "";
    }
}

function consumeChatStreamBlock(block: string, state: ChatStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    let event: Record<string, unknown>;
    try {
        event = JSON.parse(data) as Record<string, unknown>;
    } catch {
        return;
    }
    const errorMessage = responseErrorMessage(event);
    if (errorMessage) state.error = errorMessage;
    const choices = Array.isArray(event.choices) ? event.choices : [];
    const choice = isRecord(choices[0]) ? choices[0] : undefined;
    const delta = choice && isRecord(choice.delta) ? choice.delta : undefined;
    const chunk = typeof delta?.content === "string" ? delta.content : "";
    if (chunk) {
        state.text += chunk;
        onDelta?.(state.text);
        return;
    }
    // 部分中转站无视 stream:true 只回整包 message，这里兜一层避免拿到空结果
    const message = choice && isRecord(choice.message) ? choice.message : undefined;
    if (!state.text && typeof message?.content === "string" && message.content) {
        state.text = message.content;
        onDelta?.(state.text);
    }
}

function consumeChatStreamText(state: ChatStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.raw += text;
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeChatStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeChatStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

async function requestStreamingChatText(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(aiApiUrl(config, "/chat/completions"), {
        method: "POST",
        headers: { ...aiHeaders(config, "application/json"), Accept: "text/event-stream" },
        body: JSON.stringify({ ...body, stream: true }),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, apiText("requestFailed")));
    if (!response.body) {
        const payload = (await response.json()) as ChatImagePayload;
        validateResponsePayload(payload);
        return { content: payload.choices?.[0]?.message?.content || "", toolCalls: [] };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: ChatStreamState = { buffer: "", raw: "", text: "" };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        consumeChatStreamText(state, decoder.decode(value, { stream: true }), onDelta);
        if (state.error) throw new Error(state.error);
    }
    consumeChatStreamText(state, decoder.decode(), onDelta, true);
    if (state.error) throw new Error(state.error);
    if (!state.text) {
        // 上游没按 SSE 分片（整包 JSON）时的兜底
        const fallback = readChatMessageContent(state.raw);
        if (fallback) {
            state.text = fallback;
            onDelta?.(fallback);
        }
    }
    return { content: state.text, toolCalls: [] };
}

function toGeminiBody(config: AiConfig, messages: ResponseInputMessage[], extra?: Record<string, unknown>) {
    const systemText = [
        config.systemPrompt.trim(),
        ...messages.flatMap((message) => (!("type" in message) && message.role === "system" ? [geminiTextContent(message.content)] : [])),
    ]
        .filter(Boolean)
        .join("\n\n");
    const contents = toGeminiContents(messages.filter((message) => ("type" in message ? true : message.role !== "system")));
    return {
        contents,
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        ...extra,
    };
}

function toGeminiContents(messages: ResponseInputMessage[]): GeminiContent[] {
    const callNameById = new Map<string, string>();
    return messages.flatMap((message): GeminiContent[] => {
        if ("type" in message) {
            callNameById.set(message.call_id, message.name);
            return [{ role: "model", parts: [{ functionCall: { id: message.call_id, name: message.name, args: jsonObject(message.arguments) }, ...(message.thoughtSignature ? { thoughtSignature: message.thoughtSignature } : {}) }] }];
        }
        if (message.role === "tool") {
            const name = callNameById.get(message.tool_call_id) || "tool_result";
            return [{ role: "user", parts: [{ functionResponse: { id: message.tool_call_id, name, response: { result: jsonValue(message.content) } } }] }];
        }
        return [{ role: message.role === "assistant" ? "model" : "user", parts: toGeminiParts(message.content) }];
    });
}

function toGeminiParts(content: ResponseMessageContent): GeminiPart[] {
    if (!Array.isArray(content)) return [{ text: String(content || "") }];
    return content.map((item) => (item.type === "text" ? { text: item.text } : toGeminiImagePart(item.image_url.url)));
}

function toGeminiImagePart(url: string): GeminiPart {
    const match = url.match(/^data:([^;,]+);base64,(.+)$/);
    if (match) return { inlineData: { mimeType: match[1], data: match[2] } };
    return { fileData: { fileUri: url, mimeType: "image/png" } };
}

function geminiTextContent(content: ResponseMessageContent) {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? item.text : item.image_url.url)).join("\n");
}

function jsonObject(value: string): Record<string, unknown> {
    const parsed = jsonValue(value);
    return isRecord(parsed) ? parsed : {};
}

function jsonValue(value: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

function toGeminiToolOptions(tools: ResponseFunctionTool[], toolChoice: ToolChoice) {
    if (!tools.length) return {};
    const functionDeclarations = tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
    }));
    const functionCallingConfig =
        typeof toolChoice === "object"
            ? { mode: "ANY", allowedFunctionNames: [toolChoice.name] }
            : { mode: toolChoice === "required" ? "ANY" : "AUTO" };
    return {
        tools: [{ functionDeclarations }],
        toolConfig: { functionCallingConfig },
    };
}

async function requestGeminiStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(`${geminiApiUrl(config, "streamGenerateContent")}?alt=sse`, {
        method: "POST",
        headers: geminiHeaders(config),
        body: JSON.stringify(body),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, apiText("requestFailed")));
    if (!response.body) {
        const payload = (await response.json()) as GeminiPayload;
        return parseGeminiToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: GeminiStreamState = { buffer: "", text: "", toolCalls: [] };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        consumeGeminiStreamText(state, decoder.decode(value, { stream: true }), onDelta);
        if (state.error) throw new Error(state.error);
    }
    consumeGeminiStreamText(state, decoder.decode(), onDelta, true);
    if (state.error) throw new Error(state.error);
    return { content: state.text, toolCalls: state.toolCalls };
}

function consumeGeminiStreamText(state: GeminiStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeGeminiStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeGeminiStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

function consumeGeminiStreamBlock(block: string, state: GeminiStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const result = parseGeminiToolResponse(JSON.parse(data) as GeminiPayload);
    if (result.content) {
        state.text += result.content;
        onDelta?.(state.text);
    }
    state.toolCalls.push(...result.toolCalls);
}

function parseGeminiToolResponse(payload: GeminiPayload): ToolResponseResult {
    validateGeminiPayload(payload);
    const parts = payload.candidates?.flatMap((candidate) => candidate.content?.parts || []) || [];
    const content = parts.map((part) => part.text || "").join("");
    const toolCalls = parts
        .map((part) => part.functionCall)
        .filter((call): call is NonNullable<GeminiPart["functionCall"]> => Boolean(call?.name))
        .map((call) => {
            const part = parts.find((item) => item.functionCall === call);
            const thoughtSignature = part?.thoughtSignature || part?.thought_signature;
            return {
                id: call.id || nanoid(),
                type: "function" as const,
                function: { name: call.name || "", arguments: JSON.stringify(call.args || {}) },
                ...(thoughtSignature ? { thoughtSignature } : {}),
            };
        });
    return { content, toolCalls };
}

async function requestGeminiImages(config: AiConfig, prompt: string, references: ReferenceImage[], count: number, options?: RequestOptions, customSpec?: ImageModelSpec | null) {
    const requests = Array.from({ length: count }, () => requestGeminiImagesOnce(config, prompt, references, options, customSpec));
    return (await Promise.all(requests)).flat();
}

async function requestGeminiImagesOnce(config: AiConfig, prompt: string, references: ReferenceImage[], options?: RequestOptions, customSpec?: ImageModelSpec | null) {
    const parts: GeminiPart[] = [{ text: prompt }];
    for (const image of references) {
        parts.push(toGeminiImagePart(await imageToDataUrl(image)));
    }
    const response = await axios.post<GeminiPayload>(
        geminiApiUrl(config, "generateContent"),
        {
            ...toGeminiBody(config, [{ role: "user", content: prompt }], { generationConfig: { responseModalities: ["IMAGE"], ...resolveGeminiImageConfig(config, customSpec) } }),
            contents: [{ role: "user", parts }],
        },
        { headers: geminiHeaders(config), signal: options?.signal },
    );
    return parseGeminiImagePayload(response.data);
}

function parseGeminiImagePayload(payload: GeminiPayload) {
    validateGeminiPayload(payload);
    const images =
        payload.candidates
            ?.flatMap((candidate) => candidate.content?.parts || [])
            .map((part) => {
                const inlineData = part.inlineData || (part.inline_data ? { mimeType: part.inline_data.mimeType || part.inline_data.mime_type, data: part.inline_data.data } : undefined);
                if (inlineData?.data) return `data:${inlineData.mimeType || "image/png"};base64,${inlineData.data}`;
                return part.fileData?.fileUri || null;
            })
            .filter((value): value is string => Boolean(value))
            .map((dataUrl) => ({ id: nanoid(), dataUrl } satisfies GeneratedImagePayload)) || [];
    if (!images.length) throw new Error(apiText("geminiNoImage"));
    return images;
}

/** Gemini 系画图模型在 OpenAI 兼容网关上只能走 /chat/completions，images 端点会被上游拒（only imagen models are supported）。 */
export function isChatCompletionImageModel(model: string) {
    const name = model.toLowerCase();
    return name.includes("nano-banana") || (name.includes("gemini") && name.includes("image"));
}

/**
 * openaiCompat 系接入域名（主站 openaiCompat.ai + 备用 orbitlink.me 等分发域名）。
 *
 * 2026-10-27 本机实测（ai.orbitlink.me，gemini-nano-banana-2.1 / -2.1-4k，`/v1/images/generations`）：
 * - **像素 size 才可靠**：1152x2048 → 1536x2752(9:16)、1360x2048 → 1696x2528(2:3)、
 *   2880x2880 → 4096x4096、2160x3840 → 3072x5504，比例一次都没走样（文生图与图生图都一样）；
 * - **比例串 size 不可靠**：传 "9:16" 出 2752x1536（横图）、传 "16:9" 出 1792x2400（竖图）、
 *   传 "1:1" 也出 2752x1536；同一模型名复测结果还在变 —— 该站是智能路由，同名背后挂着多个
 *   上游，各家对比例串的解释互不一致。商家口径同样是「OpenAI 生图格式，size 写像素」。
 * - `resolution` 会被忽略（4K 档不生效）；但 `quality:"high"` 会实打实放大一倍像素
 *   （1152x2048 + high → 3072x5504）。
 *
 * 2026-09-21 那版写的是「比例串才对、像素会被砍半」，把这个渠道整段切成了比例串 —— 那是最大
 * 的一类错图来源（选 9:16 出横图）。**不要再按模型名把 size 换成比例串。**
 */
export function isOpenaiCompatChannel(baseUrl: string | undefined) {
    return !!baseUrl && /openaiCompat\.ai|orbitlink\.me/i.test(baseUrl);
}

/**
 * openaiCompat 渠道的 gemini 图像模型是否走 `images/generations` + `images/edits`，而不是 chat：
 * 只有这两个端点认 size（chat 的请求体里根本没有尺寸字段，比例必失效）。
 * 实测这两个端点在 openaiCompat 上对 gemini 图像模型是可用的（文生图与图生图都通）。
 */
export function useOpenaiCompatGenerationsPath(baseUrl: string | undefined, model: string, apiFormat: string | undefined) {
    return apiFormat !== "gemini" && isOpenaiCompatChannel(baseUrl) && isChatCompletionImageModel(model);
}

const MARKDOWN_IMAGE_URL = /!\[[^\]]*\]\(\s*([^)\s]+)/g;

export function parseChatImagePayload(payload: ChatImagePayload) {
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || apiText("requestFailed"));
    if (payload.error?.message) throw new Error(payload.error.message);
    const message = payload.choices?.[0]?.message || {};
    const content = typeof message.content === "string" ? message.content : "";
    const urls = [
        ...(message.images || []).map((item) => (typeof item === "string" ? item : item.image_url?.url || item.url || "")),
        ...Array.from(content.matchAll(MARKDOWN_IMAGE_URL), (match) => match[1]),
    ].filter((url) => Boolean(url));
    // 没出图时正文里通常是模型自己的拒绝理由，比通用文案有用
    if (!urls.length) throw new Error(content.trim().slice(0, 300) || apiText("noImageReturned"));
    return [...new Set(urls)];
}

export function isRemoteImageUrl(value: string) {
    return value.startsWith("http://") || value.startsWith("https://");
}

/** useProxy 渠道（慢速/公网直连）经本机 server 代理发起，避免浏览器长连接被掐断。 */
export function proxyImageRequestUrl() {
    return "/api/v1/proxy/images/generations";
}

/** 代理出站与任务化提交共用的生图参数包。 */
type ProxyImageParams = { prompt: string; n: number; size?: string; quality?: string; background?: string; resolution?: string; persistCanvasId?: string; outputFormat?: string };

/**
 * 代理出站（同步长连接）与任务化（提交 → 轮询）**必须发同一套字段**，所以请求体只在这一处构造。
 * 写两份早晚有一份漏掉 `resolution` / `output_format` —— 那不是报错，而是某些渠道
 * **静默换个档位或换种编码**交付（画质是不可妥协项，`verify-proxy-fields.cjs` 钉的就是这一类）。
 */
function generationProxyPayload(requestConfig: AiConfig, params: ProxyImageParams) {
    return {
        model: requestConfig.model,
        prompt: withSystemPrompt(requestConfig, params.prompt),
        n: params.n,
        baseUrl: requestConfig.baseUrl,
        apiKey: requestConfig.apiKey,
        ...(params.size ? { size: params.size } : {}),
        ...(params.quality ? { quality: params.quality } : {}),
        ...(params.background ? { background: params.background } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        // 输出编码（png/webp）：gpt-image / agnes 那类渠道收到会被拒，所以由前端判是否带上。
        ...(params.outputFormat ? { output_format: params.outputFormat } : {}),
        // 画布页请求：让服务端直接落库，省掉字节回传（仅网关/代理路径生效）。
        ...(params.persistCanvasId ? { persistCanvasId: params.persistCanvasId } : {}),
    };
}

/** 经本机 server 出站生成图像：useProxy 渠道直连路径 + 直连被 CORS 拦截时的统一代理通道。 */
async function requestGenerationViaProxy(requestConfig: AiConfig, params: ProxyImageParams, options?: RequestOptions) {
    const response = await axios
        .post<ImageApiResponse & { error?: { message?: string } }>(proxyImageRequestUrl(), generationProxyPayload(requestConfig, params), {
            headers: { "Content-Type": "application/json" },
            signal: options?.signal,
        })
        .catch((error: unknown) => {
            // 降级请求的错误也要经 readAxiosError 提取上游具体报错，避免 toast 只剩笼统状态码
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        });
    return finalizeImageResults(parseImagePayload(response.data), options);
}

// ── 生图任务化（提交 → 轮询）─────────────────────────────────────────
// 把画布直连出图从「一条 40–120 秒的长连接」拆成两次毫秒级往返：刷新不再丢任务，
// 隧道那 120 秒静默上限也不再参与生图成败。判据与用例在 `image-task-state.ts`，
// 服务端一侧见 `server/generationJobs.js`。
type ImageTaskBody = { status?: string; created?: number; error?: string | { message?: string }; data?: Array<Record<string, unknown>> };

/**
 * 提交一个后台任务。回 null 表示「**还没提交成功**」：端点不认（新 bundle 撞上回滚后的老服务端）、
 * 没拿到 taskId、或本机 server 压根连不上（服务没起/正在重启）—— 这三种都还没有任何东西在飞，
 * 调用方退回同步路径是安全的。真错了（400 参数、上游立刻报错）照样抛出去。
 */
async function submitImageTask(endpoint: string, payload: Record<string, unknown> | FormData, options?: RequestOptions): Promise<{ taskId: string; pollIntervalMs: number } | null> {
    const response = await axios
        .post<ImageTaskBody & { taskId?: string; pollIntervalMs?: number }>(`${endpoint}/async`, payload, {
            withCredentials: true,
            signal: options?.signal,
            validateStatus: () => true,
            timeout: IMAGE_TASK_SUBMIT_TIMEOUT_MS,
        })
        .catch((error: unknown) => {
            if (axios.isCancel(error) || options?.signal?.aborted) throw error;
            // 有响应 = 服务端认这个端点但报了错，原样抛（文案里带真因）
            if ((error as { response?: unknown })?.response) throw new Error(readAxiosError(error, apiText("requestFailed")));
            // 没响应 = 连不上本机 server，按「没有任务化能力」处理，让调用方退回同步
            return null;
        });
    if (!response) return null;
    if (isTaskEndpointMissing(response.status)) return null;
    if (response.status < 200 || response.status >= 300) {
        // 任务接口本身就是同源 `/api`：这里的 5xx 是服务端/边缘那一跳的问题，
        // 兜底不能再用 httpFailed（那会教用户去查 Base URL 与 API Key，两者都与此无关）。
        const fallback = response.status >= 500 ? apiText("serviceUnavailable") : apiText("httpFailed", { status: response.status });
        throw new Error(taskFailureMessage(response.data, fallback));
    }
    const taskId = String(response.data?.taskId || "");
    return taskId ? { taskId, pollIntervalMs: Number(response.data?.pollIntervalMs) || IMAGE_TASK_POLL_INTERVAL_MS } : null;
}

/** 轮询到任务落定，回服务端 done 响应里的原始 `{ data }`（收口交给 parseImagePayload，与同步路径一字不差）。 */
async function waitImageTask(taskId: string, pollIntervalMs: number, options?: RequestOptions): Promise<ImageTaskBody> {
    const deadline = Date.now() + IMAGE_TASK_MAX_WAIT_MS;
    let consecutiveErrors = 0;
    for (;;) {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        let response;
        try {
            response = await axios.post<ImageTaskBody>("/api/canvas/query-generation", { taskId }, { withCredentials: true, signal: options?.signal, validateStatus: () => true, timeout: IMAGE_TASK_POLL_REQUEST_TIMEOUT_MS });
        } catch (error) {
            // 单次轮询失败先问「该跳过这拍还是判死」：抖动不该把服务端已经跑完的图判掉（超分那条链踩过）
            if (!shouldToleratePollFailure({ aborted: axios.isCancel(error) || Boolean(options?.signal?.aborted) })) throw error instanceof Error ? error : new Error(apiText("requestFailed"));
            consecutiveErrors += 1;
            if (consecutiveErrors >= IMAGE_TASK_MAX_CONSECUTIVE_POLL_ERRORS) throw new Error(readAxiosError(error, apiText("requestFailed")));
            continue;
        }
        const action = readTaskPollAction({ status: response.status, body: response.data });
        if (action === "running") {
            // 与任务表的 13 分钟看门狗同一条线：到这儿服务端那边已经判死，继续等没有意义。
            // 文案如实说「可能仍在跑完」而不是「失败」—— 字节若真出来了会落在资产里。
            if (Date.now() > deadline) throw new Error(apiText("imageTaskTimeout", { minutes: Math.round(IMAGE_TASK_MAX_WAIT_MS / 60000) }));
            continue;
        }
        if (action === "canceled") throw new Error(apiText("requestCanceled"));
        if (action === "failed") throw new Error(taskFailureMessage(response.data, apiText("requestFailed")));
        return response.data;
    }
}

/**
 * 走任务化路径出图。**只有「没提交成功」才回 null**（调用方据此退回同步）；
 * 提交成功之后任何失败一律抛错 —— 那时上游可能正在出图，重发一次就是**再扣一遍费**。
 */
async function requestViaImageTask(endpoint: string, payload: Record<string, unknown> | FormData, options?: RequestOptions): Promise<GeneratedImagePayload[] | null> {
    const submit = await submitImageTask(endpoint, payload, options);
    if (!submit) return null;
    options?.onGenerationTask?.(submit.taskId);
    try {
        const body = await waitImageTask(submit.taskId, submit.pollIntervalMs, options);
        return finalizeImageResults(parseImagePayload({ data: body.data }), options);
    } catch (error) {
        // 被 abort = 用户点「停止」或同一节点重发：通知服务端掐上游，不掐就等于点了停止还照样扣钱
        if (axios.isCancel(error) || options?.signal?.aborted) void cancelImageTask(submit.taskId);
        throw error;
    }
}

/** 告诉服务端「别等了，掐掉这次出站」。失败不改变本地已取消的事实，也不往外抛（没有可补救的句柄了）。 */
export async function cancelImageTask(taskId: string) {
    try {
        await axios.post("/api/canvas/cancel-generation", { taskId }, { withCredentials: true, validateStatus: () => true, timeout: IMAGE_TASK_POLL_REQUEST_TIMEOUT_MS });
    } catch {
        /* 服务端不可达时任务会自己跑到完成或超时 */
    }
}

/**
 * 续跑一个**已提交**的任务（刷新/重开画布后用，凭 project.tsx 本机映射里的 taskId）。
 * 与 `requestViaImageTask` 的唯一区别是不再提交 —— 结果收口走同一条，节点写回的字节形态一致。
 */
export async function resumeImageTask(taskId: string, options?: RequestOptions): Promise<GeneratedImagePayload[]> {
    const body = await waitImageTask(taskId, IMAGE_TASK_POLL_INTERVAL_MS, options);
    return finalizeImageResults(parseImagePayload({ data: body.data }), options);
}

/** generations 的任务化入口（与 `requestGenerationViaProxy` 同一份请求体）。 */
async function requestGenerationViaTask(requestConfig: AiConfig, params: ProxyImageParams, options?: RequestOptions) {
    return requestViaImageTask(proxyImageRequestUrl(), generationProxyPayload(requestConfig, params), options);
}

/** CORS 拦截特征：请求未达上游（浏览器层拦截），可安全经本机 server 代理重试。 */
function isCorsBlocked(error: unknown) {
    return axios.isAxiosError(error) && !error.response && error.code === "ERR_NETWORK";
}

/** 把一次 `/api/media-content` 的失败读成结构化原因（含「这 5xx 是谁答的」）。 */
async function describeMediaError(error: unknown, fallbackReason: string): Promise<MediaFailure> {
    const unwrapped = await unwrapBlobError(error);
    if (axios.isAxiosError(unwrapped)) {
        return mediaFailureOf({
            status: unwrapped.response?.status,
            body: unwrapped.response?.data,
            headers: unwrapped.response?.headers as Record<string, unknown> | undefined,
            fallbackReason: readAxiosError(unwrapped, fallbackReason),
        });
    }
    return mediaFailureOf({ fallbackReason: readAxiosError(unwrapped, fallbackReason) });
}

/**
 * 卖家常以预签名外链返回图片：没有 CORS 头、几小时就过期，生成当场经后端代理取回字节。
 *
 * `priorReason` 是「先试过服务端顺手落盘、那一趟的原因」—— 带出来才不会让用户看到的只剩一句笼统文案。
 */
async function ensureImageDataUrl(url: string, options?: RequestOptions, priorReason?: string) {
    if (!isRemoteImageUrl(url)) return url;
    const token = useUserStore.getState().token;
    try {
        const response = await axios.post<Blob>(
            "/api/media-content",
            { url },
            { responseType: "blob", headers: token ? { Authorization: `Bearer ${token}` } : undefined, signal: options?.signal },
        );
        return await blobToDataUrl(response.data);
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        // 真因必须带出去：服务端给的是「渠道图床直链返回 524」「本机代取超时(60s)」这类具体原因。
        // 只报通用文案的话，节点上永远分不清是上游直链过期、被防盗链挡了，还是隧道把请求掐了。
        const { reason } = await describeMediaError(error, "未知原因");
        throw new ImageDownloadError(`${apiText("imageDownloadFailed")}：${priorReason ? `${priorReason}；退回浏览器代取也没拿到：${reason}` : reason}`, url);
    }
}

/**
 * 把 axios 错误里的 Blob 响应体解成文本再交回给 `readAxiosError`。
 *
 * ⚠️ `responseType:"blob"` 对**错误响应同样生效**：浏览器拿到的 `error.response.data` 是一个
 * Blob，而 `readApiErrorMessage` 只会读对象上的 `msg`/`message`/`error`/`detail` —— Blob 上一个都没有，
 * 于是服务端辛苦写好的真因会被压成按状态码编的通用文案（「网关错误（502）…」）。Node 下反而复现不出来，
 * 因为 http adapter 会忽略 `responseType`、错误体还是字符串。
 */
async function unwrapBlobError(error: unknown) {
    if (!axios.isAxiosError(error)) return error;
    const data = error.response?.data;
    if (!(data instanceof Blob)) return error;
    try {
        error.response = { ...error.response, data: await data.text() } as typeof error.response;
    } catch {
        // 读不出来就保持原样，下面至少还能按状态码给个说法。
    }
    return error;
}

/**
 * 统一收口 generations / edits 返回的图片。
 *
 * 上游回图片 URL 时经服务端取回字节 —— 但**画布页开了 persist 就不再取回**：
 * 直接让服务端顺手落盘（`/api/media-content` 的 persist 分支），浏览器一个字节都不碰。
 * 这条对直连渠道尤其关键：隧道下行 211KB/s、上行只有 25KB/s，一张 1.5MB 的图
 * 「下载到浏览器再传回去」要 80 秒，而服务端本来就已经把字节拿到手了。
 */
async function finalizeImageResults(images: Array<{ id: string; dataUrl: string; serverPersisted?: ServerPersistedImage }>, options?: RequestOptions): Promise<GeneratedImagePayload[]> {
    const results = await Promise.all(
        images.map(async (image): Promise<GeneratedImagePayload> => {
            // 服务端已落库：无字节可读，原样透传。
            if (image.serverPersisted) return { id: image.id, dataUrl: "", serverPersisted: image.serverPersisted };
            if (isRemoteImageUrl(image.dataUrl) && options?.persistCanvasId) {
                const { persisted, failure } = await persistRemoteImage(image.dataUrl, options.persistCanvasId, options);
                if (persisted) return { id: image.id, dataUrl: "", serverPersisted: persisted };
                // 落盘失败且原因是「直链本身已无效」（4xx：签名过期、防盗链）→ 再让浏览器跑一趟
                // 完整 90s 预算也不会变好，直接把原因回报（带上直链，重试时还能判）。
                if (failure?.linkDead) throw new ImageDownloadError(`${apiText("imageDownloadFailed")}：${failure.reason}`, image.dataUrl);
                return { id: image.id, dataUrl: await ensureImageDataUrl(image.dataUrl, options, failure?.reason) };
            }
            return { id: image.id, dataUrl: await ensureImageDataUrl(image.dataUrl, options) };
        }),
    );
    if (options?.persistCanvasId) {
        const hm = options.historyMeta;
        const canvasId = options.persistCanvasId;
        for (const item of results) {
            const p = item.serverPersisted;
            if (!p?.serverUrl) continue;
            const storageKey = p.serverNodeId || undefined;
            recordGenerationHistory({
                source: "canvas",
                kind: "image",
                title: hm?.title || hm?.prompt?.slice(0, 60) || "",
                prompt: hm?.prompt || "",
                model: hm?.model || "",
                url: p.serverUrl,
                storageKey,
                mimeType: p.mimeType || "image/png",
                width: p.width || 0,
                height: p.height || 0,
                projectId: canvasId,
                dedupeKey: `canvas:${canvasId}:${storageKey || p.serverUrl}`,
            });
        }
    }
    return results;
}

/** 让服务端把远程图片直接落盘（画布 persist 路径）。失败时回 `failure`（原因 + 是否值得再取），调用方兜旧路。 */
async function persistRemoteImage(url: string, persistCanvasId: string, options?: RequestOptions): Promise<{ persisted: ServerPersistedImage | null; failure: MediaFailure | null }> {
    try {
        const response = await axios.post<{ ok?: boolean; serverPersisted?: boolean; nodeId?: string; url?: string; width?: number; height?: number; bytes?: number; mime?: string }>(
            "/api/media-content",
            { url, persistCanvasId },
            { signal: options?.signal },
        );
        const data = response.data;
        if (!data?.serverPersisted || !data.nodeId || !data.url) return { persisted: null, failure: null };
        return {
            persisted: {
                serverNodeId: data.nodeId,
                serverUrl: data.url,
                width: Number(data.width) || 0,
                height: Number(data.height) || 0,
                bytes: Number(data.bytes) || 0,
                mimeType: data.mime || "image/png",
            },
            failure: null,
        };
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        // 这里以前是 `catch { return null }` 把原因整个吞掉：落盘一失败，节点上就只剩第二趟的
        // 笼统文案，看不出到底是链过期还是隧道掐了 —— 而这两种值不值得再取一次完全不同。
        return { persisted: null, failure: await describeMediaError(error, "服务端落盘失败") };
    }
}

/**
 * 「图已生成、字节没取回」的补救：按节点存下来的上游直链再取一次，**不重新出图**。
 *
 * 出图那次已经向渠道结过一次账，而下载失败通常是瞬时的（CDN 边缘抖动、对象还没就绪），
 * 原链往往几十秒后就能取到。取不到（直链已过期、渠道没回过 URL）就返回 null，
 * 调用方照常走重新生成 —— 宁多花一次钱，也不能让用户拿不到图。
 */
export async function recoverGeneratedImage(url: string, options?: RequestOptions): Promise<GeneratedImagePayload | null> {
    const target = url.trim();
    if (!isRemoteImageUrl(target)) return null;
    try {
        if (options?.persistCanvasId) {
            const { persisted } = await persistRemoteImage(target, options.persistCanvasId, options);
            if (persisted) return { id: nanoid(), dataUrl: "", serverPersisted: persisted };
        }
        return { id: nanoid(), dataUrl: await ensureImageDataUrl(target, options) };
    } catch {
        return null;
    }
}

/**
 * 直连/代理出站前的 baseUrl 终检。漏协议前缀的地址（`ai.example.com`）在浏览器里
 * 会被拼成相对路径请求（404 HTML），进了 proxy 路由则被服务端 400
 * 「baseUrl 仅支持 http(s) 地址」（2026-10-31 排查：useProxy 渠道真实踩到，节点上只剩
 * 一句没头没尾的红字）。这里提前拦下，把收到的原值带进文案，用户能直接定位去哪个渠道改。
 * 空值与内部渠道（/api）放行 —— 各有既有归宿（gemini 自拼、网关路径），不在本守卫的管辖内。
 */
function assertDispatchableUpstream(requestConfig: AiConfig) {
    if (isDispatchableUpstreamBaseUrl(requestConfig.baseUrl)) return;
    const baseUrl = (requestConfig.baseUrl || "").trim().slice(0, 120);
    throw new Error(apiText("invalidUpstreamBaseUrl", { baseUrl }));
}

async function requestChatImagesOnce(config: AiConfig, prompt: string, references: string[], options?: RequestOptions) {
    const content: AiTextMessage["content"] = references.length
        ? [{ type: "text" as const, text: prompt }, ...references.map((url) => ({ type: "image_url" as const, image_url: { url } }))]
        : prompt;
    const response = await axios.post<ChatImagePayload>(
        aiApiUrl(config, "/chat/completions"),
        { model: config.model, messages: [{ role: "user", content }], stream: false },
        { headers: aiHeaders(config, "application/json"), signal: options?.signal },
    );
    const urls = parseChatImagePayload(response.data);
    return Promise.all(urls.map(async (url) => ({ id: nanoid(), dataUrl: await ensureImageDataUrl(url, options) } satisfies GeneratedImagePayload)));
}

async function requestChatImages(config: AiConfig, prompt: string, references: ReferenceImage[], count: number, options?: RequestOptions) {
    const refs = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const requests = Array.from({ length: count }, () => requestChatImagesOnce(config, prompt, refs, options));
    return (await Promise.all(requests)).flat();
}

export async function requestGeneration(config: AiConfig, prompt: string, options?: RequestOptions): Promise<GeneratedImagePayload[]> {
    const modelSelection = config.model || config.imageModel;
    const customSpec = findCustomImageModelSpec(config.channels, modelSelection);
    const requestConfig = resolveModelRequestConfig(config, modelSelection);
    const n = customSpec ? specImageCountFor(config.count, customSpec, 15) : Math.max(1, Math.min(15, Math.floor(Math.abs(Number(config.count)) || 1)));
    // 本地 ComfyUI 渠道没有 baseUrl，必须改走本机 server（否则会直连空地址必失败）
    if (isLocalComfyRequest(config)) return requestLocalComfyImages(config, prompt, options);
    const script = resolveModelScript(config, modelSelection);
    if (script) {
        const quality = resolveEffectiveQuality(config.quality, customSpec);
        const resolution = resolveEffectiveResolution(config, modelSelection, customSpec);
        const requestSize = resolveRequestSize(resolution, resolveEffectiveSize(config.size, customSpec));
        const background = resolveEffectiveBackground(config.background, customSpec);
        try {
            const result = await runModelPlugin({
                capability: "image",
                script,
                config: requestConfig,
                prompt: withSystemPrompt(requestConfig, prompt),
                images: [],
                // ⚠️ gpt-image-2-4K 模型不支持 resolution 参数
                params: { size: requestSize, quality, resolution: (customSpec ? resolution : (!requestConfig.model.includes("gpt-image-2-4K") && resolution) ? resolution : undefined), count: n, ...(background ? { background } : {}) },
                signal: options?.signal,
            });
            return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl } satisfies GeneratedImagePayload));
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    if (requestConfig.apiFormat === "gemini") {
        try {
            return await requestGeminiImages(requestConfig, prompt, [], n, options, customSpec);
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    // 出站前的 baseUrl 终检（在插件/gemini 分支之后：那些协议有自己的地址口径）。
    // 放在 chat/useProxy/直连所有分支之前 —— 漏协议前缀的地址走哪条路都只剩没头没尾的报错。
    assertDispatchableUpstream(requestConfig);
    // 内置网关轨：gemini 图像模型同样绕开 chat 路径（chat 请求体不带 size，比例必失效）。
    // 上游 provider 是服务端 providers.json 决定的、前端看不到 baseUrl，所以这里只按「是不是网关」
    // 判断；服务端 openaiImageGenerate 对 openaiCompat 的 gemini 图像模型**原样发像素 size**
    // （2026-10-27 真机验证：1152x2048 → 1536x2752、2160x3840 → 3072x5504）。
    const isGatewayRequestEarly = /^\/api(\/|$)/i.test(requestConfig.baseUrl || "");
    if (options?.persistCanvasId) {
        options = {
            ...options,
            historyMeta: options.historyMeta ?? {
                prompt,
                model: requestConfig.model || config.imageModel || config.model || "",
            },
        };
    }
    if (isChatCompletionImageModel(requestConfig.model) && !useOpenaiCompatGenerationsPath(requestConfig.baseUrl, requestConfig.model, requestConfig.apiFormat) && !isGatewayRequestEarly) {
        try {
            const images = await requestChatImages(requestConfig, withSystemPrompt(requestConfig, prompt), [], n, options);
            refreshGatewayUser(config, config.model || config.imageModel);
            return images;
        } catch (error) {
            throw wrapRequestError(error, () => readAxiosError(error, apiText("requestFailed")));
        }
    }
    const quality = resolveEffectiveQuality(config.quality, customSpec);
    const resolution = resolveEffectiveResolution(config, modelSelection, customSpec);
    const requestSize = resolveRequestSize(resolution, resolveEffectiveSize(config.size, customSpec));
    const background = resolveEffectiveBackground(config.background, customSpec);
    if (requestConfig.useProxy && !isInternalApiBaseUrl(requestConfig.baseUrl)) {
        // useProxy 渠道：经本机 server 出站（key 只进请求内存，本地回环永不断连）。
        // 内部渠道（内置网关/本地 ComfyUI，baseUrl=/api）**不适用**：/api 是相对路径不是上游地址，
        // 发去 proxy 路由只会吃到服务端 400「baseUrl 仅支持 http(s) 地址」（2026-10-31 实测踩过）。
        // 放行走下面的网关路径，与 shouldRouteCanvasThroughServer 的 /api 豁免同一口径。
        try {
            const images = await requestGenerationViaProxy(requestConfig, { prompt, n, size: requestSize, quality, background, resolution, persistCanvasId: options?.persistCanvasId }, options);
            refreshGatewayUser(config, config.model || config.imageModel);
            return images;
        } catch (error) {
            throw wrapRequestError(error, () => readAxiosError(error, apiText("requestFailed")));
        }
    }
    // 画布页的直连渠道：改由本机 server 出站（判据与理由见 `image-routing.ts`）。
    // 收益是「出图 + 落盘」在同一次调用里完成，浏览器不再事后发 `/api/media-content` 代取字节 ——
    // 那一跳是纯增量失败面（图已生成、账已结、字节拿不回来），也是 524 的高发区。
    if (shouldRouteCanvasThroughServer(requestConfig, options?.persistCanvasId)) {
        const proxyParams: ProxyImageParams = {
            prompt,
            n,
            size: requestSize,
            quality,
            background,
            resolution,
            persistCanvasId: options?.persistCanvasId,
            outputFormat: supportsImageFormatParams(requestConfig.model) ? IMAGE_OUTPUT_FORMAT : undefined,
        };
        // 先试任务化（提交 → 轮询）；只有「没提交成功」才退回原来那条同步长连接（回滚窗口内的兜底）。
        const viaTask = await requestGenerationViaTask(requestConfig, proxyParams, options);
        const images = viaTask ?? (await requestGenerationViaProxy(requestConfig, proxyParams, options));
        refreshGatewayUser(config, config.model || config.imageModel);
        return images;
    }
    // 网关路径（baseUrl=/api，即请求本来就打回本机服务端）：服务端能直接落库，不用管 response_format。
    const isGatewayRequest = /^\/api(\/|$)/i.test(requestConfig.baseUrl || "");
    // 剩下的都是「不带 persistCanvasId 的直连调用」（生图工作台 / MCP 桥 / Agent）：
    // 服务端不参与、无从落盘，只能自己拿字节 —— 那就明确要 b64_json，省掉事后代取那一跳。
    const buildBody = () => ({
        model: requestConfig.model,
        prompt: withSystemPrompt(requestConfig, prompt),
        n,
        ...(quality ? { quality } : {}),
        ...(requestSize ? { size: requestSize } : {}),
        ...(background ? { background } : {}),
        // 分辨率档位（1k/2k/4k）：比例型渠道（如 toapis）用它决定输出尺寸与计价。
        // 若配置了自定义 imageSpec，则严格按 imageSpec.resolutions 决定是否发送（null 时省略）；未配则保留旧特判。
        ...((customSpec ? Boolean(resolution) : !requestConfig.model.includes("gpt-image-2-4K") && Boolean(resolution)) ? { resolution } : {}),
        // gpt-image / agnes 那类渠道收到这两个字段会被判 invalid_request，所以按模型给。
        ...(supportsImageFormatParams(requestConfig.model) ? { response_format: "b64_json", output_format: IMAGE_OUTPUT_FORMAT } : {}),
        ...(options?.persistCanvasId && isGatewayRequest ? { persistCanvasId: options.persistCanvasId } : {}),
    });
    const post = (body: Record<string, unknown>) =>
        axios.post<ImageApiResponse>(aiApiUrl(requestConfig, "/images/generations"), body, {
            headers: aiHeaders(requestConfig, "application/json"),
            signal: options?.signal,
        });
    // 网关轨（画布页）也走任务化 —— 全员默认用的就是这条，只接 proxy 那条等于没接到人。
    // 请求体沿用上面那个 buildBody()，与同步路径共用一份字段，避免两条路各自漂移。
    if (shouldUseImageTask(requestConfig, options?.persistCanvasId)) {
        const viaTask = await requestViaImageTask(aiApiUrl(requestConfig, "/images/generations"), buildBody(), options);
        if (viaTask) {
            refreshGatewayUser(config, config.model || config.imageModel);
            return viaTask;
        }
    }
    try {
        const response = await post(buildBody());
        const images = await finalizeImageResults(parseImagePayload(response.data), options);
        refreshGatewayUser(config, config.model || config.imageModel);
        return images;
    } catch (error) {
        if (options?.signal?.aborted || axios.isCancel(error)) throw error;
        // 公网渠道常无 CORS 响应头：浏览器层拦截时请求未达上游，自动改走本机 server 代理重试。
        if (isCorsBlocked(error)) {
            return requestGenerationViaProxy(requestConfig, { prompt, n, size: requestSize, quality, background, resolution, persistCanvasId: options?.persistCanvasId }, options);
        }
        throw wrapRequestError(error, () => readAxiosError(error, apiText("requestFailed")));
    }
}

export async function requestEdit(config: AiConfig, prompt: string, references: ReferenceImage[], mask?: ReferenceImage, options?: RequestOptions): Promise<GeneratedImagePayload[]> {
    const modelSelection = config.model || config.imageModel;
    const customSpec = findCustomImageModelSpec(config.channels, modelSelection);
    const requestConfig = resolveModelRequestConfig(config, modelSelection);
    const n = customSpec ? specImageCountFor(config.count, customSpec, 15) : Math.max(1, Math.min(15, Math.floor(Math.abs(Number(config.count)) || 1)));
    // 本地 ComfyUI 渠道同上：参考图以 data URL 直传本机 server（图生图尚未接通时会如实报错）
    if (isLocalComfyRequest(config)) return requestLocalComfyImages(config, prompt, options, references, mask);
    const requestPrompt = buildImageReferencePromptText(prompt, references);
    if (options?.persistCanvasId) {
        options = {
            ...options,
            historyMeta: options.historyMeta ?? {
                prompt: prompt || requestPrompt,
                model: requestConfig.model || config.imageModel || config.model || "",
            },
        };
    }
    const script = resolveModelScript(config, modelSelection);
    if (script) {
        const quality = resolveEffectiveQuality(config.quality, customSpec);
        const resolution = resolveEffectiveResolution(config, modelSelection, customSpec);
        const requestSize = resolveRequestSize(resolution, resolveEffectiveSize(config.size, customSpec));
        const background = resolveEffectiveBackground(config.background, customSpec);
        const refs = await Promise.all(references.map((image) => imageToDataUrl(image)));
        try {
            const result = await runModelPlugin({
                capability: "image",
                script,
                config: requestConfig,
                prompt: withSystemPrompt(requestConfig, requestPrompt),
                images: refs,
                // ⚠️ gpt-image-2-4K 模型不支持 resolution 参数
                params: { size: requestSize, quality, resolution: (customSpec ? resolution : (!requestConfig.model.includes("gpt-image-2-4K") && resolution) ? resolution : undefined), count: n, ...(background ? { background } : {}) },
                signal: options?.signal,
            });
            return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl } satisfies GeneratedImagePayload));
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    if (requestConfig.apiFormat === "gemini") {
        if (mask) throw new Error(apiText("geminiMaskUnsupported"));
        try {
            return await requestGeminiImages(requestConfig, requestPrompt, references, n, options);
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }

    // 出站前的 baseUrl 终检（与 requestGeneration 同一判据、同一位置 —— 插件/gemini 分支之后，
    // chat/useProxy/直连所有分支之前）。理由见 assertDispatchableUpstream 的注释。
    assertDispatchableUpstream(requestConfig);
    // 内置网关轨（baseUrl=/api）：gemini 图像模型的图生图**也必须绕开 chat** —— chat 请求体里
    // 没有尺寸字段，用户在面板上选的比例到这里就没了（实测就是「选 9:16 出横图」的主因之一）。
    // 服务端 openaiImageEdit 走的是上游 `/v1/images/edits`，实测该端点认像素 size。
    const isGatewayRequestEarly = /^\/api(\/|$)/i.test(requestConfig.baseUrl || "");
    if (isChatCompletionImageModel(requestConfig.model) && !useOpenaiCompatGenerationsPath(requestConfig.baseUrl, requestConfig.model, requestConfig.apiFormat) && !isGatewayRequestEarly) {
        if (mask) throw new Error(apiText("maskModelUnsupported"));
        try {
            const images = await requestChatImages(requestConfig, withSystemPrompt(requestConfig, requestPrompt), references, n, options);
            refreshGatewayUser(config, config.model || config.imageModel);
            return images;
        } catch (error) {
            throw wrapRequestError(error, () => readAxiosError(error, apiText("requestFailed")));
        }
    }

    const quality = resolveEffectiveQuality(config.quality, customSpec);
    const resolution = resolveEffectiveResolution(config, modelSelection, customSpec);
    const requestSize = resolveRequestSize(resolution, resolveEffectiveSize(config.size, customSpec));
    const background = resolveEffectiveBackground(config.background, customSpec);
    const formData = new FormData();
    formData.set("model", requestConfig.model);
    formData.set("prompt", withSystemPrompt(requestConfig, requestPrompt));
    formData.set("n", String(n));
    // 固定要 b64_json：画布直连渠道已经由本机服务端出站（见 requestEdit 下面那段），
    // 不再存在「先拿 URL、事后代取字节」那一跳，也就不需要 URL 回法与它的重试分支。
    // （gpt-image / agnes 那类渠道收到这两个字段会被判 invalid_request，所以按模型给。）
    const isGatewayRequest = /^\/api(\/|$)/i.test(requestConfig.baseUrl || "");
    const supportsFormatParams = supportsImageFormatParams(requestConfig.model);
    if (supportsFormatParams) {
        formData.set("response_format", "b64_json");
        formData.set("output_format", IMAGE_OUTPUT_FORMAT);
    }
    if (quality) {
        formData.set("quality", quality);
    }
    if (requestSize) {
        formData.set("size", requestSize);
    }
    if (background) {
        formData.set("background", background);
    }
    // 分辨率档位（1k/2k/4k）：自定义 imageSpec 优先（resolutions=null 时省略），未配保留旧特判。
    if (resolution && (customSpec || !requestConfig.model.includes("gpt-image-2-4K"))) {
        formData.set("resolution", resolution);
    }
    const referenceDataUrls = await Promise.all(references.map((image) => imageToDataUrl(image)));
    if (referenceDataUrls.some((dataUrl) => !dataUrl?.startsWith("data:image/"))) {
        throw new Error("参考图读取失败，请重新上传图片");
    }
    // 上游普遍限制单请求参考图总体积（实测常见 40MB）：按总量预算逐级降质，避免多图直接 400。
    const normalizedReferences = await normalizeReferencesWithinBudget(referenceDataUrls, 30 * 1024 * 1024);
    const files = references.map((image, index) => dataUrlToFile({ ...image, name: pngFileName(image.name, `reference-${index + 1}.png`), type: "image/png", dataUrl: normalizedReferences[index]?.dataUrl || "" }));
    files.forEach((file) => formData.append("image", file));
    let normalizedMaskUrl = "";
    if (mask) {
        const firstReference = normalizedReferences[0];
        normalizedMaskUrl = (await normalizeImageDataUrlForUpload(mask.dataUrl, firstReference ? { targetWidth: firstReference.width, targetHeight: firstReference.height } : undefined)).dataUrl;
        formData.set("mask", dataUrlToFile({ ...mask, name: pngFileName(mask.name, "mask.png"), type: "image/png", dataUrl: normalizedMaskUrl }));
    }
    // 内置网关轨（baseUrl=/api）：请求本来就打回本机服务端，顺手落盘。
    // 直连渠道的画布请求不再走到这里 —— 它们在上面已经改由本机 server 出站了。
    if (options?.persistCanvasId && isGatewayRequest) {
        formData.set("persistCanvasId", options.persistCanvasId);
    }
    /**
     * 走本机 server 代理时，参考图**优先只传 storageKey**（几十字节），让服务端自己读盘。
     *
     * 为什么关键：参考图本来就在服务端（`data/blobs/<id>`），以前却要浏览器转成 base64 塞进
     * 请求体经隧道传回来 —— 实测 1.7MB 的参考图这一趟要 **88 秒**（隧道上行 16–37KB/s），
     * 加上游出图 50–60 秒，总时长必然撞 Cloudflare 的 120 秒静默上限，用户看到 524 红字。
     * 只传 storageKey 后这一趟归零。
     *
     * 没有 storageKey 的图（刚粘贴/刚拖入、还没落库的）仍回退成 data URL —— 服务端两种都认。
     */
    const referenceRefs = references.map((image, index) => (image.storageKey ? image.storageKey : normalizedReferences[index]?.dataUrl || ""));
    const maskRef = mask ? (mask.storageKey ? mask.storageKey : normalizedMaskUrl || undefined) : undefined;
    // 直连上游的兜底路径（JSON fallback）不能带 storageKey —— 上游不认识这个字符串。
    const dataUrlRefs = normalizedReferences.map((image) => image.dataUrl);
    const dataUrlMask = normalizedMaskUrl || undefined;

    // 画布页的直连渠道或任意带蒙版的直连局部修改：改由本机 server 出站（后者确保拿到红色引导图 + 服务端区域外原图合成兜底）。
    if (shouldRouteCanvasThroughServer(requestConfig, options?.persistCanvasId) || shouldRouteMaskEditThroughServer(requestConfig, Boolean(mask))) {
        // 参考图优先只传 storageKey（服务端读盘，见上面那段：改前这一趟经隧道要 88 秒）。
        // 两种情况必须退回归一化后的 data URL：① 带蒙版 —— 蒙版是按**首张参考图归一化后的尺寸**
        // 重画的，配原图会对不上、上游直接 400；② 原图合计超预算 —— 上游有总体积硬限制。
        const sendKeys = !mask && canSendStorageKeyRefs(references, referenceDataUrls.map(getDataUrlByteSize));
        const proxyParams: ProxyImageParams = {
            prompt: requestPrompt,
            n,
            quality,
            size: requestSize,
            background,
            // ⚠️ 若自定义 imageSpec 已配，按其 resolutions 决定是否发 resolution
            resolution: resolution && (customSpec || !requestConfig.model.includes("gpt-image-2-4K")) ? resolution : undefined,
            persistCanvasId: options?.persistCanvasId,
            outputFormat: supportsFormatParams ? IMAGE_OUTPUT_FORMAT : undefined,
        };
        const referencePayload = sendKeys ? referenceRefs : dataUrlRefs;
        const maskPayload = sendKeys ? maskRef : dataUrlMask;
        // 与 generations 同一取向：先试任务化，只有「没提交成功」才退回同步长连接。
        const viaTask = await requestEditViaTask(requestConfig, proxyParams, referencePayload, maskPayload, options);
        const images = viaTask ?? (await requestEditViaProxy(requestConfig, proxyParams, referencePayload, maskPayload, options));
        refreshGatewayUser(config, config.model || config.imageModel);
        return images;
    }

    // 网关轨的图生图同样走任务化：参考图**无蒙版时只传 storageKey**（服务端读盘，浏览器零上传），
    // 带蒙版退回 multipart（蒙版按首张参考图归一化后的尺寸重画，配原图会对不上）。
    // 网关是全员默认轨：参考图若是几 MB 的原图，经隧道上传会撑爆 Cloudflare 的 120 秒静默上限（524）。
    if (shouldUseImageTask(requestConfig, options?.persistCanvasId)) {
        const gatewaySendKeys = !mask && canSendStorageKeyRefs(references, referenceDataUrls.map(getDataUrlByteSize));
        const gatewayPayload: Record<string, unknown> | FormData = gatewaySendKeys
            ? {
                  model: requestConfig.model,
                  prompt: withSystemPrompt(requestConfig, requestPrompt),
                  n,
                  ...(quality ? { quality } : {}),
                  ...(requestSize ? { size: requestSize } : {}),
                  ...(background ? { background } : {}),
                  ...(supportsFormatParams ? { output_format: IMAGE_OUTPUT_FORMAT } : {}),
                  ...(resolution && (customSpec || !requestConfig.model.includes("gpt-image-2-4K")) ? { resolution } : {}),
                  ...(options?.persistCanvasId ? { persistCanvasId: options.persistCanvasId } : {}),
                  images: referenceRefs,
              }
            : formData;
        const viaTask = await requestViaImageTask(aiApiUrl(requestConfig, "/images/edits"), gatewayPayload, options);
        if (viaTask) {
            refreshGatewayUser(config, config.model || config.imageModel);
            return viaTask;
        }
    }

    /**
     * 同步兜底的请求体：**网关轨优先也用 storageKey 轻量体**（服务端 `resolveGatewayEditInputs`
     * 读 `body.images` 并经 `resolveGatewayImage` 读盘 + 权限校验，与 multipart 等价）。
     *
     * 为什么必须这样：上面任务化提交拿不到响应时（`requestViaImageTask` 回 null）会退到这条同步路，
     * 而 multipart 那份 `formData` 带的是**整张图的 base64** —— 经隧道上行会把「上传大图」这个坑
     * 原样重演一遍（2026-11-11 抠图 12.9MB 实测 25-37KB/s）。storageKey 只几十字节，这一趟归零。
     * 带蒙版时不走轻量体：蒙版是按首张参考图归一化后的尺寸重画的，配原图会对不上、上游直接 400。
     */
    const sendKeysSync = isGatewayRequest && !mask && canSendStorageKeyRefs(references, referenceDataUrls.map(getDataUrlByteSize));
    const syncBody = (): FormData | Record<string, unknown> =>
        sendKeysSync
            ? {
                  model: requestConfig.model,
                  prompt: withSystemPrompt(requestConfig, requestPrompt),
                  n,
                  ...(quality ? { quality } : {}),
                  ...(requestSize ? { size: requestSize } : {}),
                  ...(background ? { background } : {}),
                  ...(supportsFormatParams ? { output_format: IMAGE_OUTPUT_FORMAT } : {}),
                  ...(resolution && (customSpec || !requestConfig.model.includes("gpt-image-2-4K")) ? { resolution } : {}),
                  ...(options?.persistCanvasId ? { persistCanvasId: options.persistCanvasId } : {}),
                  images: referenceRefs,
              }
            : formData;
    const postEdits = (data: FormData | Record<string, unknown>) =>
        axios.post<ImageApiResponse>(aiApiUrl(requestConfig, "/images/edits"), data, {
            headers: aiHeaders(requestConfig, data instanceof FormData ? undefined : "application/json"),
            signal: options?.signal,
        });
    try {
        const response = await postEdits(syncBody());
        const images = await finalizeImageResults(parseImagePayload(response.data), options);
        refreshGatewayUser(config, config.model || config.imageModel);
        return images;
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        // 「图已生成、字节没取回」必须原样抛出：走下面的 JSON 兜底等于把出图请求重发一次、再结一次账。
        if (error instanceof ImageDownloadError) throw error;
        // 浏览器层 CORS 拦截（请求未达上游）：自动改走本机 server 代理重试。
        if (isCorsBlocked(error)) {
            return requestEditViaProxy(
                requestConfig,
                { prompt: requestPrompt, n, quality, size: requestSize, background, resolution, persistCanvasId: options?.persistCanvasId },
                referenceRefs,
                maskRef,
                options,
            );
        }
        const message = readAxiosError(error, apiText("requestFailed"));
        if (shouldRetryImageEditAsJson(message)) {
            // JSON 兜底是**直连上游**的请求（服务端不参与），参考图必须是真实字节 ——
            // 这里不能传 storageKey，否则上游收到一个 "image:xxx" 字符串。
            return requestEditJsonFallback(
                requestConfig,
                { prompt: requestPrompt, n, quality, size: requestSize, background, resolution },
                dataUrlRefs,
                dataUrlMask,
                message,
                options,
            );
        }
        throw new Error(message);
    }
}

const EDIT_PROXY_ENDPOINT = "/api/v1/proxy/images/edits";

/** edits 的请求体，与 generations 同理只构造一份（同步与任务化共用）。参考图可以是 storageKey 或 data URL。 */
function editProxyPayload(config: AiConfig, params: ProxyImageParams, images: string[], mask: string | undefined) {
    return {
        model: config.model,
        prompt: withSystemPrompt(config, params.prompt),
        n: params.n,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        images,
        ...(mask ? { mask } : {}),
        ...(params.quality ? { quality: params.quality } : {}),
        ...(params.size ? { size: params.size } : {}),
        ...(params.background ? { background: params.background } : {}),
        // 这两条以前声明在参数里却没发出去（比例型渠道会静默丢档位、或换编码交付）
        ...(params.resolution ? { resolution: params.resolution } : {}),
        ...(params.outputFormat ? { output_format: params.outputFormat } : {}),
        ...(params.persistCanvasId ? { persistCanvasId: params.persistCanvasId } : {}),
    };
}

/** edits 的本机 server 出站代理：直连被 CORS 拦截时的兜底；参考图以 data URL 进请求体，服务端转 multipart。 */
async function requestEditViaProxy(config: AiConfig, params: ProxyImageParams, images: string[], mask: string | undefined, options?: RequestOptions) {
    const response = await axios
        .post<ImageApiResponse & { error?: { message?: string } }>(EDIT_PROXY_ENDPOINT, editProxyPayload(config, params, images, mask), {
            headers: { "Content-Type": "application/json" },
            signal: options?.signal,
        })
        .catch((error: unknown) => {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        });
    return finalizeImageResults(parseImagePayload(response.data), options);
}

/** edits 的任务化入口（与 `requestEditViaProxy` 同一份请求体）。 */
async function requestEditViaTask(config: AiConfig, params: ProxyImageParams, images: string[], mask: string | undefined, options?: RequestOptions) {
    return requestViaImageTask(EDIT_PROXY_ENDPOINT, editProxyPayload(config, params, images, mask), options);
}

function pngFileName(name: string | undefined, fallback: string) {
    const value = (name || fallback).trim();
    if (!value) return fallback;
    return value.replace(/\.[^.]+$/, "") + ".png";
}

/**
 * 参考图总量预算：上游普遍限制单请求参考图总体积（实测常见 40MB），
 * 多图生图时超预算会导致 400。先按默认规格压缩，总量仍超预算则逐级降质（缩边长 + 收紧单张体积）。
 */
async function normalizeReferencesWithinBudget(dataUrls: string[], budgetBytes: number) {
    let normalized = await Promise.all(dataUrls.map((dataUrl) => normalizeImageDataUrlForUpload(dataUrl || "")));
    const totalBytes = () => normalized.reduce((sum, item) => sum + (item.bytes || 0), 0);
    const steps = [
        { maxEdge: 2048, maxBytes: 6 * 1024 * 1024 },
        { maxEdge: 1536, maxBytes: 3 * 1024 * 1024 },
        { maxEdge: 1280, maxBytes: 2 * 1024 * 1024 },
        { maxEdge: 1024, maxBytes: 1.2 * 1024 * 1024 },
        { maxEdge: 768, maxBytes: 700 * 1024 },
    ];
    for (const step of steps) {
        if (totalBytes() <= budgetBytes) break;
        normalized = await Promise.all(dataUrls.map((dataUrl) => normalizeImageDataUrlForUpload(dataUrl || "", step)));
    }
    return normalized;
}

/** 部分兼容网关（openaiCompat 等）不收 multipart 编辑上传，改用 JSON + base64 再试一次。 */
async function requestEditJsonFallback(
    config: AiConfig,
    params: { prompt: string; n: number; quality?: string; size?: string; background?: string; resolution?: string },
    images: string[],
    mask: string | undefined,
    previousMessage: string,
    options?: RequestOptions,
) {
    try {
        const response = await axios.post<ImageApiResponse>(
            aiApiUrl(config, "/images/edits"),
            {
                model: config.model,
                prompt: withSystemPrompt(config, params.prompt),
                n: params.n,
                images,
                ...(mask ? { mask } : {}),
                ...(params.quality ? { quality: params.quality } : {}),
                ...(params.size ? { size: params.size } : {}),
                ...(params.background ? { background: params.background } : {}),
                ...(supportsImageFormatParams(config.model) ? { output_format: IMAGE_OUTPUT_FORMAT } : {}),
                input_fidelity: "high",
            },
            { headers: aiHeaders(config, "application/json"), signal: options?.signal },
        );
        return finalizeImageResults(parseImagePayload(response.data), options);
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        throw wrapRequestError(error, () => readAxiosError(error, previousMessage || "请求失败"));
    }
}

export function shouldRetryImageEditAsJson(message: string) {
    return /image upload failed|check the image|invalid image|unsupported image|图片上传|图片格式/i.test(message);
}

export async function requestImageQuestion(config: AiConfig, messages: AiTextMessage[], onDelta: (text: string) => void, options?: RequestOptions) {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.textModel);
    const script = resolveModelScript(config, config.model || config.textModel);
    if (script) {
        try {
            const answer = await runModelPlugin<string>({
                capability: "text",
                script,
                config: requestConfig,
                messages: withSystemMessage(requestConfig, messages),
                signal: options?.signal,
                onDelta,
            });
            const text = String(answer ?? "").trim() || apiText("noContent");
            if (text === apiText("noContent")) onDelta(text);
            return text;
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    try {
        if (requestConfig.apiFormat === "gemini") {
            const answer = (await requestGeminiStreamingResponse(requestConfig, toGeminiBody(requestConfig, messages), onDelta, options)).content || apiText("noContent");
            if (answer === apiText("noContent")) onDelta(answer);
            return answer;
        }
        // 带图片块时走 chat 协议：上游中转站的 /responses 认不出 Responses 的 input_image
        // 块（会被归一化成 {"type":"unknown"} 直接 400），详见 requestStreamingChatText 上方注释。
        if (isPlainChatMessages(messages) && hasImageContent(messages)) {
            const answer =
                (await requestStreamingChatText(requestConfig, { model: requestConfig.model, messages: withSystemMessage(requestConfig, messages) }, onDelta, options)).content ||
                apiText("noContent");
            if (answer === apiText("noContent")) onDelta(answer);
            return answer;
        }
        const answer = (await requestStreamingResponse(requestConfig, {
            model: requestConfig.model,
            input: toResponseInput(withSystemMessage(requestConfig, messages)),
            ...(requestConfig.reasoningEffort === "auto" ? {} : { reasoning: { effort: requestConfig.reasoningEffort } }),
        }, onDelta, options)).content || apiText("noContent");
        if (answer === apiText("noContent")) onDelta(answer);
        return answer;
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
}

export async function fetchImageModels(config: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat">) {
    try {
        if (config.apiFormat === "gemini") {
            const response = await axios.get<GeminiPayload>(geminiApiUrl({ ...defaultGeminiConfig, ...config }), { headers: geminiHeaders({ ...defaultGeminiConfig, ...config }) });
            validateGeminiPayload(response.data);
            return (response.data.models || [])
                .map((model) => model.name?.replace(/^models\//, ""))
                .filter((id): id is string => Boolean(id))
                .sort((a, b) => a.localeCompare(b));
        }
        // 远程 http(s) 渠道经本机 server 出站拉取 /models，规避浏览器 CORS
        //（中转站普遍不带 CORS 响应头）；相对路径（/mock、/api 同源网关）保持直连。
        if (/^https?:\/\//i.test(config.baseUrl.trim())) {
            const proxied = await axios.post<{ data?: Array<{ id?: string }>; error?: { message?: string } }>(
                "/api/v1/proxy/models",
                { baseUrl: config.baseUrl, apiKey: config.apiKey },
                { headers: { "Content-Type": "application/json" } },
            );
            return (proxied.data.data || [])
                .map((model) => model.id)
                .filter((id): id is string => Boolean(id))
                .sort((a, b) => a.localeCompare(b));
        }
        const response = await axios.get<{ data?: Array<{ id?: string }>; error?: { message?: string } }>(buildApiUrl(config.baseUrl, "/models"), {
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
            },
        });
        return (response.data.data || [])
            .map((model) => model.id)
            .filter((id): id is string => Boolean(id))
            .sort((a, b) => a.localeCompare(b));
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("modelReadFailed")));
    }
}

export async function fetchChannelModels(channel: ModelChannel) {
    return fetchImageModels({ baseUrl: channel.baseUrl, apiKey: channel.apiKey, apiFormat: channel.apiFormat });
}

const defaultGeminiConfig: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat" | "model" | "systemPrompt"> = {
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: "",
    apiFormat: "gemini",
    model: "",
    systemPrompt: "",
};
