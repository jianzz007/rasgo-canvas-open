import axios from "axios";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { GROK_IMAGE_VIDEO_MODEL, isGrokImagineVideoModel, isGrokPreviewVideoModel, normalizeGrokPreviewModel, normalizeGrokPreviewSeconds, normalizeGrokPreviewVideoSize, normalizeGrokVideoAspectRatio, normalizeGrokVideoSize } from "@/lib/grok-video";
import { dataUrlToFile } from "@/lib/image-utils";
import { getMediaBlob, storeServerMedia, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { apiPost } from "@/services/api/request";
import { recordGenerationHistory } from "@/services/api/generation-history";
import { boolConfig, buildSeedancePromptText, isSeedanceVideoConfig, normalizeSeedanceDuration, normalizeSeedanceRatio, normalizeSeedanceResolution, seedanceVideoReferenceError, SEEDANCE_REFERENCE_LIMITS } from "@/lib/seedance-video";
import { buildMinimaxH3VideoPayload, isMinimaxH3VideoModel } from "@/lib/video/minimax-h3-video";
import { buildVendorBVideoPayload, isVendorBBaseUrl, normalizeVendorBModel } from "@/lib/video/vendorB-video";
import { buildVendorAVideoPayload, isVendorABaseUrl, normalizeVendorAModel } from "@/lib/video/vendorA-video";
import { findCustomVideoModelSpec } from "@/lib/video/video-model-spec";
import { resolvedVideoDurationSeconds } from "@/lib/video/video-model-defaults";
import { buildVendorCH3VideoPayload, isVendorCH3BaseUrl, isVendorCH3VideoModel, VENDORC_H3_PRODUCT } from "@/lib/video/vendorC-h3-video";
import { readVideoErrorMessage, readVideoStatus, readVideoTaskId, readVideoUrl, type VideoResponse } from "@/services/api/video-response";
import { isGatewayModel } from "@/services/gateway-channel";
import type { VideoTaskHandle } from "@/services/api/video-task-state";
import { isTransientPollFailure, runVideoPollLoop, TransientPollError } from "./video-poll-loop";
import { buildApiUrl, isLocalComfyVideo, modelOptionName, resolveModelRequestConfig, resolveModelScript, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { invalidateModelHealth } from "@/services/api/model-health";
import { runModelPlugin } from "./model-plugin";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

type ApiVideoResponse = VideoResponse | { code?: number; data?: VideoResponse | null; msg?: string };
type SeedanceTask = {
    id: string;
    status?: "queued" | "running" | "succeeded" | "completed" | "failed" | "cancelled" | "expired";
    error?: { code?: string; message?: string } | null;
    content?: { video_url?: string; url?: string; last_frame_url?: string } | null;
};
type ApiEnvelope<T> = T | { code?: number | string; data?: T | null; msg?: string };
type ReferenceMediaUploadResponse = { id: string; url: string; mimeType: string; bytes: number };
type RequestOptions = {
    signal?: AbortSignal;
    persistCanvasId?: string;
    onGenerationTask?: (task: VideoTaskHandle) => void;
    refVideoSeconds?: number;
    historyMeta?: { prompt?: string; model?: string; title?: string };
};
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

export type VideoGenerationResult = { blob?: Blob; url?: string; mimeType?: string; engineNote?: string; serverPersisted?: ServerPersistedMedia };
/** 服务端已把这份产物落库的引用（`fs_nodes` + `data/blobs`），拿到它就只登记、不再 PUT 回传。 */
export type ServerPersistedMedia = { serverNodeId: string; serverUrl: string; bytes: number; mimeType: string };
/** `model` 保留渠道前缀用于重新解析渠道；`requestModel` 是实际发给服务商的模型名。 */
export type VideoGenerationTask = { id: string; provider: "openai" | "seedance" | "plugin" | "local-comfy"; model: string; requestModel?: string; path?: string };
export type VideoGenerationTaskState = { status: "pending" } | { status: "completed"; result: VideoGenerationResult } | { status: "failed"; error: string };

/** Results for scripted (plugin) video models, which run their own create+poll in one shot at task creation. */
const pluginVideoResults = new Map<string, VideoGenerationResult>();

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

/**
 * 建视频任务的地址：画布页额外带上 `persistCanvasId`，服务端就在成功那一刻直接把字节落盘
 * （见 `server/aiGateway.js` 的 `persistTaskVideo`）。
 * 只有打到本机服务端的请求才带这个参数 —— 直连渠道不该收到内部字段。
 */
function videoCreateUrl(config: AiConfig, path: string, options?: RequestOptions) {
    if (String(config.baseUrl || "").toLowerCase().startsWith("/api")) {
        const query: string[] = [];
        const canvasId = options?.persistCanvasId;
        if (canvasId) query.push(`persistCanvasId=${encodeURIComponent(canvasId)}`);
        // 参考视频总时长（秒）：只给本机网关用于「参考视频 积分/秒」加价，不进上游请求体。
        const refSecs = Number(options?.refVideoSeconds);
        if (Number.isFinite(refSecs) && refSecs > 0) query.push(`refVideoSeconds=${refSecs.toFixed(3)}`);
        if (query.length) return aiApiUrl(config, `${path}?${query.join("&")}`);
    }
    return aiApiUrl(config, path);
}

/** 状态响应里的 `persisted`（服务端代存好的引用）；没有或形状不对一律当没代存。 */
function readPersistedRef(value: unknown): ServerPersistedMedia | undefined {
    const ref = value as { nodeId?: unknown; url?: unknown; bytes?: unknown; mime?: unknown } | undefined;
    if (!ref || typeof ref.nodeId !== "string" || !ref.nodeId || typeof ref.url !== "string" || !ref.url) return undefined;
    return { serverNodeId: ref.nodeId, serverUrl: ref.url, bytes: Number(ref.bytes) || 0, mimeType: typeof ref.mime === "string" && ref.mime ? ref.mime : "video/mp4" };
}

/** 同一个引用的另一条来路：服务端回字节时挂在响应头上（多条轨共用一次下载就能知道）。 */
function readPersistedRefFromHeaders(headers: unknown): ServerPersistedMedia | undefined {
    const nodeId = String((headers as Record<string, unknown> | undefined)?.["x-persisted-node"] || "");
    if (!nodeId) return undefined;
    return { serverNodeId: nodeId, serverUrl: `/api/fs/raw/${nodeId}`, bytes: 0, mimeType: "video/mp4" };
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

/** 走内置网关时后端会扣算力点并写 usage_events，生成完成后立即刷新余额并失效可用度缓存。 */
function refreshGatewayUser(remote: boolean) {
    if (remote) {
        void useUserStore.getState().hydrateUser();
        invalidateModelHealth();
    }
}

/** 网关和 xAI 官方都走 /videos/generations；其它兼容网关仍是 /videos。 */
export function videoCreatePath(config: AiConfig, model: string, remote: boolean) {
    return isGrokImagineVideoModel(model) && (remote || isXAIBaseUrl(config.baseUrl)) ? "/videos/generations" : "/videos";
}

/** 兼容网关上的 seedance / veo / omni 都收 JSON 版 /videos；官方 Sora 仍走 multipart。 */
export function isUnifiedJsonVideoModel(model: string) {
    const value = model.toLowerCase();
    if (value.includes("doubao-seedance")) return false;
    return value.includes("seedance") || value.includes("veo-") || value.includes("omni-");
}

/** Agnes 视频只接受 application/json，不支持 multipart。 */
function isAgnesVideoModel(model: string) {
    return model.toLowerCase().includes("agnes");
}

/**
 * vendorC（WeNew，ai.vendorC.com）的 H3 走**渠道级**绑定：同一个协议家族、另一套字段契约
 * （`images`/`audios`/`first_frame` vs openaiCompat 的 `image_urls`/`first_frame_image`）。
 *
 * 为什么判据要带域名：该渠道里用户完全可能把模型命名成 `minimax-h3`（或继承旧渠道的命名习惯），
 * 那种名字会被 `isMinimaxH3VideoModel` 抢走、发出对家不认的字段 → 参考图静默失效。
 * 但**不能只按域名**兜底：同一渠道上还有去字幕等非视频模型，按域名全接会把它们也拽进 H3 适配器。
 * 所以 = 「名字是 h3_video」或「域名是 vendorC 且名字属 H3 家族」。
 */
function resolveGatewayVideoAdapter(config: AiConfig, selectedModel: string): string {
    const raw = (selectedModel || "").trim();
    if (!raw) return "";
    if (raw.includes("::")) {
        const idx = raw.indexOf("::");
        const chId = raw.slice(0, idx);
        const mName = raw.slice(idx + 2);
        const ch = config.channels.find((c) => c.id === chId);
        const hit = ch?.models.find((m) => m.name === mName);
        if (hit?.videoAdapter) return hit.videoAdapter;
    }
    const bare = modelOptionName(raw);
    for (const ch of config.channels) {
        const hit = ch.models.find((m) => m.name === raw || m.name === bare);
        if (hit?.videoAdapter) return hit.videoAdapter;
    }
    return "";
}

function isVendorCH3Request(model: string, baseUrl: string) {
    if (isVendorCH3VideoModel(model)) return true;
    return isVendorCH3BaseUrl(baseUrl) && isMinimaxH3VideoModel(model);
}

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], videoReferences: ReferenceVideo[] = [], audioReferences: ReferenceAudio[] = [], options?: RequestOptions): Promise<VideoGenerationResult> {
    if (options?.persistCanvasId) {
        options = {
            ...options,
            historyMeta: options.historyMeta ?? {
                prompt,
                model: config.videoModel || config.model || "",
            },
        };
    }
    const task = await createVideoGenerationTask(config, prompt, references, videoReferences, audioReferences, options);
    // 续跑句柄就在出任务 id 的这一刻交出去，**早于**下面那一长串轮询：服务端建完任务就 `void runVideoTask()`
    // 脱离这条 HTTP 连接在后台跑，浏览器刷新/关页根本不掐它。改造前丢的从来不是服务端那一半，
    // 是前端把 id 扔了、刷新后只能把节点判成「已中断」。
    if (isResumableVideoTask(task)) options?.onGenerationTask?.(task);
    return awaitVideoTask(config, task, options);
}

/**
 * `plugin` 轨的结果只活在本页内存的 Map 里（见 `pluginVideoResults`），刷新即失，
 * 记了句柄也只能续出一个「已过期」的假错误 —— 所以不登记，节点照原样判中断。
 */
function isResumableVideoTask(task: VideoGenerationTask): task is VideoTaskHandle {
    return task.provider !== "plugin";
}

/**
 * 轮询预算按链路分档。本地 MiniMax-H3 不够快：1344×768/10 s 实测 276 秒，再叠 8001 冷启动
 * （加载 21 GB 权重 + Triton 首次编译）能到 5 分钟，15 秒档更久 → 900 × 2.5s ≈ 37 分钟。
 * 云端任务化轨（openai=统一视频/grok/minimax…）**同预算**（2026-10-27 用户拍板）：轮询是 2.5s 一次
 * 的短请求，拉长预算不碰隧道 120s 静默上限；真正的约束是「前端放弃必须晚于服务端超时」——
 * 服务端任务是 10 分钟，原来 120 × 2.5s = 5 分钟会出现「服务端还在跑、前端先报失败」
 *（15s@1080p 长任务或上游排队时踩得到）。seedance 官方任务快，单独一档。
 */
function videoPollBudget(provider: VideoGenerationTask["provider"]) {
    if (provider === "seedance") return { delayMs: 5000, maxAttempts: 360 };
    return { delayMs: 2500, maxAttempts: 900 };
}

function videoTimeoutLabel(provider: VideoGenerationTask["provider"]) {
    return provider === "seedance" ? "Seedance " : provider === "local-comfy" ? "MiniMax-H3 " : "";
}

/** 拿到任务 id 之后的那段等待：正常生成和刷新后的续跑共用这一条，两档预算与放弃条件一字一致。
 * 循环体与「网络级失败连续计数」的容错在 ./video-poll-loop（零依赖纯模块，可单测）。 */
async function awaitVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationResult> {
    const { delayMs, maxAttempts } = videoPollBudget(task.provider);
    try {
        const result = await runVideoPollLoop({
            poll: () => pollVideoGenerationTask(config, task, options),
            delayMs,
            maxAttempts,
            timeoutMessage: apiText("videoTimeout", { provider: videoTimeoutLabel(task.provider) }),
            signal: options?.signal,
            delay,
        });
        if (options?.persistCanvasId && result.serverPersisted?.serverUrl) {
            const p = result.serverPersisted;
            const hm = options.historyMeta;
            const storageKey = p.serverNodeId || undefined;
            recordGenerationHistory({
                source: "canvas",
                kind: "video",
                title: hm?.title || hm?.prompt?.slice(0, 60) || "",
                prompt: hm?.prompt || "",
                model: hm?.model || config.videoModel || config.model || "",
                url: p.serverUrl,
                storageKey,
                mimeType: p.mimeType || result.mimeType || "video/mp4",
                projectId: options.persistCanvasId,
                dedupeKey: `canvas:${options.persistCanvasId}:${storageKey || p.serverUrl}`,
            });
        }
        return result;
    } catch (error) {
        // abort = 用户点「停止」或同一节点重发。**必须通知服务端掐执行**，否则本机那条只是没人等了，
        // GPU 还在为一条不再要的片子空转（8001 是单队列，后面所有人排着）。
        if (axios.isCancel(error) || options?.signal?.aborted) void cancelVideoTask(task);
        throw error;
    }
}

/**
 * 告诉服务端「掐掉这次执行」。**只有本地轨接得到**，这是刻意的范围而不是漏：
 * 云端网关那条的活儿在**服务商**那边，我们的后台循环只是站在旁边看它 —— 掐掉自己的轮询一分钱不退，
 * 真要退得逐个调服务商自己的 cancel 接口（各家语义/鉴权都不同，本期没接，别假装有）。
 * 取消请求本身失败不改变「本页已经不再等」的事实，也不往外抛（没有可补救的句柄了）。
 */
async function cancelVideoTask(task: VideoGenerationTask) {
    if (task.provider !== "local-comfy") return;
    try {
        await axios.post(`${LOCAL_VIDEO_TASK_PATH}/${encodeURIComponent(task.id)}/cancel`, {}, { withCredentials: true, validateStatus: () => true, timeout: 30_000 });
    } catch {
        /* 服务端不可达时，那条任务会自己跑完或超时 */
    }
}

/**
 * 刷新 / 重开画布后续跑一条**已经提交**的视频（句柄来自本机映射，见 `video-task-state.ts`）。
 *
 * 只做「拿句柄回去接着问」这一件事：产物落节点、尺寸、耗时那些字段由调用方按生成分支写，
 * 这里不碰画布状态。服务端任务表只在内存，服务重启过就是 404 —— 那一拍会把服务端的原话抛出来，
 * 节点如实报错，不会假装还在跑。
 */
export async function resumeVideoGenerationTask(config: AiConfig, task: VideoTaskHandle, options?: RequestOptions): Promise<VideoGenerationResult> {
    return awaitVideoTask(config, task, options);
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], videoReferences: ReferenceVideo[] = [], audioReferences: ReferenceAudio[] = [], options?: RequestOptions): Promise<VideoGenerationTask> {
    const selectedModel = (config.model || config.videoModel).trim();
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const script = resolveModelScript(config, selectedModel);
    // 参考视频总时长（秒）：按本次带上的参考视频 durationMs 求和，随 query 传给本机网关做「参考视频 积分/秒」加价。
    const refVideoMs = videoReferences.reduce((sum, video) => sum + (Number(video.durationMs) > 0 ? Number(video.durationMs) : 0), 0);
    const taskOptions: RequestOptions | undefined = refVideoMs > 0 ? { ...options, refVideoSeconds: refVideoMs / 1000 } : options;
    if (script) return createPluginVideoTask(requestConfig, selectedModel, script, prompt, references, options);
    // 本地 MiniMax-H3（本机 ComfyUI 8001）：浏览器够不到 ComfyUI，而且这条渠道没有 apiKey，
    // 必须交给本机 server 驱动 —— 与本地生图同一个先例。**放在 assertVideoConfig 之前**，
    // 否则会因为「没填接口地址/密钥」被直接挡下（image.ts 的本地分支同理）。
    if (isLocalComfyVideo(config, selectedModel)) return createLocalComfyVideoTask(config, selectedModel, prompt, references, videoReferences, audioReferences, options);
    assertVideoConfig(requestConfig, requestConfig.model);
    const remote = isGatewayModel(config, selectedModel);
    const model = requestConfig.model;
    const isGrokVideo = isGrokImagineVideoModel(model);
    const isOpenAIVideoJson = isGrokVideo || isUnifiedJsonVideoModel(model);
    const isAgnesVideo = isAgnesVideoModel(model);
    // MiniMax-H3（new-api 统一视频轨）：判据收窄到 minimax-h3 家族（见 minimax-h3-video.ts），
    // 塞不进 isOpenAIVideoJson —— 它收顶层 seconds/resolution/size 壳，不是 seedance 的 metadata 子对象。
    const isMinimaxH3Video = isMinimaxH3VideoModel(model);
    const adapter = resolveGatewayVideoAdapter(config, selectedModel);
    // vendorC 的 H3：同一家族的**另一套**字段契约，必须排在 isMinimaxH3Video 之前判
    const isVendorCH3Video = isVendorCH3Request(model, requestConfig.baseUrl) || adapter === "vendorC-h3";
    // 坤肉AI / 大趴菜API 同时承载 seedance-*、minimax-h3、wan-3.0、grok-imagine-video-1.5 等同名模型，
    // 必须按渠道适配器标识或域名抢在 Seedance/Grok/OpenAI/H3 判据之前分派（走内置网关时 baseUrl 为 /api/v1，靠 videoAdapter 识别）。
    const isVendorAVideo = isVendorABaseUrl(requestConfig.baseUrl) || adapter === "vendorA";
    const isVendorBVideo = isVendorBBaseUrl(requestConfig.baseUrl) || adapter === "vendorB";
    if (isVendorAVideo) {
        return createVendorAVideoTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    }
    if (isVendorBVideo) {
        return createVendorBVideoTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    }
    if (isSeedanceVideoConfig(requestConfig)) {
        return createSeedanceTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    }
    // 只有统一 JSON 端点的模型收参考视频 / 音频，其余仍然只支持参考图
    //（minimax-h3 也收音频 —— 音频同步模式，但照旧不收参考视频）
    if ((videoReferences.length || audioReferences.length) && !isOpenAIVideoJson && !isMinimaxH3Video && !isVendorCH3Video && !isVendorAVideo && !isVendorBVideo) {
        throw new Error(apiText("videoReferencesUnsupported"));
    }
    if (isGrokPreviewVideoModel(model)) return createGrokPreviewVideoTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    if (isGrokVideo) return createGrokVideoTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    if (isOpenAIVideoJson) return createUnifiedVideoTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    if (isVendorCH3Video) return createVendorCH3VideoTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    if (isMinimaxH3Video) return createMinimaxH3VideoTask(requestConfig, selectedModel, remote, prompt, references, videoReferences, audioReferences, taskOptions);
    if (isAgnesVideo) return createAgnesVideoTask(requestConfig, selectedModel, prompt, references, taskOptions);
    return createOpenAIVideoTask(requestConfig, selectedModel, prompt, references, videoReferences, audioReferences, taskOptions);
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    if (task.provider === "plugin") {
        const result = pluginVideoResults.get(task.id);
        return result ? { status: "completed", result } : { status: "failed", error: apiText("pluginVideoExpired") };
    }
    if (task.provider === "local-comfy") return pollLocalComfyVideoTask(task, options);
    const requestConfig = resolveModelRequestConfig(config, task.model);
    assertVideoConfig(requestConfig, requestConfig.model);
    const remote = isGatewayModel(config, task.model);
    return task.provider === "seedance" ? pollSeedanceTask(requestConfig, task, remote, options) : pollOpenAIVideoTask(requestConfig, task, remote, options);
}

/**
 * 本地 MiniMax-H3 视频轨（服务端实现在 `server/comfyVideo.js`）。
 * 三件套形态刻意与网关 `/api/v1/videos` 一字对齐：create 拿 id → 轮询 status → 成功后回源 content。
 *
 * 为什么没有 watermark / vquality：H3 这条链没有对应能力 —— 没有水印开关，而分辨率就是那 4 个
 * 训练内档位（不存在 720p/1080p 这种概念）。把开关放上来等于给用户一个按了没用的东西，所以不给。
 * `generateAudio` 则**是真的接到底**的：模型联合出声，但 `CreateVideo.audio` 是 optional，
 * 关掉就不接音轨（服务端据此掐掉那条输入）。
 */
const LOCAL_VIDEO_TASK_PATH = "/api/canvas/video-task";
type LocalVideoTaskResponse = { id?: string; status?: string; error?: string };
type LocalVideoTaskStatus = { status?: string; video_url?: string; error?: string; engine_note?: string; persisted?: { nodeId?: string; url?: string; bytes?: number; mime?: string } };

/**
 * 首帧优先只传**节点 id**，让服务端自己读画布资产字节：经隧道把 1.7MB 参考图转 base64 传回来
 * 实测要 88 秒（AGENTS §3.7），而这条链路本来就要等几分钟 GPU。只有尚未落库的本地图才退回 data URL。
 */
/** 节点 id 提取对三类素材通用：storageKey（`kind:fsNodeId` 形态）或 `/api/fs/raw/<id>` URL。 */
function localReferenceNodeId(reference: { storageKey?: string; url?: string }) {
    const key = String(reference.storageKey || "");
    if (key.includes(":")) return key.split(":").pop() || "";
    const url = String(reference.url || "");
    return url.startsWith("/api/fs/raw/") ? url.slice("/api/fs/raw/".length).split("?")[0] : "";
}

/**
 * 把一批参考视频/音频折成服务端约定：已落库的只发 fs 节点 id（省隧道上行），否则整批发 data URL。
 * 与参考图同一顺序原则（见 localReferenceNodeId 调用处注释）：顺序即 <Video>/<Audio> 编号，
 * 混用「节点 id」与「data URL」两份列表服务端只能先读 id 再读 URL，原始顺序会碎，所以二选一。
 */
async function localMediaReferencePayload<T extends { storageKey?: string; url?: string; type?: string; name?: string }>(items: T[], readFailedMessage: string) {
    if (!items.length) return { nodeIds: [] as string[], dataUrls: [] as string[] };
    const nodeIds: string[] = [];
    let missing = false;
    items.forEach((item) => {
        const id = localReferenceNodeId(item);
        if (id) nodeIds.push(id);
        else missing = true;
    });
    if (!missing) return { nodeIds, dataUrls: [] as string[] };
    const dataUrls = await Promise.all(
        items.map(async (item) => {
            const blob = await referenceMediaBlob(item.storageKey, item.url || "");
            if (!blob) throw new Error(readFailedMessage);
            return blobToDataUrl(blob);
        }),
    );
    return { nodeIds: [] as string[], dataUrls };
}

async function createLocalComfyVideoTask(config: AiConfig, selectedModel: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const tier = config.videoTier === "balanced" || config.videoTier === "quality" ? config.videoTier : "speed";
    const refMode = config.videoRefMode === "ref" ? "ref" : "fl";
    const hasMediaRefs = videoReferences.length > 0 || audioReferences.length > 0;
    // 参考视频/音频的门禁与服务端 handleCreate 同一条（双保险），但这里提前报错能省一次素材序列化：
    // 只有 R2VA 节点收它们（fl 的首尾帧节点没有这些输入槽），且 speed 档只有 4 步 Turbo、
    // 官方口径「可能几乎贴不上参考」—— 放开了就是个按了没效果的功能（2026-10-28 用户拍板只开非 speed 档）。
    if (hasMediaRefs && tier === "speed") throw new Error("参考视频 / 参考音频只在均衡档和质量档生效（快速档贴不上参考），请切换档位或移除这些素材");
    if (hasMediaRefs && refMode !== "ref") throw new Error("参考视频 / 参考音频只在「多图参考」语义下生效，请先在设置面板把「图片参考方式」切成「多图参考」");
    const nodeIds: string[] = [];
    const missingIds: ReferenceImage[] = [];
    references.forEach((image) => {
        const id = localReferenceNodeId(image);
        if (id) nodeIds.push(id);
        else missingIds.push(image);
    });
    // 服务端按**顺序**解释参考图（第 1 张=首帧、第 2 张=尾帧），所以顺序不能碎：混用「节点 id」与
    // 「data URL」两份列表时服务端只能先读 id 再读 URL，原始顺序就丢了 → 首尾帧会静默互换。
    // 因此：全部有 id 就只发 id（省掉隧道上行，1.7MB 转 base64 实测要 88 秒）；只要有一张没落库，
    // 就整批发 data URL，宁可多传字节也不换错顺序。
    const allById = references.length > 0 && missingIds.length === 0;
    const dataUrls = allById ? [] : await Promise.all(references.map((image) => imageToDataUrl(image)));
    const videoPayload = await localMediaReferencePayload(videoReferences, "参考视频读取失败，请重新上传或确认视频还在资产库里");
    const audioPayload = await localMediaReferencePayload(audioReferences, "参考音频读取失败，请重新上传或确认音频还在资产库里");
    // "-1" = 每次随机，与超分弹窗、server/comfyGen.js 的 resolveSeed 同一约定；这里只在拿到真整数时下发。
    const seed = Math.floor(Number(config.videoSeed));
    try {
        const created = (await axios.post<LocalVideoTaskResponse>(
            LOCAL_VIDEO_TASK_PATH,
            {
                prompt,
                mode: references.length || videoReferences.length || audioReferences.length ? "i2v" : "t2v",
                // size / seconds 原样传上去，由服务端吸附到训练内 plan 与 17k+5 帧网格；
                // 超出模型上限（>15 秒）时**让服务端如实报错**，不在前端悄悄改小 —— 悄悄改小会让用户
                // 以为自己要的是 20 秒而拿到 15 秒。
                size: config.size,
                seconds: config.videoSeconds,
                // 清晰度走画布**已有**的 vquality 字段：本地引擎把它翻成 720/540/360 三个档位
                // （顶档=打分器训练尺寸，低两档是整数缩放）。别的取值一律按顶档处理。
                vquality: config.vquality,
                veda: boolConfig(config.videoVeda, true),
                // 画质/速度档位：speed（默认）= 8 步 Turbo；balanced/quality 由服务端摘 Turbo 换
                // 基线质感并强制关 Veda（打分器只训了 8 步 Turbo 分布）。取值白名单对齐服务端 VIDEO_TIERS。
                tier,
                // H3 是音视频联合模型，但这条链**能**关掉音轨（CreateVideo 的 audio 是 optional），
                // 所以如实把用户那个开关传下去 —— 不能因为「模型本来会出声」就把它吞掉。
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                // 参考图语义由界面显式选定（两张图在 fl/ref 下含义不同，不能按张数推断）。
                refMode,
                ...(Number.isFinite(seed) && seed >= 0 ? { seed } : {}),
                ...(allById ? { inputNodeIds: nodeIds } : {}),
                ...(dataUrls.length ? { references: dataUrls } : {}),
                ...(videoPayload.nodeIds.length ? { inputVideoNodeIds: videoPayload.nodeIds } : {}),
                ...(videoPayload.dataUrls.length ? { videoReferences: videoPayload.dataUrls } : {}),
                ...(audioPayload.nodeIds.length ? { inputAudioNodeIds: audioPayload.nodeIds } : {}),
                ...(audioPayload.dataUrls.length ? { audioReferences: audioPayload.dataUrls } : {}),
                ...(options?.persistCanvasId ? { canvasId: options.persistCanvasId } : {}),
            },
            { signal: options?.signal },
        )).data;
        if (!created?.id) throw new Error(created?.error || apiText("noVideoTaskId"));
        return { id: created.id, provider: "local-comfy", model: selectedModel };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

async function pollLocalComfyVideoTask(task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const state = (await axios.get<LocalVideoTaskStatus>(`${LOCAL_VIDEO_TASK_PATH}/${task.id}`, { signal: options?.signal })).data;
        // engine_note 是引擎自报的诊断（Veda 实算了多少注意力），本地轨专属；
        // 由调用方写进节点 metadata，节点信息行才拿得到「这一条到底加没加速」。
        if (state?.status === "succeeded" && state.video_url) {
            // 本地轨的产物只留在 8001 那个实例上，闲置被关掉就取不到；服务端成功那一刻已自己取回落盘，
            // 这里把引用带上，前端就只登记、不再 PUT 一份回来。
            const persisted = readPersistedRef(state.persisted);
            return { status: "completed", result: { url: state.video_url, mimeType: "video/mp4", ...(state.engine_note ? { engineNote: state.engine_note } : {}), ...(persisted ? { serverPersisted: persisted } : {}) } };
        }
        if (state?.status === "failed") return { status: "failed", error: state.error || "本地视频生成失败" };
        // canceled 是**终态**，不能留在「else ⇒ 继续等」里：否则另一个标签页点了停止之后，
        // 这一页会一直空转到轮询预算耗尽（本地轨是 900×2.5s ≈ 37 分钟）。
        if (state?.status === "canceled") return { status: "failed", error: apiText("requestCanceled") };
        return { status: "pending" };
    } catch (error) {
        // 只给本地轨打「网络级」标记：3230 是自己的服务，轮询吃 5xx/断连只可能是链路抖动
        // （外网经 Cloudflare 隧道时 520 是常客）。云端轨不打 —— 有些网关用 5xx 报任务级错误，
        // 语义分不清，当抖动白等反而拖长失败反馈。
        const message = readAxiosError(error, apiText("videoTaskQueryFailed"));
        throw isTransientPollFailure(error) ? new TransientPollError(message) : new Error(message);
    }
}

async function createPluginVideoTask(config: AiConfig, model: string, script: string, prompt: string, references: ReferenceImage[], options?: RequestOptions): Promise<VideoGenerationTask> {
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
    const refs = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const result = videoPluginResult(
        await runModelPlugin({
            capability: "video",
            script,
            config,
            prompt,
            images: refs,
            params: {
                seconds: String(resolvedVideoDurationSeconds(config.channels, model, config.videoSeconds)),
                size: normalizeVideoSize(config.size),
                resolution: normalizeVideoResolution(config.vquality),
                ratio: config.size,
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                watermark: boolConfig(config.videoWatermark, false),
            },
            signal: options?.signal,
        }),
    );
    const id = nanoid();
    pluginVideoResults.set(id, result);
    return { id, provider: "plugin", model };
}

function videoPluginResult(result: unknown): VideoGenerationResult {
    if (result instanceof Blob) return { blob: result };
    if (typeof result === "string") return { url: result, mimeType: "video/mp4" };
    if (result && typeof result === "object") {
        const record = result as Record<string, unknown>;
        if (record.blob instanceof Blob) return { blob: record.blob };
        const url = [record.url, record.video_url, record.result_url].find((value) => typeof value === "string" && value) as string | undefined;
        if (url) return { url, mimeType: "video/mp4" };
    }
    throw new Error(apiText("scriptNoVideo"));
}

export async function storeGeneratedVideo(result: VideoGenerationResult): Promise<UploadedFile> {
    // 服务端已代存 → 只登记引用，并把本机这份补进缓存，**不再 PUT 回传**。
    // 那条上行走隧道（实测 25–37KB/s，一条 2MB 的片子一分多钟），是这条链的主要失败点，
    // 而且过去失败会被静默吞掉、把节点写成服务端根本没有的空引用。
    // 尺寸/时长仍从浏览器手里这份字节读 —— 服务端没有 ffmpeg，读不出来（AGENTS §1.4）。
    if (result.serverPersisted) {
        let blob: Blob | null = result.blob || null;
        if (!blob && result.url) {
            try {
                blob = await (await fetch(result.url)).blob();
            } catch {
                blob = null; // 拿不到副本也不影响：字节在服务器上，缓存留着以后按需回填
            }
        }
        return storeServerMedia(result.serverPersisted, blob);
    }
    if (result.blob) return uploadMediaFile(result.blob, "video");
    if (result.url) {
        try {
            return await uploadMediaFile(result.url, "video");
        } catch {
            return { url: result.url, storageKey: "", bytes: 0, mimeType: result.mimeType || "video/mp4" };
        }
    }
    throw new Error(apiText("noPlayableVideo"));
}

async function createGrokPreviewVideoTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    assertGrokPreviewReferences(references, videoReferences, audioReferences);
    const model = config.model;
    const path = videoCreatePath(config, model, remote);
    const official = path === "/videos/generations";
    const requestModel = official && !remote ? normalizeGrokPreviewModel(model) : model;
    const firstFrame = official ? await resolveGrokImageUrl(config, remote, references[0]) : await imageToDataUrl(references[0]);
    if (!firstFrame || (!firstFrame.startsWith("data:image/") && !isPublicMediaUrl(firstFrame))) throw new Error("首帧图片读取失败，请重新上传图片");
    const duration = Number(normalizeGrokPreviewSeconds(config.videoSeconds, model));
    const aspectRatio = normalizeGrokVideoAspectRatio(config.size || normalizeGrokPreviewVideoSize(config.size));
    const payload = official
        ? {
              model: requestModel,
              // 网关模式由后端按渠道决定是否保留 prompt；本地直连 xAI 官方接口不发 prompt
              ...(remote && prompt.trim() ? { prompt: prompt.trim() } : {}),
              image: { url: firstFrame },
              duration,
              aspect_ratio: aspectRatio,
          }
        : {
              model,
              prompt: prompt.trim() || "animate",
              image: firstFrame,
              duration,
              seconds: String(duration),
              aspect_ratio: aspectRatio,
          };

    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error("视频接口没有返回任务 ID");
        return { id, provider: "openai", model: selectedModel, requestModel };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

async function createGrokVideoTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const model = config.model;
    const path = videoCreatePath(config, model, remote);
    if (path !== "/videos/generations") return createLegacyGrokVideoTask(config, selectedModel, prompt, references, videoReferences, audioReferences, options);
    assertGrokVideoReferences(videoReferences, audioReferences);
    const seconds = resolvedVideoDurationSeconds(config.channels, model, config.videoSeconds);
    const payload = {
        model,
        prompt: buildGrokVideoPromptText(prompt, references),
        duration: seconds,
        aspect_ratio: normalizeGrokVideoAspectRatio(config.size || normalizeGrokVideoSize(config.size)),
        resolution: normalizeGrokVideoResolution(config.vquality),
        ...(references.length ? { reference_images: await buildGrokImageReferences(config, remote, references) } : {}),
    };

    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error("视频接口没有返回任务 ID");
        return { id, provider: "openai", model: selectedModel, requestModel: model };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

async function createLegacyGrokVideoTask(config: AiConfig, selectedModel: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    assertGrokLegacyReferences(references, videoReferences, audioReferences);
    const model = config.model;
    const seconds = resolvedVideoDurationSeconds(config.channels, model, config.videoSeconds);
    const size = normalizeGrokVideoSize(config.size);
    const aspectRatio = normalizeGrokVideoAspectRatio(config.size || size);
    const resolution = normalizeVideoResolution(config.vquality);
    const videoConfig = {
        seconds,
        duration: seconds,
        size,
        aspect_ratio: aspectRatio,
        resolution,
        resolution_name: resolution,
    };
    const payload = {
        model,
        stream: false,
        messages: [{ role: "user", content: [{ type: "text", text: prompt.trim() }] }],
        duration: seconds,
        seconds,
        aspect_ratio: aspectRatio,
        size,
        video_config: videoConfig,
        metadata: { video_config: videoConfig },
    };

    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, "/videos", options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error("视频接口没有返回任务 ID");
        return { id, provider: "openai", model: selectedModel, requestModel: model };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

/** openaiCompat / new-api 风格网关把 seedance 放在 OpenAI 风格的 /videos 上，请求体是统一的 JSON。 */
async function createUnifiedVideoTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    if (videoReferences.length || audioReferences.length) {
        throw new Error("当前视频模型暂不支持参考视频或参考音频，请移除后重试或切换其他视频模型");
    }
    const model = config.model;
    const path = "/videos";
    const duration = normalizeSeedanceDuration(config.videoSeconds);
    const images = await Promise.all(references.slice(0, SEEDANCE_REFERENCE_LIMITS.images).map((image) => resolveGrokImageUrl(config, remote, image)));
    const payload = {
        model,
        prompt,
        duration: duration === -1 ? 6 : duration,
        metadata: {
            ratio: normalizeSeedanceRatio(config.size),
            resolution: normalizeSeedanceResolution(config.vquality, model),
            generate_audio: boolConfig(config.videoGenerateAudio, true),
            watermark: boolConfig(config.videoWatermark, false),
        },
        ...(images.length ? { image: images[0] } : {}),
        ...(images.length > 1 ? { images } : {}),
    };
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error("视频接口没有返回任务 ID");
        return { id, provider: "openai", model: selectedModel, requestModel: model, path };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

/**
 * MiniMax-H3（new-api 系网关的统一视频轨，openaiCompat/orbitlink 上架的就是这个形态）。
 *
 * 为什么单独成适配器而不塞进 createUnifiedVideoTask：字段层级不同 —— 它收**顶层**
 * `seconds/resolution/size/image_urls`（seedance 是 `duration + metadata{}` 子对象），值域也自有一套
 * （秒 1–15、分辨率 480p/768p/1080p 且 1080p 仅参考图模式、画幅 16:9/9:16/1:1、模式边界越界一律 400）。
 * 全部值域规则与 payload 组装在 `lib/video/minimax-h3-video.ts`（纯函数、可单测），这里只做素材解析与提交。
 *
 * ⚠️ 参考图必须走**公网地址**（resolveAgnesImageUrl：本站签名公开链接或图床），不能走
 * uploadReferenceMedia 的 /api/fs/raw —— 那在登录墙+属主校验后面，上游服务器回源拉图会被
 * 401 挡住，任务直接 502（2026-10-27 真机踩过；与其说 502 不如说上游拉不到图）。
 * seconds 传输类型是字符串（Go 结构体），见 minimax-h3-video.ts 的注释。
 */
async function createMinimaxH3VideoTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    if (videoReferences.length) throw new Error("当前模型不支持参考视频，请移除后重试");
    if (audioReferences.length > 1) throw new Error("音频同步模式只支持一段参考音频");
    const model = config.model;
    const imageUrls = await Promise.all(references.map((image) => resolveAgnesImageUrl(image)));
    let audioUrl = "";
    if (audioReferences.length) {
        audioUrl = await resolveSeedanceAudioUrl(remote, audioReferences[0]);
        if (audioUrl.startsWith("data:") || audioUrl.includes("/api/fs/raw/")) {
            throw new Error("参考音频需要可公开访问的链接，请改用公开链接后重试");
        }
    }
    const payload = buildMinimaxH3VideoPayload({
        model,
        prompt,
        secondsValue: config.videoSeconds || "",
        vquality: config.vquality || "",
        size: config.size || "",
        imageUrls,
        audioUrl,
        refMode: config.videoRefMode,
    });
    const path = "/videos";
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error(apiText("noVideoTaskId"));
        return { id, provider: "openai", model: selectedModel, requestModel: model, path };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

/**
 * vendorC（WeNew）H3 轨道。字段契约与值域全部在 `lib/video/vendorC-h3-video.ts`（纯函数、可单测），
 * 这里只做素材解析与提交 —— 与 openaiCompat 那条 `createMinimaxH3VideoTask` 的分工一字不差，
 * 区别只在「发的字段名/值域不同」，所以两条轨并列存在、互不改写。
 *
 * 路径用 `/videos`：本站的 `/v1/videos`（Sora 格式）、`/v1/video/generations`（单数，规范路径）、
 * `/v1/videos/generations`（复数别名）三者的**参数与返回完全一致**（文档明写），
 * 而内置网关只挂了 `/api/v1/videos[|/generations]` 两个入口 —— 挑 `/videos` 才能直连和走网关都通。
 *
 * ⚠️ 参考图仍必须走**公网地址**（resolveAgnesImageUrl）：虽然本站 JSON 体也收 data URI，
 * 但 16 MiB 上限在那儿摆着，9 张参考图很容易顶破；公网 URL 没有这个隐患。
 */
async function createVendorCH3VideoTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const [imageUrls, videoUrls, audioUrls] = await Promise.all([
        Promise.all(references.map((image) => resolveAgnesImageUrl(image))),
        Promise.all(videoReferences.map((video) => resolveSeedanceVideoUrl(remote, video))),
        Promise.all(audioReferences.map((audio) => resolveSeedanceAudioUrl(remote, audio))),
    ]);
    for (const url of [...videoUrls, ...audioUrls]) {
        if (url.startsWith("data:") || url.includes("/api/fs/raw/")) {
            throw new Error("参考视频/音频需要可公开访问的链接，请改用公开链接后重试");
        }
    }
    const audioDurationsSec = audioReferences.map((a) => (Number(a.durationMs) > 0 ? Number(a.durationMs) / 1000 : NaN)).filter((n) => Number.isFinite(n));
    const videoDurationsSec = videoReferences.map((v) => (Number(v.durationMs) > 0 ? Number(v.durationMs) / 1000 : NaN)).filter((n) => Number.isFinite(n));
    const customSpec = findCustomVideoModelSpec(config.channels, selectedModel);
    const seedNum = Number(config.videoSeed);
    const allowSeed = !customSpec || Boolean(customSpec.advanced?.seed);
    const allowMartialArts = !customSpec || Boolean(customSpec.advanced?.martialArts);
    const allowMotionSpeed = !customSpec || Boolean(customSpec.advanced?.motionSpeed);
    const payload = buildVendorCH3VideoPayload({
        prompt,
        secondsValue: config.videoSeconds || "",
        vquality: config.vquality || "",
        size: config.size || "",
        imageUrls,
        videoUrls,
        audioUrls,
        audioDurationsSec: audioDurationsSec.length ? audioDurationsSec : undefined,
        videoDurationsSec: videoDurationsSec.length ? videoDurationsSec : undefined,
        refMode: config.videoRefMode || customSpec?.refs?.defaultRefMode,
        seed: allowSeed && Number.isInteger(seedNum) && seedNum >= 0 ? seedNum : undefined,
        martialArts: allowMartialArts && config.videoMartialArts === "true",
        motionSpeed: allowMotionSpeed ? Number(config.videoMotionSpeed) : undefined,
        specOverride: customSpec,
    });
    // 走内置网关时保留带（ref）的 model 路由值，让服务端按指定线路精确路由；直连仍发上游裸名。
    if (remote && config.model) payload.model = config.model;
    const path = "/videos";
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error(apiText("noVideoTaskId"));
        // requestModel 统一记成上游唯一 ID `h3_video`：轮询时（走网关才带 model 参数）要的正是它，
        // 也是 `pollOpenAIVideoTask` 判断「这条链没有 /content」的依据。
        return { id, provider: "openai", model: selectedModel, requestModel: VENDORC_H3_PRODUCT, path };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

/** 坤肉AI 视频渠道：POST /v1/videos，轮询 GET /v1/videos/{id}。 */
async function createVendorAVideoTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const [imageUrls, videoUrls, audioUrls] = await Promise.all([
        Promise.all(references.map((image) => resolveAgnesImageUrl(image))),
        Promise.all(videoReferences.map((video) => resolveSeedanceVideoUrl(remote, video))),
        Promise.all(audioReferences.map((audio) => resolveSeedanceAudioUrl(remote, audio))),
    ]);
    const bareModel = normalizeVendorAModel(config.model || selectedModel);
    const customSpec = findCustomVideoModelSpec(config.channels, selectedModel);
    const audioDurationsSec = audioReferences.map((a) => (Number(a.durationMs) > 0 ? Number(a.durationMs) / 1000 : NaN)).filter((n) => Number.isFinite(n));
    const videoDurationsSec = videoReferences.map((v) => (Number(v.durationMs) > 0 ? Number(v.durationMs) / 1000 : NaN)).filter((n) => Number.isFinite(n));
    const payload = buildVendorAVideoPayload({
        model: bareModel,
        prompt,
        secondsValue: config.videoSeconds || "",
        vquality: config.vquality || "",
        size: config.size || "",
        imageUrls,
        videoUrls,
        audioUrls,
        audioDurationsSec: audioDurationsSec.length ? audioDurationsSec : undefined,
        videoDurationsSec: videoDurationsSec.length ? videoDurationsSec : undefined,
        refMode: config.videoRefMode || customSpec?.refs?.defaultRefMode,
        generateAudio: boolConfig(config.videoGenerateAudio, customSpec?.generateAudio?.default ?? true),
        specOverride: customSpec,
    });
    // 走内置网关时保留带（ref）的 model 路由值，防止多线路同名模型串线。
    const routeModel = remote && config.model ? config.model : bareModel;
    payload.model = routeModel;
    const path = "/videos";
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error(apiText("noVideoTaskId"));
        return { id, provider: "openai", model: selectedModel, requestModel: routeModel, path };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

/** 大趴菜API 视频渠道：POST /v1/videos（仅 HTTPS 公网素材、无幂等键勿盲目重试），完成后经 /content 下载。 */
async function createVendorBVideoTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const [imageUrls, videoUrls, audioUrls] = await Promise.all([
        Promise.all(references.map((image) => resolveAgnesImageUrl(image))),
        Promise.all(videoReferences.map((video) => resolveSeedanceVideoUrl(remote, video))),
        Promise.all(audioReferences.map((audio) => resolveSeedanceAudioUrl(remote, audio))),
    ]);
    const bareModel = normalizeVendorBModel(config.model || selectedModel);
    const customSpec = findCustomVideoModelSpec(config.channels, selectedModel);
    const audioDurationsSec = audioReferences.map((a) => (Number(a.durationMs) > 0 ? Number(a.durationMs) / 1000 : NaN)).filter((n) => Number.isFinite(n));
    const videoDurationsSec = videoReferences.map((v) => (Number(v.durationMs) > 0 ? Number(v.durationMs) / 1000 : NaN)).filter((n) => Number.isFinite(n));
    const payload = buildVendorBVideoPayload({
        model: bareModel,
        prompt,
        secondsValue: config.videoSeconds || "",
        vquality: config.vquality || "",
        size: config.size || "",
        imageUrls,
        videoUrls,
        audioUrls,
        audioDurationsSec: audioDurationsSec.length ? audioDurationsSec : undefined,
        videoDurationsSec: videoDurationsSec.length ? videoDurationsSec : undefined,
        refMode: config.videoRefMode || customSpec?.refs?.defaultRefMode,
        specOverride: customSpec,
    });
    const routeModel = remote && config.model ? config.model : bareModel;
    payload.model = routeModel;
    const path = "/videos";
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error(apiText("noVideoTaskId"));
        return { id, provider: "openai", model: selectedModel, requestModel: routeModel, path };
    } catch (error) {
        throw new Error(readAxiosError(error, "视频任务创建失败"));
    }
}

/** Agnes Video V2.0：仅接受 application/json，image 字段为图片 URL（优先公网 URL，否则传 base64 data URL）。
 *  注意：聚合中转网关对参数做白名单，被拒字段会逐个报错（措辞见 matchForbiddenField，
 *  已先后遇到 width/height、num_frames、frame_rate）。故这里对 400/422 的此类报错做
 *  自适应降级：解析被拒字段名，从 payload 剔除后重试，直到网关放行或没有可剔除的字段。 */
async function createAgnesVideoTask(config: AiConfig, selectedModel: string, prompt: string, references: ReferenceImage[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const model = config.model;
    const path = "/videos";
    const image = references[0] ? await resolveAgnesImageUrl(references[0]) : undefined;
    const payload: Record<string, unknown> = {
        model,
        prompt,
        ...(image ? { image } : {}),
        num_frames: resolveAgnesNumFrames(config.videoSeconds),
        frame_rate: 24,
    };
    for (let attempt = 0; ; attempt += 1) {
        try {
            const created = unwrapVideoResponse(
                (
                    await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), payload, {
                        headers: aiHeaders(config, "application/json"),
                        signal: options?.signal,
                    })
                ).data,
            );
            const id = readVideoTaskId(created);
            if (!id) throw new Error("视频接口没有返回任务 ID");
            return { id, provider: "openai", model: selectedModel, requestModel: model, path };
        } catch (error) {
            const field = attempt < 4 ? matchForbiddenField(error) : null;
            if (!field || !(field in payload)) throw new Error(readAxiosError(error, "视频任务创建失败"));
            delete payload[field];
        }
    }
}

/** 识别聚合网关的字段白名单报错，返回被拒字段名。上游措辞不统一、还会按请求方
 *  Accept-Language 本地化（agnes 实测四种："X is a forbidden field" /
 *  "X is not an allowed request field" / "X 是禁止字段" / "X 不是允许的请求字段"），
 *  与服务端 forbiddenVideoField（aiGateway.js）保持同型；加变体时两处同改。 */
function matchForbiddenField(error: unknown) {
    if (!axios.isAxiosError(error)) return null;
    const status = error.response?.status;
    if (status !== 400 && status !== 422) return null;
    const message = errorResponseMessage(error.response?.data);
    return (
        message.match(/([A-Za-z_]\w*)\s+is a forbidden field/i)?.[1] ||
        message.match(/([A-Za-z_]\w*)\s+is not an allowed (?:request )?field/i)?.[1] ||
        message.match(/([A-Za-z_]\w*)\s+是禁止字段/)?.[1] ||
        message.match(/([A-Za-z_]\w*)\s+不是允许的(?:请求)?字段/)?.[1] ||
        message.match(/([A-Za-z_]\w*)\s+不是被允许的(?:请求)?字段/)?.[1] ||
        null
    );
}

/** 环回/私网主机：上游服务器回源拉不到的地址（测试实例 127.0.0.1:3330、局域网部署等）。 */
function isHostUnreachableFromUpstream(hostname: string) {
    const h = String(hostname || "").toLowerCase();
    if (h === "localhost" || h === "::1" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
    if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    return false;
}

/** vendorC JSON 体收 data URI 的上限（16 MiB，见 createVendorCH3VideoTask 注释）。 */
const DATA_URI_LIMIT_BYTES = 16 * 1024 * 1024;

/** data URI 化并做 16MiB 上限校验；超限给可行动的报错而不是让上游 400。 */
async function referenceDataUrlWithinLimit(image: ReferenceImage) {
    const dataUrl = await imageToDataUrl(image);
    if (!dataUrl?.startsWith("data:image/")) throw new Error("参考图读取失败，请换一张图片或重新上传");
    const comma = dataUrl.indexOf(",");
    const bytes = comma >= 0 ? Math.floor((dataUrl.length - comma - 1) * 3 / 4) : dataUrl.length;
    if (bytes > DATA_URI_LIMIT_BYTES) {
        throw new Error(`参考图约 ${Math.round(bytes / 1024 / 1024)}MB，超过 16MB 大小上限；请换更小的图片后重试`);
    }
    return dataUrl;
}

/** 参考图公网地址解析（2026-11-20 起）：
 *  ① 已落库节点 → 服务端签名公开链接（平台自建图源，POST /api/fs/public-link 换相对 path，
 *     用页面 origin 拼绝对地址——正式版页面 origin 即公网域名）；
 *  ② 签出来的地址是环回/私网（测试实例、局域网）→ 上游回源拉不到，直接转 data URI（≤16MiB）；
 *  ③ 未落库素材、旧服务端（无签发端点）或密钥未配置 → 回退原第三方图床链。 */
async function resolveAgnesImageUrl(image: ReferenceImage) {
    const direct = image.url || image.dataUrl;
    if (direct && /^https?:\/\//i.test(direct)) return direct;
    const nodeId = localReferenceNodeId(image);
    if (nodeId) {
        try {
            const link = await apiPost<{ path: string }>("/api/fs/public-link", { id: nodeId });
            if (link?.path) {
                const absolute = `${window.location.origin}${link.path}`;
                if (!isHostUnreachableFromUpstream(new URL(absolute).hostname)) return absolute;
                return await referenceDataUrlWithinLimit(image);
            }
        } catch { /* 端点不存在（旧服务端）/ 密钥未配置（503）→ 走旧链 */ }
    }
    const dataUrl = await imageToDataUrl(image);
    if (!dataUrl?.startsWith("data:image/")) throw new Error("参考图读取失败，请换一张图片或重新上传");
    try {
        const result = await apiPost<{ url: string }>("/api/image-host", { dataUrl });
        if (result?.url) return result.url;
        throw new Error("图床未返回 URL");
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new Error(`参考图公网地址获取失败：${msg}`);
    }
}

/** 按宽高比 + 分辨率档位算出 width/height，Agnes 会自动归一到 480p/720p/1080p。
 *  归一化规则与 UI 的 normalizeVideoSizeValue 保持一致：未知比例默认按横屏 16:9 处理。 */
function resolveAgnesDimensions(size: string, quality: string) {
    const raw = (size || "").trim();
    const pixel = raw.match(/^(\d+)x(\d+)$/);
    if (pixel) {
        return { width: Number(pixel[1]), height: Number(pixel[2]) };
    }
    // 与 video-settings-panel 的 normalizeVideoSizeValue 对齐
    const normalized = ["9:16", "2:3", "3:4"].includes(raw) ? "720x1280" : "1280x720";
    const m = normalized.match(/^(\d+)x(\d+)$/);
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
    return { width: 1280, height: 720 };
}

/** seconds = num_frames / frame_rate；num_frames 须为 8n+1 且 ≤ 441。 */
function resolveAgnesNumFrames(secondsValue: string) {
    const seconds = Math.max(1, Math.min(18, Math.floor(Number(secondsValue) || 6)));
    const raw = Math.round(seconds * 24);
    let frames = Math.round((raw - 1) / 8) * 8 + 1;
    if (frames < 1) frames = 1;
    if (frames > 441) frames = 441;
    return frames;
}

async function createOpenAIVideoTask(config: AiConfig, selectedModel: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    const model = config.model;
    const path = "/videos";
    const body = new FormData();
    body.append("model", model);
    body.append("prompt", prompt);
    body.append("seconds", String(resolvedVideoDurationSeconds(config.channels, model, config.videoSeconds)));
    if (normalizeVideoSize(config.size)) body.append("size", normalizeVideoSize(config.size)!);
    body.append("resolution_name", normalizeVideoResolution(config.vquality));
    body.append("preset", "normal");
    const files = await Promise.all(references.slice(0, 7).map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
    files.forEach((file) => body.append("input_reference[]", file));
    const videoFiles = await Promise.all(videoReferences.slice(0, SEEDANCE_REFERENCE_LIMITS.videos).map(referenceVideoToFile));
    videoFiles.forEach((file) => body.append("input_reference[]", file));
    const audioFiles = await Promise.all(audioReferences.slice(0, SEEDANCE_REFERENCE_LIMITS.audios).map(referenceAudioToFile));
    audioFiles.forEach((file) => body.append("input_reference[]", file));
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(videoCreateUrl(config, path, options), body, { headers: aiHeaders(config), signal: options?.signal })).data);
        const id = readVideoTaskId(created);
        if (!id) throw new Error(apiText("noVideoTaskId"));
        return { id, provider: "openai", model: selectedModel, requestModel: model, path };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

async function referenceVideoToFile(video: ReferenceVideo) {
    const blob = await referenceMediaBlob(video.storageKey, video.url);
    if (!blob) throw new Error("参考视频读取失败，请重新上传或使用公网视频 URL");
    return new File([blob], video.name || "reference-video.mp4", { type: video.type || blob.type || "video/mp4" });
}

async function referenceAudioToFile(audio: ReferenceAudio) {
    const blob = await referenceMediaBlob(audio.storageKey, audio.url);
    if (!blob) throw new Error("参考音频读取失败，请重新上传或使用公网音频 URL");
    return new File([blob], audio.name || "reference-audio.mp3", { type: audio.type || blob.type || "audio/mpeg" });
}

async function referenceMediaBlob(storageKey: string | undefined, url: string) {
    if (storageKey) {
        const stored = await getMediaBlob(storageKey);
        if (stored) return stored;
    }
    if (!url || url.startsWith("asset://")) return null;
    try {
        return await (await fetch(url)).blob();
    } catch {
        return null;
    }
}

async function resolveGrokImageUrl(config: AiConfig, remote: boolean, image: ReferenceImage) {
    const directUrl = image.url || image.dataUrl;
    if (isPublicMediaUrl(directUrl)) return directUrl;
    const dataUrl = await imageToDataUrl(image);
    if (!dataUrl?.startsWith("data:image/")) throw new Error("参考图读取失败，请换一张图片或重新上传");
    if (remote) return uploadReferenceMedia(dataUrlToFile({ ...image, dataUrl }));
    return dataUrl;
}

async function buildGrokImageReferences(config: AiConfig, remote: boolean, references: ReferenceImage[]) {
    return Promise.all(references.slice(0, 4).map((image) => resolveGrokImageUrl(config, remote, image)));
}

async function pollOpenAIVideoTask(config: AiConfig, task: VideoGenerationTask, remote: boolean, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    const path = task.path || "/videos";
    const params = remote && task.requestModel ? { model: task.requestModel } : undefined;
    try {
        const video = unwrapVideoResponse((await axios.get<ApiVideoResponse>(aiApiUrl(config, `${path}/${task.id}`), { headers: aiHeaders(config), params, signal: options?.signal })).data);
        const status = readVideoStatus(video);
        const errorMessage = readVideoErrorMessage(video);
        if (isFailedVideoStatus(status) || (errorMessage && !isCompletedVideoStatus(status))) {
            return { status: "failed", error: errorMessage || (status === "expired" ? "视频生成任务已过期" : "视频生成失败") };
        }
        const videoUrl = readVideoUrl(video);
        // 服务端在成功那一刻就把这份字节落到本机 `data/blobs` 时，状态响应会带 `persisted`。
        // 拿到它，前端只登记引用、不再把原片 PUT 回去（那条上行走隧道，是这条链的主要失败点；
        // 两边各存一份还会在资产面板里留下重复的片子）。
        const persisted = readPersistedRef((video as { persisted?: unknown }).persisted);
        if (videoUrl && (!status || isCompletedVideoStatus(status))) {
            refreshGatewayUser(remote);
            const result = await videoResultFromUrl(videoUrl, config, remote, task, options);
            return { status: "completed", result: { ...result, serverPersisted: result.serverPersisted || persisted } };
        }
        if (isCompletedVideoStatus(status)) {
            // vendorC 明确不提供 `/v1/videos/{id}/content`（实测 404 Endpoint not found）。走到这里说明
            // 任务已完成却没回直链 —— 多半是超过文件保留期了。如实报错，不去撞一个必然 404 的地址。
            if (isVendorCH3VideoModel(task.requestModel || "")) {
                return { status: "failed", error: "任务已完成，但视频地址已失效，请重新生成" };
            }
            const content = await axios.get<Blob>(aiApiUrl(config, `${path}/${task.id}/content`), { headers: aiHeaders(config), params, responseType: "blob", signal: options?.signal });
            await assertVideoBlob(content.data);
            refreshGatewayUser(remote);
            return { status: "completed", result: { blob: content.data, serverPersisted: readPersistedRefFromHeaders(content.headers) || persisted } };
        }
        return { status: "pending" };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

async function createSeedanceTask(config: AiConfig, selectedModel: string, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoGenerationTask> {
    if (audioReferences.length && !references.length && !videoReferences.length) {
        throw new Error(apiText("seedanceAudioRequiresVisual"));
    }
    assertSeedanceVideoReferences(videoReferences);
    assertSeedanceAudioReferences(audioReferences);
    const model = config.model;
    const content = await buildSeedanceContent(config, remote, prompt, references, videoReferences, audioReferences);
    if (!content.length) throw new Error(apiText("videoPromptRequired"));
    const payload = {
        model,
        content,
        ratio: normalizeSeedanceRatio(config.size),
        resolution: normalizeSeedanceResolution(config.vquality, model),
        duration: normalizeSeedanceDuration(config.videoSeconds),
        generate_audio: boolConfig(config.videoGenerateAudio, true),
        watermark: boolConfig(config.videoWatermark, false),
    };

    try {
        const created = unwrapSeedanceTask((await axios.post<ApiEnvelope<SeedanceTask>>(seedanceApiUrl(config, remote), payload, { headers: aiHeaders(config, "application/json"), signal: options?.signal })).data);
        const id = created.id || readVideoTaskId(created as unknown as VideoResponse);
        if (!id) throw new Error(apiText("seedanceNoTaskId"));
        return { id, provider: "seedance", model: selectedModel, requestModel: model };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("seedanceTaskCreateFailed")));
    }
}

async function pollSeedanceTask(config: AiConfig, task: VideoGenerationTask, remote: boolean, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    const params = remote && task.requestModel ? { model: task.requestModel } : undefined;
    try {
        const state = unwrapSeedanceTask((await axios.get<ApiEnvelope<SeedanceTask>>(seedanceApiUrl(config, remote, task.id), { headers: aiHeaders(config), params, signal: options?.signal })).data);
        const raw = state as unknown as VideoResponse;
        const status = String(state.status || readVideoStatus(raw)).toLowerCase();
        if (isCompletedVideoStatus(status)) {
            const url = state.content?.video_url || state.content?.url || readVideoUrl(raw);
            if (!url) return { status: "failed", error: apiText("seedanceNoVideoUrl") };
            refreshGatewayUser(remote);
            return { status: "completed", result: await videoResultFromUrl(url, config, remote, task, options) };
        }
        if (isFailedVideoStatus(status))
            return { status: "failed", error: readApiErrorMessage(state.error?.message) || readVideoErrorMessage(raw) || apiText(status === "expired" ? "seedanceVideoTimeout" : "seedanceVideoFailed") };
        return { status: "pending" };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("seedanceTaskQueryFailed")));
    }
}

function assertSeedanceVideoReferences(videoReferences: ReferenceVideo[]) {
    const error = seedanceVideoReferenceError(videoReferences);
    if (error) throw new Error(error);
    let total = 0;
    for (const video of videoReferences) {
        if (!video.durationMs) continue;
        if (video.durationMs < 2000 || video.durationMs > 15000) throw new Error(apiText("seedanceVideoDuration"));
        total += video.durationMs;
    }
    if (total > 15000) throw new Error(apiText("seedanceVideoTotalDuration"));
}

function assertSeedanceAudioReferences(audioReferences: ReferenceAudio[]) {
    let total = 0;
    for (const audio of audioReferences) {
        if (!audio.durationMs) continue;
        if (audio.durationMs < 2000 || audio.durationMs > 15000) throw new Error(apiText("seedanceAudioDuration"));
        total += audio.durationMs;
    }
    if (total > 15000) throw new Error(apiText("seedanceAudioTotalDuration"));
}

/** 网关暴露的是 OpenAI 风格的 /videos；火山方舟原生接口是 /contents/generations/tasks。 */
function seedanceApiUrl(config: AiConfig, remote: boolean, taskId?: string) {
    if (remote) return buildApiUrl(config.baseUrl, `/videos${taskId ? `/${encodeURIComponent(taskId)}` : ""}`);
    return buildApiUrl(config.baseUrl, `/contents/generations/tasks${taskId ? `/${encodeURIComponent(taskId)}` : ""}`);
}

async function buildSeedanceContent(config: AiConfig, remote: boolean, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[]) {
    const content: Array<Record<string, unknown>> = [];
    const text = buildSeedancePromptText(prompt, references, videoReferences, audioReferences);
    if (text) content.push({ type: "text", text });
    for (const image of references.slice(0, SEEDANCE_REFERENCE_LIMITS.images)) {
        content.push({ type: "image_url", image_url: { url: await resolveSeedanceImageUrl(config, remote, image) }, role: "reference_image" });
    }
    for (const video of videoReferences.slice(0, SEEDANCE_REFERENCE_LIMITS.videos)) {
        content.push({ type: "video_url", video_url: { url: await resolveSeedanceVideoUrl(remote, video) }, role: "reference_video" });
    }
    for (const audio of audioReferences.slice(0, SEEDANCE_REFERENCE_LIMITS.audios)) {
        content.push({ type: "audio_url", audio_url: { url: await resolveSeedanceAudioUrl(remote, audio) }, role: "reference_audio" });
    }
    return content;
}

async function resolveSeedanceImageUrl(config: AiConfig, remote: boolean, image: ReferenceImage) {
    const directUrl = image.url || image.dataUrl;
    if (isPublicMediaUrl(directUrl) || directUrl.startsWith("asset://")) return directUrl;
    const dataUrl = await imageToDataUrl(image);
    if (!dataUrl) throw new Error(apiText("referenceImageReadFailed"));
    if (remote) return uploadReferenceMedia(dataUrlToFile({ ...image, dataUrl }));
    return dataUrl;
}

async function resolveSeedanceVideoUrl(remote: boolean, video: ReferenceVideo) {
    if (isPublicMediaUrl(video.url) || video.url.startsWith("asset://")) return video.url;
    let blob: Blob | null = null;
    if (video.storageKey) blob = await getMediaBlob(video.storageKey);
    if (!blob && video.url?.startsWith("blob:")) blob = await (await fetch(video.url)).blob();
    if (!blob) throw new Error(apiText("invalidReferenceVideo"));
    const file = new File([blob], video.name || "reference-video.mp4", { type: video.type || blob.type || "video/mp4" });
    return remote ? uploadReferenceMedia(file) : blobToDataUrl(blob);
}

async function resolveSeedanceAudioUrl(remote: boolean, audio: ReferenceAudio) {
    if (isPublicMediaUrl(audio.url) || audio.url.startsWith("asset://")) return audio.url;
    let blob: Blob | null = null;
    if (audio.storageKey) blob = await getMediaBlob(audio.storageKey);
    if (!blob && audio.url?.startsWith("blob:")) blob = await (await fetch(audio.url)).blob();
    if (!blob) throw new Error(apiText("invalidReferenceAudio"));
    const file = new File([blob], audio.name || "reference-audio.mp3", { type: audio.type || blob.type || "audio/mpeg" });
    return remote ? uploadReferenceMedia(file) : blobToDataUrl(blob);
}

/** 本地素材没有公网地址时，先传给后端换一个可被服务商回source的 URL（独立版以 cookie 会话鉴权）。 */
async function uploadReferenceMedia(file: File) {
    const body = new FormData();
    body.append("file", file, file.name);
    const response = await axios.post<ApiEnvelope<ReferenceMediaUploadResponse>>("/api/v1/media/references", body, { headers: gatewayAuthHeaders() });
    const payload = unwrapEnvelope(response.data, "参考素材上传失败");
    if (!payload.url) throw new Error("参考素材上传后没有返回公网 URL");
    return payload.url;
}

async function videoResultFromUrl(url: string, config: AiConfig, remote: boolean, task?: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationResult> {
    const remoteContentUrl = remote ? remoteVideoContentProxyUrl(config, url) : "";
    try {
        if (remoteContentUrl) {
            const response = await axios.get<Blob>(remoteContentUrl, { headers: aiHeaders(config), params: task?.requestModel ? { model: task.requestModel } : undefined, responseType: "blob", signal: options?.signal });
            await assertVideoBlob(response.data);
            // 服务端回自己已落库的那份时会带 X-Persisted-Node；看到就不再回传（同一趟下载顺便知道，不用多问一次）。
            const persisted = readPersistedRefFromHeaders(response.headers);
            return { blob: response.data, ...(persisted ? { serverPersisted: persisted } : {}) };
        }
        if (!remote && shouldSendVideoContentAuth(config, url)) {
            // 浏览器跨域取不了带鉴权的视频内容，交给后端代下载。
            const response = await axios.post<Blob>("/api/video-content", { url, apiKey: config.apiKey }, { responseType: "blob", headers: gatewayAuthHeaders(), signal: options?.signal });
            await assertVideoBlob(response.data);
            return { blob: response.data };
        }
        const headers = shouldSendVideoContentAuth(config, url) ? aiHeaders(config) : undefined;
        const response = await axios.get<Blob>(url, { responseType: "blob", ...(headers ? { headers } : {}), signal: options?.signal });
        await assertVideoBlob(response.data);
        return { blob: response.data };
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        if (remoteContentUrl) throw new Error(readAxiosError(error, "视频已生成，但下载视频内容失败"));
        // 远程 CDN 视频（如 Agnes）浏览器跨域取不了字节，交给后端 /api/media-content 代取。
        if (/^https?:\/\//i.test(url)) {
            try {
                const response = await axios.post<Blob>(
                    "/api/media-content",
                    { url },
                    { responseType: "blob", headers: gatewayAuthHeaders(), signal: options?.signal },
                );
                await assertVideoBlob(response.data);
                return { blob: response.data };
            } catch {
                // 代理也失败时退化为远程 URL，交给 <video> 标签直接播放。
            }
        }
        return { url, mimeType: "video/mp4" };
    }
}

function gatewayAuthHeaders() {
    const token = useUserStore.getState().token;
    return token ? { Authorization: `Bearer ${token}` } : undefined;
}

function remoteVideoContentProxyUrl(config: AiConfig, url: string) {
    const taskId = videoContentTaskId(url);
    return taskId ? aiApiUrl(config, `/videos/${encodeURIComponent(taskId)}/content`) : "";
}

function videoContentTaskId(value: string) {
    const path = videoContentPath(value);
    const id = path.match(/\/(?:v1\/)?videos\/([^/]+)\/content\/?$/i)?.[1] || "";
    try {
        return decodeURIComponent(id);
    } catch {
        return id;
    }
}

function videoContentPath(value: string) {
    const text = String(value || "").trim();
    if (!text) return "";
    try {
        if (/^(https?:)?\/\//i.test(text)) return new URL(text.startsWith("//") ? `https:${text}` : text).pathname;
    } catch {
        return "";
    }
    return text.split(/[?#]/)[0];
}

function shouldSendVideoContentAuth(config: AiConfig, url: string) {
    const videosBaseUrl = aiApiUrl(config, "/videos/");
    return url.startsWith(videosBaseUrl) && /\/content(?:\?|$)/.test(url);
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw new Error(apiText("videoModelRequired"));
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
    if (config.apiFormat === "gemini") throw new Error(apiText("geminiVideoUnsupported"));
}

function normalizeVideoSeconds(value: string) {
    const seconds = Math.floor(Number(value) || 6);
    return String(Math.max(1, Math.min(120, seconds)));
}

function normalizeVideoSize(value: string) {
    if (value === "auto") return null;
    const size = value || "1280x720";
    if (/^\d+x\d+$/.test(size)) return size;
    return ["9:16", "2:3", "3:4"].includes(size) ? "720x1280" : "1280x720";
}

function normalizeVideoResolution(value: string) {
    const normalized = String(value || "")
        .trim()
        .toLowerCase();
    if (normalized === "low") return "480p";
    if (normalized === "auto" || normalized === "high" || normalized === "medium" || normalized === "hd") return "720p";
    if (normalized === "fhd") return "1080p";
    if (normalized === "2k" || normalized === "qhd") return "1440p";
    if (normalized === "4k" || normalized === "uhd") return "2160p";
    const resolution = normalized.replace(/p$/i, "") || "720";
    if (!/^\d+$/.test(resolution)) return "720p";
    return `${resolution}p`;
}

function normalizeGrokVideoResolution(value: string) {
    const resolution = normalizeVideoResolution(value);
    return resolution === "480p" ? "480p" : "720p";
}

function buildGrokVideoPromptText(prompt: string, references: ReferenceImage[]) {
    const text = prompt.trim();
    if (!references.length) return text;
    const labels = references
        .slice(0, 7)
        .map((_, index) => `<IMAGE_${index + 1}>`)
        .join("、");
    return `参考图片编号：${labels}。\n\n${text}`;
}

function assertGrokPreviewReferences(references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[]) {
    if (videoReferences.length || audioReferences.length) throw new Error("当前视频模型只支持首帧图片，不支持参考视频或参考音频");
    if (!references.length) throw new Error("当前视频模型只支持首帧生视频，请先添加 1 张首帧图片");
    if (references.length > 1) throw new Error("当前视频模型只支持 1 张首帧图片，请只保留一张参考图");
}

function assertGrokVideoReferences(videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[]) {
    if (!videoReferences.length && !audioReferences.length) return;
    throw new Error("当前视频模型仅支持文本和参考图片；如需参考视频或参考音频，请切换其他视频模型");
}

function assertGrokLegacyReferences(references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[]) {
    if (!references.length && !videoReferences.length && !audioReferences.length) return;
    throw new Error("当前模型不支持参考素材，请移除参考图、参考视频或参考音频后重试");
}

function unwrapVideoResponse(payload: ApiVideoResponse) {
    return unwrapEnvelope(payload, apiText("noVideoTask"));
}

function unwrapSeedanceTask(payload: ApiEnvelope<SeedanceTask>) {
    return unwrapEnvelope(payload, apiText("seedanceNoTask"));
}

function isCompletedVideoStatus(status: string) {
    return status === "done" || status === "completed" || status === "complete" || status === "succeeded" || status === "success";
}

function isFailedVideoStatus(status: string) {
    return status === "failed" || status === "failure" || status === "error" || status === "expired" || status === "cancelled" || status === "canceled";
}

function unwrapEnvelope<T>(payload: ApiEnvelope<T>, emptyMessage: string): T {
    if (!payload) throw new Error(emptyMessage);
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (payload.code !== 0 && payload.code !== "0") throw new Error(readApiErrorMessage(payload) || apiText("requestFailed"));
        if (!payload.data) throw new Error(emptyMessage);
        return payload.data;
    }
    return payload as T;
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            if (inner === value && typeof parsed === "object" && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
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

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; message?: string; code?: number | string }>(error)) {
        const responseData = error.response?.data;
        return normalizeVideoErrorMessage(errorResponseMessage(responseData) || statusMessage(error.response?.status, fallback));
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return normalizeVideoErrorMessage(error instanceof Error ? error.message : fallback);
}

function errorResponseMessage(value: unknown) {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object") return "";
    const payload = value as { error?: string | { message?: unknown }; message?: unknown; msg?: unknown; detail?: unknown };
    if (typeof payload.error === "string") return payload.error;
    if (payload.error && typeof payload.error === "object" && typeof payload.error.message === "string") return payload.error.message;
    if (typeof payload.detail === "string") return payload.detail;
    if (typeof payload.msg === "string") return payload.msg;
    return typeof payload.message === "string" ? payload.message : "";
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return apiText("authenticationFailed");
    if (status === 429) return apiText("rateLimited");
    return status ? `${fallback}（${status}）` : fallback;
}

async function assertVideoBlob(blob: Blob) {
    if (!blob.type.includes("json")) return;
    let payload: { code?: number; msg?: string; error?: string | { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: string | { message?: string } };
    } catch {
        return;
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(readApiErrorMessage(payload) || apiText("videoDownloadFailed"));
    if (typeof payload.error === "string" && payload.error) throw new Error(readApiErrorMessage(payload.error) || payload.error);
    if (payload.error && typeof payload.error === "object" && payload.error.message) throw new Error(readApiErrorMessage(payload.error.message) || payload.error.message);
}

function normalizeVideoErrorMessage(message: string) {
    let text = trimErrorText(message);
    for (let index = 0; index < 5; index += 1) {
        const next = nestedJSONMessage(text);
        if (!next || next === text) break;
        text = trimErrorText(next);
    }
    if (/requires an input image|text-to-video is not supported/i.test(text)) {
        return "当前视频模型仅支持首帧生视频，请先添加 1 张首帧图片；纯文本生视频请切换其他模型。";
    }
    return text;
}

function nestedJSONMessage(text: string) {
    const value = trimErrorText(text);
    if (!value.startsWith("{") || !value.endsWith("}")) return "";
    try {
        const payload = JSON.parse(value) as { msg?: string; message?: string; error?: { message?: string } };
        return payload.error?.message || payload.message || payload.msg || "";
    } catch {
        return "";
    }
}

function trimErrorText(value: string) {
    return String(value || "").trim();
}

function isPublicMediaUrl(value: string) {
    return /^https?:\/\//i.test(value || "");
}

function isXAIBaseUrl(baseUrl: string) {
    try {
        return new URL(baseUrl).hostname.toLowerCase().endsWith("x.ai");
    } catch {
        return /(^|\.)x\.ai(?:\/|$)/i.test(baseUrl);
    }
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
        );
    });
}

function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(apiText("localAssetReadFailed")));
        reader.readAsDataURL(blob);
    });
}
