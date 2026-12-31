import { requestImageQuestion } from "@/services/api/image";
import { isGatewayModel } from "@/services/gateway-channel";
import {
    baseModelName,
    canvasModelsByCapability,
    isGeminiProtocolModel,
    modelOptionLabel,
    modelOptionName,
    type AiConfig,
} from "@/stores/use-config-store";
import {
    buildFallbackLayerPlan,
    clampLayerCount,
    isSerialFlowModelValue,
    parseLayerPlanJson,
    type LayerSplitItem,
} from "./canvas-layer-split-core";

export {
    aspectRatioFromImageSize,
    buildFallbackLayerPlan,
    buildLayerSplitPrompt,
    buildPlaceholderLayerPlan,
    clampLayerCount,
    isSerialFlowModelValue,
    LAYER_SPLIT_COUNT_OPTIONS,
    LAYER_SPLIT_DEFAULT_COUNT,
    LAYER_SPLIT_MAX,
    LAYER_SPLIT_MIN,
    normalizeBareModelName,
    parseLayerPlanJson,
    type CanvasLayerSplitParams,
    type LayerSplitItem,
} from "./canvas-layer-split-core";

const LAYER_SPLIT_VISION_MODEL_KEY = "canvas-layer-split-vision-model";

export function readStoredLayerVisionModel(): string {
    if (typeof window === "undefined") return "";
    try {
        return window.localStorage.getItem(LAYER_SPLIT_VISION_MODEL_KEY) || "";
    } catch {
        return "";
    }
}

export function saveStoredLayerVisionModel(model: string): void {
    if (typeof window === "undefined") return;
    try {
        if (model) window.localStorage.setItem(LAYER_SPLIT_VISION_MODEL_KEY, model);
        else window.localStorage.removeItem(LAYER_SPLIT_VISION_MODEL_KEY);
    } catch {
        // 忽略存储受限
    }
}

/**
 * 为「智能分层」优先挑选最适配的生图模型：
 * 1. 首选 SR 渠道的 `gemini-nano-banana-3` / `nano-banana-3`（实测原生 4 通道 RGBA 透明 PNG + 并发快）；
 * 2. 次选 `nano3` / `banana-3`（本机 Flow，串行 + 纯色隔离底 + 服务端抠图兜底）；
 * 3. 再次选其他含 `nano-banana` / `gemini-3` 的模型；
 * 4. 兜底返回当前配置默认生图模型。
 */
export function selectLayeredPngDefaultModel(config: AiConfig): string {
    const options = canvasModelsByCapability(config, "image");
    const rank = (value: string) => {
        const v = value.toLowerCase();
        const l = modelOptionLabel(config, value).toLowerCase();
        if (v.includes("gemini-nano-banana-3") || l === "nano-banana-3") return 1;
        if (v.includes("nano-banana-3") || l.includes("nano-banana-3")) return 2;
        if (v.includes("nano3") || l === "banana-3") return 3;
        if (v.includes("nano-banana") || l.includes("nano-banana")) return 4;
        if (v.includes("gemini-3") || l.includes("gemini-3")) return 5;
        return 99;
    };
    const sorted = [...options].sort((a, b) => rank(a) - rank(b));
    if (sorted.length > 0 && rank(sorted[0]) < 99) {
        return sorted[0];
    }
    return config.imageModel || config.model || sorted[0] || "";
}

/**
 * 判断所选模型是否为本机 Flow 串行线路（`nano3` / `banana-3`）。
 */
export function isSerialFlowNanoModel(config: AiConfig, modelValue?: string): boolean {
    const target = (modelValue || config.imageModel || config.model || "").trim();
    if (!target) return false;
    const label = modelOptionLabel(config, target);
    return isSerialFlowModelValue(target, label);
}

/**
 * 代码自动分流：命中原生 Gemini 协议 + nano-banana-3 的内置网关条目时走「单次多图」快路径
 * （一次请求返回全部层）；其他渠道/模型（OpenAI 兼容、Flow 串行线路等）继续走逐层并发。
 */
export function supportsNativeMultiLayerSplit(config: AiConfig, modelValue?: string): boolean {
    const target = (modelValue || config.imageModel || config.model || "").trim();
    if (!target) return false;
    if (isSerialFlowNanoModel(config, target)) return false;
    if (!isGatewayModel(config, target)) return false;
    if (!isGeminiProtocolModel(config, target)) return false;
    const bare = baseModelName(modelOptionName(target));
    return /nano-banana-3/i.test(bare);
}

/**
 * 单次多图快路径计费档位：显式档位原样返回；auto 且请求尺寸是像素串时按
 * 原图长边档位（1500→2K，4096→4K，>4096→8K）传给服务端，与生成时 imageSize 推导同档。
 */
export function layerSplitMultiResolution(resolution: string | undefined, requestSize: string): string {
    const raw = (resolution || "auto").trim();
    if (raw.toLowerCase() !== "auto") return raw;
    const match = String(requestSize || "").trim().match(/^(\d+)\s*[x×]\s*(\d+)$/i);
    if (!match) return "1K";
    const edge = Math.max(Number(match[1]), Number(match[2]));
    if (edge > 4096) return "8K";
    if (edge > 3072) return "4K";
    if (edge > 1536) return "2K";
    return "1K";
}

/**
 * 把画布节点图片（可能是相对路径 `/api/fs/raw/<id>`、`blob:` 或超大原图 data URL）
 * 统一压缩为最长边 768px 的轻量 JPEG data URL 再发给视觉 LLM。
 * 目的：① 彻底避免上游 LLM 拿不到内网 `/api/fs/raw/...` 相对路径而 22s 报错；
 *      ② 将体积压到几十 KB，显著加快「AI 识别元素」响应速度。
 */
async function prepareVisionImageDataUrl(src: string): Promise<string> {
    if (!src) return "";
    if (typeof window === "undefined" || typeof document === "undefined") return src;
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.crossOrigin = "anonymous";
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("image load failed"));
            el.src = src;
        });
        const maxEdge = 768;
        const origW = img.naturalWidth || img.width || 1;
        const origH = img.naturalHeight || img.height || 1;
        const scale = Math.min(1, maxEdge / Math.max(origW, origH));
        const targetW = Math.max(1, Math.round(origW * scale));
        const targetH = Math.max(1, Math.round(origH * scale));
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext("2d");
        if (!ctx) return src;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        return canvas.toDataURL("image/jpeg", 0.84);
    } catch {
        return src;
    }
}

/**
 * 调用画布默认配置的视觉文本模型，按目标层数分析原图并输出从底到顶的图层与短词元素清单。
 * 未配置可用文本模型、或上游异常/解析失败时自动降级为内置模板，不阻断主流程。
 */
export async function planImageLayersWithVision(
    config: AiConfig,
    sourceUrl: string,
    count: number,
    options?: { signal?: AbortSignal; visionModel?: string },
): Promise<{ layers: LayerSplitItem[]; usedFallback: boolean; reason?: "no_model" | "request_failed" | "parse_failed" }> {
    const safeCount = clampLayerCount(count);
    const textModel = (options?.visionModel || "").trim() || config.textModel || config.model;
    const textConfig: AiConfig = { ...config, model: textModel, textModel };
    const hasUsableTextEndpoint = Boolean(
        textModel && (textConfig.apiKey || /^\/api(\/|$)/i.test(textConfig.baseUrl || "") || (textConfig.channels && textConfig.channels.length > 0)),
    );
    if (!sourceUrl || !hasUsableTextEndpoint) {
        return { layers: buildFallbackLayerPlan(safeCount), usedFallback: true, reason: "no_model" };
    }

    const visionDataUrl = await prepareVisionImageDataUrl(sourceUrl);
    if (options?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
    }

    const instruction = [
        `请仔细观察这张图片，把画面拆成 ${safeCount} 个由底到顶的独立图层（第 1 层是最底层背景，第 ${safeCount} 层是最顶层前景）。`,
        "要求：",
        `1. 严格输出恰好 ${safeCount} 个图层，覆盖画面中所有主要元素，不要遗漏也不要重复；`,
        "2. 第 1 层为完整背景（isBackground: true），其余层为透明图层（isBackground: false）；",
        "3. 每层的 name 用 2~6 个通俗中文词命名（如「背景」「中景道具」「前景主体」）；",
        "4. 每层的 elements 用 1~4 个具体简短的中文词列出该层要保留的真实画面元素（如 [\"橘猫\", \"棕白小狗\"]、[\"蓝色爪印球\", \"老鼠玩具\"]、[\"阳光客厅背景\", \"书架与窗户\"]），每个词 2~8 字，直观易懂；",
        "5. note 留空串即可。",
        '仅返回合法 JSON 数组，不要输出任何额外说明。示例：[{"index":1,"name":"背景","elements":["阳光客厅","窗帘与书架"],"note":"","isBackground":true},{"index":2,"name":"前景主体","elements":["橘猫","棕白小狗"],"note":"","isBackground":false}]',
    ].join("\n");

    try {
        const answer = await requestImageQuestion(
            textConfig,
            [
                {
                    role: "user",
                    content: [
                        { type: "text", text: instruction },
                        { type: "image_url", image_url: { url: visionDataUrl } },
                    ],
                },
            ],
            () => {},
            { signal: options?.signal },
        );
        const parsed = parseLayerPlanJson(answer, safeCount);
        if (parsed) {
            return { layers: parsed, usedFallback: false };
        }
        return { layers: buildFallbackLayerPlan(safeCount), usedFallback: true, reason: "parse_failed" };
    } catch (error) {
        if (options?.signal?.aborted) throw error;
        return { layers: buildFallbackLayerPlan(safeCount), usedFallback: true, reason: "request_failed" };
    }
}
