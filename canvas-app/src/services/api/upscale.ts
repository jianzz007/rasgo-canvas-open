import axios from "axios";

import i18n from "@/i18n";
import { readAxiosError, resolveImageDataUrl, type ServerPersistedImage } from "./image";

const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

/**
 * 超分后端是本机 Python / ComfyUI：未拉起、冷启动中、被闲置回收后首次请求、或经隧道时边缘抖动，
 * 都会回 5xx（常见 502/503/504）。这类跟 Base URL / API Key 无关，统一按中性文案提示；
 * 4xx（鉴权、参数、业务校验）仍用服务端返回的原话或既有 httpFailed 文案，保持一字不改。
 */
function upscaleHttpErrorText(status: number, bodyMessage?: string): string {
    if (status >= 500) return apiText("serviceUnavailable");
    return bodyMessage || apiText("httpFailed", { status });
}

/** 超分模型 id（与服务端 server/upscale.js 的 MODEL_MAP / HAT_MODEL_MAP / OSEDIFF_MODEL_MAP / ADCSR_MODEL_MAP / comfy.COMFY_MODEL_MAP 对应）。 */
export type UpscaleModelId = "x4plus" | "anime" | "hat-sharper" | "hat" | "osediff" | "adcsr" | "sr-v3";

/**
 * 后端类型：
 * - ncnn    = 本机便携程序（零依赖）
 * - hat     = 保真型，常驻 Python 服务（不改文字）
 * - osediff = 生成式（扩散），常驻 Python 服务（质感更好，但会改坏文字/logo）
 * - adcsr   = OSEDiff 蒸馏版，常驻 Python 服务（质感好且文字干净）
 * - comfy   = 本地 ComfyUI 工作流（超分 V3：SeedVR2 还原 + Flux2 扩散精修），
 *             由 server/comfy.js 驱动外部 ComfyUI（会自动拉起无窗口实例）
 */
export type UpscaleBackend = "ncnn" | "hat" | "osediff" | "adcsr" | "comfy";

/**
 * 「超分 V3 · 画质重建」专属参数（其它后端忽略）。
 * 服务端会把它们注入 ComfyUI 工作流；全部可缺省，缺省时用服务端默认值。
 */
export type UpscaleExtraParams = {
    /** 细节提示词（工作流的正面提示词）。 */
    prompt?: string;
    /** 精修强度：Flux2 LoRA 的强度 0~1。越高重建越多，也越容易改坏文字/logo。 */
    loraStrength?: number;
    /**
     * 输入归一米数（MP）。工作流会先把图缩到该像素量再重建。
     * 0.3 = 原workflow取值（会把 4K 输出压成 4096×2312）；4 = 保留原始信息、尺寸精确。
     */
    megapixels?: number;
    /** 随机种子。-1 = 每次随机。 */
    seed?: number;
};

export type UpscaleParams = {
    model: UpscaleModelId;
    /** 输出长边像素。上限按模型而异，见 `maxLongEdgeForModel()`（多数后端 4096，「超分 V3」可达 8192）。 */
    targetLongEdge: number;
    /** 仅「超分 V3 · 画质重建」使用；其它后端传了也不生效。 */
    extra?: UpscaleExtraParams;
};

/** 「超分 V3 · 画质重建」参数默认值（与服务端 server/comfy.js 的 COMFY_DEFAULTS 保持一致）。 */
export const UPSCALE_V3_DEFAULT_PARAMS: Required<UpscaleExtraParams> = {
    prompt: "High definition, Add realistic details to the corrupted image, Restore high frequence details from the corrupted image, do not change the colour, clean illustration, smooth shading, soft lighting, controlled details, minimal texture, high clarity, refined edges, smooth gradients --no noise, grain, artifacts, high frequency detail, dirty texture, oversharpen, blotchy, chaotic details.",
    loraStrength: 0.7,
    megapixels: 4,
    seed: -1,
};

export const UPSCALE_MAX_LONG_EDGE = 4096;
export const UPSCALE_MIN_LONG_EDGE = 512;
/**
 * 各后端的最大长边 —— **按后端分别设上限**，不要用一个全局值：
 * - ncnn / HAT / OSEDiff / AdcSR：4096（默认上限，与改造前一致，行为不变）
 * - 「超分 V3」：6000（约 6K）。它走 ComfyUI 的分块管线，工作尺寸由 `#51 INTConstant` 直接决定；
 *   但显存 16GB 全靠动态换出硬扛，耗时随像素数近线性增长（4K ≈ 84s），所以上限刻意不放到 8K。
 *   ⚠️ 服务端 `server/comfy.js` 的 `COMFY_MAX_LONG_EDGE` 必须与这里保持一致。
 */
export const UPSCALE_V3_MAX_LONG_EDGE = 6000;

/** 取某个模型能接受的最大长边。 */
export function maxLongEdgeForModel(model: UpscaleModelId): number {
    const option = UPSCALE_MODEL_OPTIONS.find((item) => item.id === model);
    return option?.maxLongEdge ?? UPSCALE_MAX_LONG_EDGE;
}

/**
 * 超分模型清单：id + 建议用途。
 * label / hint 走 i18n，新增模型时这里加一项、两处语言包补文案即可。
 * 顺序：先把零依赖的 ncnn 放前面（永远可用），再放需要额外进程的 HAT。
 */
// 注意：key 不能叫 upscale.xxx —— canvas.editors.upscale 已被「生成放大图」占用，会与嵌套对象冲突。
export const UPSCALE_MODEL_OPTIONS: Array<{ id: UpscaleModelId; labelKey: string; hintKey: string; backend: UpscaleBackend; maxLongEdge?: number }> = [
    { id: "x4plus", labelKey: "srModelX4plus", hintKey: "srModelX4plusHint", backend: "ncnn" },
    { id: "anime", labelKey: "srModelAnime", hintKey: "srModelAnimeHint", backend: "ncnn" },
    { id: "hat-sharper", labelKey: "srModelHatSharper", hintKey: "srModelHatSharperHint", backend: "hat" },
    { id: "hat", labelKey: "srModelHat", hintKey: "srModelHatHint", backend: "hat" },
    // 生成式：质感最好，但会把文字/logo 改坏 —— 只在纯人像/质感类素材上用
    { id: "osediff", labelKey: "srModelOSEDiff", hintKey: "srModelOSEDiffHint", backend: "osediff" },
    // AdcSR：OSEDiff 的蒸馏版，**既有皮肤质感又有文字干净**——海报/肖像兼得
    { id: "adcsr", labelKey: "srModelAdcsr", hintKey: "srModelAdcsrHint", backend: "adcsr" },
    // 超分 V3：本地 ComfyUI 两段式重建（SeedVR2 保真还原 + Flux2-Klein 扩散精修）。
    // 细节最多，但最慢（2K 约 25s / 4K 约 84s），且需要本机已装 ComfyUI + 对应模型；会自动拉起。
    { id: "sr-v3", labelKey: "srModelSrV3", hintKey: "srModelSrV3Hint", backend: "comfy", maxLongEdge: UPSCALE_V3_MAX_LONG_EDGE },
];

/**
 * 暂隐藏的重超分模型（2026-12-23 用户指示）：HAT / OSEDiff 常驻约 13GB 显存、
 * 加载慢，先从选择器隐藏，**后端代码与选项表保留**，恢复时删掉对应 id 即可。
 */
export const UPSCALE_HIDDEN_MODEL_IDS = new Set(["hat", "hat-sharper", "osediff"]);

/** 超分模型选择器实际渲染的清单（隐藏项不出现，但 UPSCALE_MODEL_OPTIONS 原表保留）。 */
export const VISIBLE_UPSCALE_MODEL_OPTIONS = UPSCALE_MODEL_OPTIONS.filter(
    (item) => !UPSCALE_HIDDEN_MODEL_IDS.has(item.id),
);

const ENDPOINT = "/api/v1/images/upscale";
const ENSURE_ENDPOINT = "/api/v1/images/upscale/ensure";

/**
 * 后端预热：HAT / OSEDiff 都是独立的 Python 进程（服务端会自动拉起），
 * 在用户「选中对应模型」时就提前启动，避免点了「开始超分」才开始等几十秒。
 * ncnn 后端直接返回，不做任何请求。幂等，重复调用无副作用。
 */
export async function ensureUpscaleBackend(model: UpscaleModelId): Promise<{ started: boolean; alreadyRunning: boolean }> {
    const option = UPSCALE_MODEL_OPTIONS.find((item) => item.id === model);
    if (option?.backend !== "hat" && option?.backend !== "osediff" && option?.backend !== "adcsr" && option?.backend !== "comfy") return { started: false, alreadyRunning: true };

    let response;
    try {
        response = await axios.post(
            ENSURE_ENDPOINT,
            { model },
            { withCredentials: true, validateStatus: () => true, timeout: 300000 },
        );
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
    const payload = response.data as { ok?: boolean; error?: { message?: string }; started?: boolean; alreadyRunning?: boolean } | undefined;
    if (response.status < 200 || response.status >= 300 || !payload?.ok) {
        throw new Error(upscaleHttpErrorText(response.status, payload?.error?.message));
    }
    return { started: Boolean(payload.started), alreadyRunning: Boolean(payload.alreadyRunning) };
}

/** 把 blob URL / data URL / http URL 统一转成后端能认的 data URL 或 http URL。 */
async function resolveImageToDataUrl(url: string): Promise<string> {
    if (/^data:/i.test(url)) return url;
    if (/^https?:/i.test(url)) return url;
    if (/^blob:/i.test(url)) {
        const res = await fetch(url);
        const blob = await res.blob();
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }
    return url;
}

/**
 * 调用本机超分服务（Real-ESRGAN 本地推理）。
 * 与「放大」不同：放大是 Canvas 插值，这里是真实模型重建细节。
 * 返回结果图的 data URL。
 */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 超分产物：要么拿到字节（data URL，走浏览器回传），要么拿到**服务端已代存的引用**。
 * 引用形态与生图 persist 完全同形，所以调用方按 `serverPersisted` 分流即可。
 * 做成可判别联合是为了让「没有字节」在类型上显式 —— 空串传进 `uploadImage` 会被浏览器
 * 解析成当前页面地址，曾经就这样把节点写成过 `text/html / 1087 bytes`。
 */
export type UpscaleResult = { serverPersisted: ServerPersistedImage; dataUrl?: undefined } | { serverPersisted?: undefined; dataUrl: string };

export async function requestUpscale(image: string, params: UpscaleParams, options?: { signal?: AbortSignal; persistCanvasId?: string; prompt?: string }): Promise<UpscaleResult> {
    const resolvedImage = await resolveImageToDataUrl(image);
    const payload = {
        image: resolvedImage,
        model: params.model,
        targetLongEdge: Math.min(
            maxLongEdgeForModel(params.model),
            Math.max(UPSCALE_MIN_LONG_EDGE, Math.round(params.targetLongEdge) || UPSCALE_MAX_LONG_EDGE),
        ),
        // 只有「超分 V3」会用到；其它后端服务端直接忽略
        params: params.extra,
        // 画布页带上这两个：前者让服务端直接落盘（产物 10–20MB，经隧道回传是主要失败点），
        // 后者只用于资产面板的文件名与 fs_nodes.prompt 留痕，不影响出图。
        ...(options?.persistCanvasId ? { persistCanvasId: options.persistCanvasId } : {}),
        ...(options?.prompt ? { prompt: options.prompt } : {}),
    };

    // ⚠️ 走 Cloudflare 隧道（example.com）访问时，超过 **100 秒** 的同步 HTTP 会被 CF 掐成 524 ——
    // 活其实在本机干完了，只是响应回不来（V3 跑 6K 要 5 分钟+，必中；报错文案还会误导人去查 API Key）。
    // 所以改走「提交 → 轮询」：提交毫秒级返回 taskId，之后每 3s 查一次任务状态，全程不持有长连接。
    let taskId = "";
    let pollIntervalMs = 3000;
    try {
        const submit = await axios.post(`${ENDPOINT}/async`, payload, {
            withCredentials: true,
            signal: options?.signal,
            validateStatus: () => true,
            timeout: 0,
        });
        const submitData = submit.data as { taskId?: string; pollIntervalMs?: number; error?: { message?: string } } | undefined;
        if (submit.status < 200 || submit.status >= 300) {
            throw new Error(upscaleHttpErrorText(submit.status, submitData?.error?.message));
        }
        taskId = String(submitData?.taskId || "");
        pollIntervalMs = Number(submitData?.pollIntervalMs) || 3000;
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
    if (!taskId) throw new Error(apiText("noImageReturned"));

    // 轮询任务状态。GPU 活在服务端跑，这里只等结果。
    for (;;) {
        await sleep(pollIntervalMs);
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        let poll;
        try {
            poll = await axios.get(`${ENDPOINT}/jobs/${encodeURIComponent(taskId)}`, {
                withCredentials: true,
                signal: options?.signal,
                validateStatus: () => true,
                timeout: 30000,
            });
        } catch (error) {
            // 用户主动取消就退出；偶发网络抖动不该把整个任务判死，跳过这一拍再试
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            void error;
            continue;
        }
        const data = poll.data as
            | { status?: string; error?: { message?: string }; data?: Array<Record<string, unknown>> }
            | undefined;
        if (poll.status === 404) throw new Error(data?.error?.message || apiText("requestFailed"));
        if (poll.status < 200 || poll.status >= 300) {
            throw new Error(upscaleHttpErrorText(poll.status, data?.error?.message));
        }
        if (data?.status === "running") continue;
        if (data?.status === "error") throw new Error(data.error?.message || apiText("requestFailed"));
        // 服务端代存成功时这条结果里没有 b64_json，只有引用（nodeId/url/尺寸/mime）；
        // 代存失败则原样带着 b64_json 回来，调用方退回「浏览器上传」那条老路。
        const resolved = resolveImageDataUrl((data?.data?.[0] || {}) as Record<string, unknown>);
        if (resolved?.serverPersisted) return { serverPersisted: resolved.serverPersisted };
        if (resolved?.dataUrl) return { dataUrl: resolved.dataUrl };
        throw new Error(apiText("noImageReturned"));
    }
}
