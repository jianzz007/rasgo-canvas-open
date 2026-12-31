import axios from "axios";

import i18n from "@/i18n";
import { readAxiosError } from "./image";
import { canSendServerImageRef } from "./image-routing";

const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

/** 抠图模型 id（与服务端 server/matting.js 的 MODEL_FILES 对应）。 */
export type MattingModelId = "lucida" | "rmbg2" | "feynobg";

export type MattingParams = {
    model: MattingModelId;
};

/**
 * 抠图模型清单：id + 建议用途。
 * label / hint 走 i18n，新增模型时这里加一项、两处语言包补文案即可。
 * 排序即下拉顺序：Lucida（默认/综合第一）、FeyNoBg（第二）、RMBG-2.0（主体明确场景）
 * 是 2026-10-25 横向实测的前三名；旧 BiRefNet 三档（general/portrait/hr）实测垫底，
 * 已随权重一起移除（要找回见 抠图效果升级评测-2026-10.md 的来源链接）。
 */
export const MATTING_MODEL_OPTIONS: Array<{ id: MattingModelId; labelKey: string; hintKey: string }> = [
    { id: "lucida", labelKey: "mattingModelLucida", hintKey: "mattingModelLucidaHint" },
    { id: "feynobg", labelKey: "mattingModelFeynobg", hintKey: "mattingModelFeynobgHint" },
    { id: "rmbg2", labelKey: "mattingModelRmbg2", hintKey: "mattingModelRmbg2Hint" },
];

const ENDPOINT = "/api/v1/images/matting";
const ENSURE_ENDPOINT = "/api/v1/images/matting/ensure";
const MODELS_ENDPOINT = "/api/v1/images/matting/models";

export type MattingModelStatus = { id: MattingModelId; ready: boolean };

/** 查模型清单与权重是否已下载（弹窗里用来置灰没下载的项）。 */
export async function fetchMattingModels(): Promise<MattingModelStatus[]> {
    const response = await axios.get(MODELS_ENDPOINT, { withCredentials: true, validateStatus: () => true, timeout: 15000 });
    const payload = response.data as { data?: Array<{ id?: string; ready?: boolean }> } | undefined;
    if (response.status < 200 || response.status >= 300 || !Array.isArray(payload?.data)) return [];
    return payload.data
        .filter((item): item is { id: string; ready?: boolean } => typeof item?.id === "string")
        .map((item) => ({ id: item.id as MattingModelId, ready: item.ready === true }));
}

/**
 * 后端预热：抠图是常驻 Python 服务（服务端会自动拉起），
 * 在用户打开弹窗时就提前启动，避免点了「开始抠图」才开始等十几秒的权重加载。
 * 幂等，重复调用无副作用。
 */
export async function ensureMattingBackend(): Promise<{ started: boolean; alreadyRunning: boolean }> {
    let response;
    try {
        response = await axios.post(ENSURE_ENDPOINT, {}, { withCredentials: true, validateStatus: () => true, timeout: 300000 });
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
    const payload = response.data as { ok?: boolean; error?: { message?: string }; started?: boolean; alreadyRunning?: boolean } | undefined;
    if (response.status < 200 || response.status >= 300 || !payload?.ok) {
        throw new Error(payload?.error?.message || (response.status >= 500 ? apiText("serviceUnavailable") : apiText("httpFailed", { status: response.status })));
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
 * 能否只发「本站文件地址」而不发整张图的 base64 —— 判据实现见 image-routing.ts 的
 * canSendServerImageRef（放那边是为了能在 node 下跑用例：本文件顶层拉 axios/i18n）。
 */
export { canSendServerImageRef };

/**
 * 调用本机抠图服务（BiRefNet 本地推理），返回带透明通道的 PNG data URL。
 *
 * ⚠️ **输出尺寸与输入完全一致** —— 抠图是交付物，服务端不会缩放（大图走分块推理）。
 * 前端也不需要再压缩：结果必须原图原格式落库（uploadImage 传 compress: false）。
 */
export async function requestMatting(image: string, params: MattingParams, options?: { signal?: AbortSignal }): Promise<string> {
    // 已落库的大图只发本站文件地址（几十字节），服务端自己读盘 —— 见 canSendServerImageRef 注释。
    // 未落库的图（刚粘贴/拖入的 blob:、data:）行为完全不变，仍走原 data URL 路径。
    const resolvedImage = canSendServerImageRef(image) ? image.trim() : await resolveImageToDataUrl(image);
    let response;
    try {
        response = await axios.post(
            ENDPOINT,
            { image: resolvedImage, model: params.model },
            {
                withCredentials: true,
                signal: options?.signal,
                validateStatus: () => true,
                // 大图分块 + 首次加载权重，几十秒级；不设 axios 侧超时（由服务端兜底）。
                timeout: 0,
            },
        );
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }

    const payload = response.data as { data?: Array<Record<string, unknown>>; error?: { message?: string } } | undefined;
    if (response.status < 200 || response.status >= 300) {
        throw new Error(payload?.error?.message || (response.status >= 500 ? apiText("serviceUnavailable") : apiText("httpFailed", { status: response.status })));
    }
    const item = payload?.data?.[0];
    if (typeof item?.b64_json === "string" && item.b64_json) {
        return `data:image/png;base64,${item.b64_json}`;
    }
    throw new Error(payload?.error?.message || apiText("noImageReturned"));
}
