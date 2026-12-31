import type { ImageModelSpec } from "@/lib/image/image-model-spec";
import type { VideoModelSpec } from "@/lib/video/video-model-spec";
import { apiGet, apiPost, apiPut } from "@/services/api/request";
import type { ModelCapability, ModelChannel } from "@/stores/use-config-store";

/** 前端渠道能力 → 服务端 provider caps（服务端的文本能力叫 llm，不是 text）。 */
const CAPS_BY_CAPABILITY: Record<ModelCapability, string[]> = {
    image: ["image"],
    video: ["video"],
    text: ["llm"],
    audio: ["audio"],
};

export type ProviderModelSyncResult = {
    /** 是否落库（true = 服务端 providers.json 已按这条渠道更新）。 */
    matched: boolean;
    /** true = 这条渠道此前不在服务端，本次新建了一个 provider。 */
    created: boolean;
    providerId?: string;
    /** empty=勾选集为空；no-key=新渠道但没有 API Key，未新建。 */
    skipped?: string;
    /** 非空 = 本次是「改地址」：既有 provider 被原地迁到新 baseUrl（没有新建）。 */
    movedFromBaseUrl?: string;
};

/**
 * 只同步「内置网关真的能调用」的渠道：绝对 http(s) 地址 + OpenAI/Gemini 协议 + 至少一个模型。
 * 相对路径渠道（内置网关自身的 /api、mock 的 /mock）与 ark 协议渠道不参与同步。
 */
export function isSyncableChannel(channel: Pick<ModelChannel, "baseUrl" | "apiFormat" | "models">) {
    return /^https?:\/\//i.test(channel.baseUrl.trim()) && (channel.apiFormat === "openai" || channel.apiFormat === "gemini") && channel.models.length > 0;
}

/**
 * 把一条渠道同步到服务端 data/providers.json —— 内置网关的模型列表就是各渠道 models 的并集，
 * 所以这一步决定了「内置网关里能看到哪些模型」。服务端按 baseUrl 匹配，匹配不到会新建 provider，
 * 因此前端加一个新渠道后不需要再手改服务端文件。
 *
 * `previousBaseUrl`（2026-11-23）：编辑渠道时改了 Base URL 要一起传原地址 —— 服务端据此
 * **迁移**既有 provider，而不是按新地址再建一条（否则水合回前端会变成两条同名渠道，
 * 且两条撞同一个渠道 id，删除按钮也会失灵）。
 */
export async function syncChannelModelsToProvider(
    channel: Pick<ModelChannel, "name" | "baseUrl" | "apiKey" | "apiFormat" | "models">,
    options?: string | { previousBaseUrl?: string; providerId?: string; createNew?: boolean },
): Promise<ProviderModelSyncResult> {
    const opts = typeof options === "string" ? { previousBaseUrl: options } : options || {};
    return apiPost<ProviderModelSyncResult>("/api/canvas/providers/sync-models", {
        providerId: opts.providerId || "",
        createNew: Boolean(opts.createNew),
        name: channel.name,
        baseUrl: channel.baseUrl,
        previousBaseUrl: opts.previousBaseUrl || "",
        apiKey: channel.apiKey,
        apiFormat: channel.apiFormat,
        protocol: channel.apiFormat === "gemini" ? "gemini" : "openai-compat",
        models: channel.models.map((model) => ({ model: model.name, caps: CAPS_BY_CAPABILITY[model.capability] || [] })),
    });
}

export type ModelLabelResult = {
    providerId: string;
    model: string;
    /** 空 = 已删除自定义名（回退模型原名）。 */
    label: string;
    /** false = 渠道或模型在服务端不存在（本次没有落盘）。 */
    matched: boolean;
};

/**
 * 管理员改内置网关模型的显示名（2026-11-14「改名入口」）。空 label = 删自定义名回退默认。
 * 服务端写 data/providers.json 的 label 字段，下一次 /api/settings 即生效（loadProviders 热读盘）。
 */
export function setProviderModelLabel(providerId: string, model: string, label: string): Promise<ModelLabelResult> {
    return apiPut<ModelLabelResult>("/api/canvas/providers/model-label", { providerId, model, label });
}

export type ModelVideoSpecResult = {
    providerId: string;
    model: string;
    videoSpec: VideoModelSpec | null;
    matched: boolean;
};

/** 管理员保存视频模型参数规格；传 null 表示清空自定义并恢复内置默认。 */
export function setProviderModelVideoSpec(providerId: string, model: string, videoSpec: VideoModelSpec | null): Promise<ModelVideoSpecResult> {
    return apiPut<ModelVideoSpecResult>("/api/canvas/providers/model-video-spec", { providerId, model, videoSpec });
}

export type ModelImageSpecResult = {
    providerId: string;
    model: string;
    imageSpec: ImageModelSpec | null;
    matched: boolean;
};

/** 管理员保存生图模型参数规格；传 null 表示清空自定义并恢复内置默认。 */
export function setProviderModelImageSpec(providerId: string, model: string, imageSpec: ImageModelSpec | null): Promise<ModelImageSpecResult> {
    return apiPut<ModelImageSpecResult>("/api/canvas/providers/model-image-spec", { providerId, model, imageSpec });
}

/** 读取内置网关模型的全局显示顺序（`providerId::模型名` 数组；空 = 未自定义，按服务端 sort）。仅 admin。 */
export async function fetchModelOrder(): Promise<string[]> {
    const data = await apiGet<{ order: string[] }>("/api/canvas/providers/model-order");
    return Array.isArray(data.order) ? data.order : [];
}

/**
 * 保存内置网关模型的全局显示顺序（管理员拖拽后调用）。服务端写 data/model-order.json，
 * 之后 /api/settings 与 /api/canvas/providers 都按它排，所有用户下次拉清单即生效。
 */
export async function setModelOrder(order: string[]): Promise<string[]> {
    const data = await apiPut<{ order: string[] }>("/api/canvas/providers/model-order", { order });
    return Array.isArray(data.order) ? data.order : [];
}

/** 读取团队级隐藏模型清单（providerId::模型名 数组；空=不隐藏）。仅 admin。 */
export async function fetchModelHidden(): Promise<string[]> {
    const data = await apiGet<{ hidden: string[] }>("/api/canvas/providers/model-hidden");
    return Array.isArray(data.hidden) ? data.hidden : [];
}

/**
 * 保存团队级隐藏模型清单（管理员在网关视图关掉模型后调用）。服务端写 data/model-hidden.json，
 * 之后 /api/settings 下发时按它过滤（hidden 标记 / 名字清单剔除），全站所有用户都看不见 —— 持久、跨端。
 */
export async function setModelHidden(hidden: string[]): Promise<string[]> {
    const data = await apiPut<{ hidden: string[] }>("/api/canvas/providers/model-hidden", { hidden });
    return Array.isArray(data.hidden) ? data.hidden : [];
}
