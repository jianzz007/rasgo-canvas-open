import axios from "axios";

import i18n from "@/i18n";
import { audioMimeType, normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue } from "@/lib/audio-generation";
import type { ReferenceAudio } from "@/types/media";
import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { buildApiUrl, localComfyAudioEngine, localComfyTTSEngine, resolveModelRequestConfig, resolveModelScript, type AiConfig } from "@/stores/use-config-store";
import { runModelPlugin } from "./model-plugin";

type RequestOptions = {
    signal?: AbortSignal;
    /** 画布项目 id：传了服务端就代存产物（省一次浏览器回传），与视频轨同款 */
    persistCanvasId?: string;
    /** 上游音频参考（TTS 配音/对话引擎用：dub 取第 1 段当克隆音色；chat 按序=说话人 1..4）。 */
    referenceAudios?: ReferenceAudio[];
};
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
    };
}

export async function requestAudioGeneration(config: AiConfig, prompt: string, options?: RequestOptions): Promise<Blob> {
    // 本地音频引擎（comfy-audio-ace/music3/sfx @ 8001）：任务化（提交→轮询→取字节），对外仍返回
    // Blob —— 调用方（画布音频节点）与云端 TTS 同一条"await 出 Blob"的路径，零分支感知。
    // prompt 语义按引擎不同：ace=风格标签、music3=歌曲描述、sfx=音效描述（面板文案里讲清楚）。
    const localEngine = localComfyAudioEngine(config, config.model || config.audioModel);
    if (localEngine) return requestLocalComfyAudio(config, localEngine, prompt, options);
    const ttsEngine = localComfyTTSEngine(config, config.model || config.audioModel);
    if (ttsEngine) return requestLocalTtsAudio(config, ttsEngine, prompt, options);
    const requestConfig = resolveModelRequestConfig(config, config.model || config.audioModel);
    const model = requestConfig.model.trim();
    const format = normalizeAudioFormatValue(config.audioFormat);
    const script = resolveModelScript(config, config.model || config.audioModel);
    if (script) {
        if (!model) throw new Error(apiText("audioModelRequired"));
        if (!requestConfig.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
        if (!requestConfig.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
        try {
            const result = await runModelPlugin({
                capability: "audio",
                script,
                config: requestConfig,
                prompt,
                params: { voice: normalizeAudioVoiceValue(config.audioVoice), format, speed: normalizeAudioSpeedValue(config.audioSpeed), instructions: config.audioInstructions.trim() },
                signal: options?.signal,
            });
            return await audioPluginBlob(result, format);
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("audioGenerationFailed")));
        }
    }
    assertAudioConfig(requestConfig, model);
    const instructions = config.audioInstructions.trim();

    try {
        const response = await axios.post<Blob>(
            aiApiUrl(requestConfig, "/audio/speech"),
            {
                model,
                input: prompt,
                voice: normalizeAudioVoiceValue(config.audioVoice),
                response_format: format,
                speed: Number(normalizeAudioSpeedValue(config.audioSpeed)),
                ...(instructions ? { instructions } : {}),
            },
            { headers: aiHeaders(requestConfig), responseType: "blob", signal: options?.signal },
        );
        await assertAudioBlob(response.data);
        return response.data.type.startsWith("audio/") ? response.data : new Blob([response.data], { type: audioMimeType(format) });
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("audioGenerationFailed")));
    }
}

/**
 * 本地音频引擎（server/comfyAudio.js）：8001 同一实例的另外两份工作流。
 * 轮询预算：音乐 30 步/120 秒级在 4070TiS 上实测分钟级，按 1200 次 × 3s ≈ 60 分钟封顶
 * （视频那条本地轨是 900×2.5s，这里单次任务更轻但步数多，给宽松一档）。
 * 与视频同款：成功后立刻回源（服务端代存优先；8001 闲置被关就拿不到了）。
 */
const LOCAL_AUDIO_TASK_PATH = "/api/canvas/audio-task";
type LocalAudioTaskResponse = { id?: string; status?: string; error?: string };
type LocalAudioTaskStatus = { status?: string; audio_url?: string; url?: string; error?: string; mime?: string; persisted?: { nodeId?: string; url?: string; bytes?: number; mime?: string } };

async function requestLocalComfyAudio(config: AiConfig, engine: "ace" | "music3" | "sfx", prompt: string, options?: RequestOptions): Promise<Blob> {
    const seed = Math.floor(Number(config.audioSeed));
    const body = {
        engine,
        // 主提示词按引擎映射到服务端对应字段（服务端各自必填校验）
        ...(engine === "ace" ? { tags: prompt } : {}),
        ...(engine === "music3" ? { caption: prompt } : {}),
        ...(engine === "sfx" ? { prompt } : {}),
        lyrics: config.audioLyrics.trim(),
        seconds: Math.max(1, Math.floor(Number(config.audioSeconds) || 60)),
        ...(Number.isFinite(seed) && seed >= 0 ? { seed } : {}),
        ...(options?.persistCanvasId ? { canvasId: options.persistCanvasId } : {}),
    };
    const created = (await axios.post<LocalAudioTaskResponse>(LOCAL_AUDIO_TASK_PATH, body, { signal: options?.signal })).data;
    if (!created.id) throw new Error(created.error || apiText("audioGenerationFailed"));

    const delayMs = 3000;
    const maxAttempts = 1200;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (options?.signal?.aborted) throw new Error(apiText("requestCanceled"));
        const state = (await axios.get<LocalAudioTaskStatus>(`${LOCAL_AUDIO_TASK_PATH}/${encodeURIComponent(created.id)}`, { signal: options?.signal })).data;
        if (state.status === "failed") throw new Error(state.error || apiText("audioGenerationFailed"));
        if (state.status === "canceled") throw new Error(apiText("requestCanceled"));
        if (state.status === "succeeded") {
            const url = state.audio_url || state.url;
            if (!url) throw new Error(apiText("audioGenerationFailed"));
            const response = await axios.get<Blob>(url, { responseType: "blob", signal: options?.signal });
            return response.data.type.startsWith("audio/") ? response.data : new Blob([response.data], { type: state.mime || "audio/mpeg" });
        }
    }
    throw new Error(apiText("audioGenerationFailed"));
}

/**
 * 本地 TTS（server/comfyTTS.js @ 8002 独立实例）：IndexTTS-2.5 配音（声音克隆）与 VibeVoice 多角色对话。
 * prompt 语义：dub = 台词；chat = 带 [N]: 说话人标记的对话脚本（面板提示里讲清楚）。
 * 情绪描述复用 `audioInstructions`（TTS 渠道下它没有别的用途，不新增字段）。
 * 参考音优先发**节点 id**（服务端直读资产，避免隧道 base64 慢传），没落库的退回 data URL。
 */
const LOCAL_TTS_TASK_PATH = "/api/canvas/tts-task";
type LocalTtsTaskStatus = { status?: string; audio_url?: string; url?: string; error?: string; mime?: string; persisted?: { nodeId?: string; url?: string; bytes?: number; mime?: string } };

function localAudioReferenceNodeId(audio: ReferenceAudio): string {
    const key = String(audio.storageKey || "");
    if (key.includes(":")) return key.split(":").pop() || "";
    const url = String(audio.url || "");
    return url.startsWith("/api/fs/raw/") ? url.slice("/api/fs/raw/".length).split("?")[0] : "";
}

async function audioToDataUrl(audio: ReferenceAudio): Promise<string> {
    const blob = await (await fetch(audio.url)).blob();
    return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => resolve("");
        reader.readAsDataURL(blob);
    });
}

async function requestLocalTtsAudio(config: AiConfig, engine: "dub" | "chat", prompt: string, options?: RequestOptions): Promise<Blob> {
    const refs = options?.referenceAudios || [];
    const nodeIds: string[] = [];
    const missing: ReferenceAudio[] = [];
    refs.forEach((audio) => {
        const id = localAudioReferenceNodeId(audio);
        if (id) nodeIds.push(id);
        else missing.push(audio);
    });
    // 参考音整批走同一条通道（与视频轨首帧同一取舍：混发会丢顺序，说话人 1/2 会静默互换）
    const allById = nodeIds.length > 0 && missing.length === 0;
    const dataUrls = allById ? [] : (await Promise.all(refs.map(audioToDataUrl))).filter(Boolean);
    const emoText = engine === "dub" ? config.audioInstructions.trim() : "";
    if (engine === "dub" && !refs.length) {
        throw new Error(i18n.t("apiErrors.ttsNeedsReference"));
    }
    const seed = Math.floor(Number(config.audioSeed));
    const body = {
        engine,
        text: prompt,
        ...(emoText ? { emoText } : {}),
        ...(engine === "chat" && Number.isFinite(seed) && seed >= 0 ? { seed } : {}),
        ...(allById ? { inputNodeIds: nodeIds } : {}),
        ...(dataUrls.length ? { references: dataUrls.filter(Boolean) } : {}),
        ...(options?.persistCanvasId ? { canvasId: options.persistCanvasId } : {}),
    };
    const created = (await axios.post<LocalAudioTaskResponse>(LOCAL_TTS_TASK_PATH, body, { signal: options?.signal })).data;
    if (!created.id) throw new Error(created.error || apiText("audioGenerationFailed"));

    const delayMs = 2500;
    const maxAttempts = 1200;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (options?.signal?.aborted) throw new Error(apiText("requestCanceled"));
        const state = (await axios.get<LocalTtsTaskStatus>(`${LOCAL_TTS_TASK_PATH}/${encodeURIComponent(created.id)}`, { signal: options?.signal })).data;
        if (state.status === "failed") throw new Error(state.error || apiText("audioGenerationFailed"));
        if (state.status === "canceled") throw new Error(apiText("requestCanceled"));
        if (state.status === "succeeded") {
            const url = state.audio_url || state.url;
            if (!url) throw new Error(apiText("audioGenerationFailed"));
            const response = await axios.get<Blob>(url, { responseType: "blob", signal: options?.signal });
            return response.data.type.startsWith("audio/") ? response.data : new Blob([response.data], { type: state.mime || "audio/flac" });
        }
    }
    throw new Error(apiText("audioGenerationFailed"));
}

async function audioPluginBlob(result: unknown, format: string): Promise<Blob> {
    if (result instanceof Blob) return result.type.startsWith("audio/") ? result : new Blob([result], { type: audioMimeType(format) });
    let source = "";
    if (typeof result === "string") source = result;
    else if (result && typeof result === "object") {
        const record = result as Record<string, unknown>;
        source = typeof record.b64_json === "string" ? record.b64_json : typeof record.data === "string" ? record.data : typeof record.url === "string" ? record.url : "";
    }
    if (!source) throw new Error(apiText("scriptNoAudio"));
    const url = source.startsWith("data:") || /^https?:/i.test(source) ? source : `data:${audioMimeType(format)};base64,${source}`;
    const blob = await (await fetch(url)).blob();
    return blob.type.startsWith("audio/") ? blob : new Blob([blob], { type: audioMimeType(format) });
}

export async function storeGeneratedAudio(blob: Blob, format = "mp3"): Promise<UploadedFile> {
    const audio = blob.type.startsWith("audio/") ? blob : new Blob([blob], { type: audioMimeType(format) });
    return uploadMediaFile(audio, "audio");
}

/**
 * 本地 TTS 直调（不依赖渠道配置里的模型编码）：成片工作台「生成配音」用。
 * engine=dub（IndexTTS，需参考音克隆音色）/ chat（VibeVoice 多说话人）。
 * 返回音频 Blob；调用方再 storeGeneratedAudio 落盘。
 */
export async function requestLocalTts(engine: "dub" | "chat", text: string, options?: RequestOptions): Promise<Blob> {
    const fake = { audioInstructions: "", audioSeed: "" } as unknown as AiConfig;
    return requestLocalTtsAudio(fake, engine, text, options);
}

function assertAudioConfig(config: AiConfig, model: string) {
    if (!model) throw new Error(apiText("audioModelRequired"));
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
    if (config.apiFormat === "gemini") throw new Error(apiText("geminiAudioUnsupported"));
}

async function assertAudioBlob(blob: Blob) {
    if (!blob.type.includes("json")) return;
    let payload: { code?: number; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: { message?: string } };
    } catch {
        return;
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || apiText("audioGenerationFailed"));
    if (payload.error?.message) throw new Error(payload.error.message);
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
    if (axios.isAxiosError(error)) {
        if (!error.response && error.code === "ERR_NETWORK") return apiText("corsRequired");
        const responseData = error.response?.data;
        const apiMsg = readApiErrorMessage(responseData);
        if (apiMsg) return apiMsg;
        const statusMsg = statusMessage(error.response?.status, fallback);
        if (statusMsg) return statusMsg;
        return error.message || fallback;
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return apiText("authenticationFailed");
    if (status === 429) return apiText("rateLimited");
    if (status === 404) return apiText("notFound");
    if (status === 502) return apiText("badGateway");
    if (status === 503) return apiText("serviceBusy");
    // 同源 /api 的其它 5xx：与 Base URL / API Key 无关，给中性文案。
    if (typeof status === "number" && status >= 500) return apiText("serviceUnavailable");
    return status ? apiText("httpFailed", { status }) : fallback;
}
