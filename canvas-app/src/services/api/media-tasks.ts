import axios from "axios";

// 音视频媒体任务客户端：探测 / 裁剪 / 提音轨 / 逐帧拉片。
// 全部走「提交 → 轮询 /api/canvas/query-generation」—— 与生图任务化同一张服务端任务表
// （generationJobs：属主校验、取消、看门狗都是现成的），所以这里只需要薄薄一层提交与等待。

export type ServerPersistedMedia = {
    nodeId: string;
    url: string;
    width: number;
    height: number;
    durationMs?: number;
    bytes: number;
    mime: string;
};

export type MediaProbeResult = {
    durationMs: number;
    width: number;
    height: number;
    hasAudio: boolean;
    audioCodec?: string;
    /** 视频帧率，拿不到是 0；裁剪弹窗用它做帧对齐步进。 */
    fps?: number;
    mime: string;
    bytes: number;
};

export type ShotAnalysisManifest = {
    kind: "shotAnalysis";
    durationMs: number;
    videoWidth: number;
    videoHeight: number;
    shots: Array<{
        index: number;
        startMs: number;
        endMs: number;
        frame: ServerPersistedMedia;
        clip: ServerPersistedMedia;
    }>;
    audioNode: ServerPersistedMedia | null;
};

type MediaTaskBody = { status: string; error?: { message?: string } | string; taskId?: string; pollIntervalMs?: number };

const POLL_INTERVAL_MS = 3000;
const MAX_CONSECUTIVE_POLL_ERRORS = 4;

function readErrorMessage(body: unknown, fallback: string) {
    if (body && typeof body === "object") {
        const error = (body as { error?: unknown }).error;
        if (typeof error === "string" && error.trim()) return error;
        if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return (error as { message: string }).message;
        const message = (body as { message?: unknown }).message;
        if (typeof message === "string" && message.trim()) return message;
    }
    return fallback;
}

/** 提交媒体任务。提交前的预检失败（无权限 / ffmpeg 未装 / 区间非法）在这里同步抛出。 */
async function submitMediaTask(path: string, body: Record<string, unknown>, signal?: AbortSignal) {
    const response = await axios.post<MediaTaskBody>(path, body, { withCredentials: true, signal, timeout: 30_000, validateStatus: () => true });
    if (response.status !== 200 || !response.data?.taskId) {
        throw new Error(readErrorMessage(response.data, `提交失败（HTTP ${response.status}）`));
    }
    return { taskId: response.data.taskId, pollIntervalMs: response.data.pollIntervalMs || POLL_INTERVAL_MS };
}

/**
 * 等待媒体任务完成。轮询复用 /api/canvas/query-generation（任务表是同一个），
 * 取消走 /api/canvas/cancel-generation —— 图生图任务化的那套端点对媒体任务原样生效。
 */
export async function awaitMediaTask<T>(taskId: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;
    let consecutiveErrors = 0;
    for (;;) {
        if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (Date.now() > deadline) throw new Error("媒体任务等待超时（服务端可能仍在跑完，产物稍后可在资产里找到）");
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        let body: MediaTaskBody | null = null;
        try {
            const response = await axios.post<MediaTaskBody>("/api/canvas/query-generation", { taskId }, { withCredentials: true, signal: options.signal, validateStatus: () => true, timeout: 15_000 });
            body = response.status === 200 ? response.data : null;
        } catch (error) {
            if (axios.isCancel(error) || options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            consecutiveErrors += 1;
            if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw new Error("媒体任务轮询连续失败，请稍后在资产里确认");
            continue;
        }
        consecutiveErrors = 0;
        if (!body) continue;
        if (body.status === "done") return body as T;
        if (body.status === "error" || body.status === "canceled") {
            throw new Error(readErrorMessage(body, body.status === "canceled" ? "任务已取消" : "媒体任务失败"));
        }
    }
}

export function cancelMediaTask(taskId: string) {
    void axios.post("/api/canvas/cancel-generation", { taskId }, { withCredentials: true, validateStatus: () => true, timeout: 15_000 });
}

export async function probeNodeMedia(nodeId: string, signal?: AbortSignal): Promise<MediaProbeResult> {
    const response = await axios.post<{ ok?: boolean; error?: unknown } & MediaProbeResult>("/api/canvas/media/probe", { nodeId }, { withCredentials: true, signal, timeout: 30_000, validateStatus: () => true });
    if (response.status !== 200 || !response.data?.ok) {
        throw new Error(readErrorMessage(response.data, `探测失败（HTTP ${response.status}）`));
    }
    return response.data;
}

export function submitTrimVideoTask(params: { nodeId: string; startMs: number; endMs: number; canvasProjectId: string }, signal?: AbortSignal) {
    return submitMediaTask("/api/canvas/media/trim-video", params, signal);
}

export function submitTrimAudioTask(params: { nodeId: string; startMs: number; endMs: number; canvasProjectId: string }, signal?: AbortSignal) {
    return submitMediaTask("/api/canvas/media/trim-audio", params, signal);
}

export function submitExtractAudioTask(params: { nodeId: string; canvasProjectId: string; format?: "original" | "mp3" | "wav" }, signal?: AbortSignal) {
    return submitMediaTask("/api/canvas/media/extract-audio", params, signal);
}

export function submitAnalyzeShotsTask(params: { nodeId: string; canvasProjectId: string; sensitivity: string; minShotSeconds: number; maxShots?: number }, signal?: AbortSignal) {
    return submitMediaTask("/api/canvas/media/analyze-shots", params, signal);
}

export type ShortFilmImage = { nodeId: string; seconds?: number };
export type ShortFilmTransition = "fade" | "slide" | "wipe" | "none";
export type ShortFilmMotion = "in" | "out" | "left" | "right";
export type ShortFilmRatio = "16:9" | "9:16" | "1:1";
export type ShortFilmSubtitleStyle = { size?: number; color?: string; stroke?: number; position?: "top" | "center" | "bottom"; x?: number; y?: number };
export type ShortFilmParams = {
    images: ShortFilmImage[];
    canvasProjectId: string;
    seconds?: number;
    transition?: ShortFilmTransition;
    motion?: ShortFilmMotion;
    ratio?: ShortFilmRatio;
    title?: string;
    subtitle?: string;
    subtitleStyle?: ShortFilmSubtitleStyle;
    musicNodeId?: string;
};

/** 幻灯片模式：多图 → 本机 ffmpeg 合成短片（转场/运镜/字幕/配乐）。返回 taskId，用 awaitMediaTask 轮询。 */
export function submitShortFilmTask(params: ShortFilmParams, signal?: AbortSignal) {
    return submitMediaTask("/api/canvas/media/short-film", params, signal);
}

/** dryrun 占位段：单图 → 3s 段、落成视频节点（免费）。同步返回 serverMedia，供 AI 模式串行编排自测。 */
export async function generateShortFilmSegment(
    params: { nodeId: string; seconds?: number; ratio?: ShortFilmRatio; motion?: ShortFilmMotion; canvasProjectId: string; prompt?: string },
    signal?: AbortSignal,
): Promise<ServerPersistedMedia> {
    const response = await axios.post<{ ok?: boolean; serverMedia?: ServerPersistedMedia; error?: unknown }>("/api/canvas/media/short-film-segment", params, { withCredentials: true, signal, timeout: 120_000, validateStatus: () => true });
    if (response.status !== 200 || !response.data?.serverMedia?.nodeId) {
        throw new Error(readErrorMessage(response.data, `占位段失败（HTTP ${response.status}）`));
    }
    return response.data.serverMedia;
}

export type ShortFilmComposeParams = {
    clips: string[];
    canvasProjectId: string;
    transition?: ShortFilmTransition;
    ratio?: ShortFilmRatio;
    title?: string;
    subtitle?: string;
    subtitleStyle?: ShortFilmSubtitleStyle;
    musicNodeId?: string;
};

/** 多段视频合成成片（xfade 转场/字幕/配乐）。返回 taskId，用 awaitMediaTask 轮询。 */
export function submitShortFilmComposeTask(params: ShortFilmComposeParams, signal?: AbortSignal) {
    return submitMediaTask("/api/canvas/media/short-film-compose", params, signal);
}

export type FilmExportShot = {
    nodeId: string;
    kind?: "image" | "video";
    seconds?: number;
    trimStart?: number;
    trimEnd?: number;
    speed?: number;
    motion?: ShortFilmMotion;
    transition?: ShortFilmTransition;
    subtitle?: string;
    cropX?: number;
    cropY?: number;
    mute?: boolean;
};
export type FilmExportParams = {
    images: FilmExportShot[];
    canvasProjectId: string;
    ratio?: ShortFilmRatio;
    transition?: ShortFilmTransition;
    subtitleStyle?: ShortFilmSubtitleStyle;
    musicNodeId?: string;
    keepAudio?: boolean;
    videoVolume?: number;
    musicVolume?: number;
    title?: string;
};

/** 成片工作台导出：逐镜图 + 逐镜字幕/运镜/转场 → MP4（纯本地免费）。返回 taskId，用 awaitMediaTask 轮询。 */
export function submitFilmExportTask(params: FilmExportParams, signal?: AbortSignal) {
    return submitMediaTask("/api/canvas/media/film-export", params, signal);
}

/**
 * 拉裁剪弹窗的时间轴背景（音频波形 / 视频胶片条），服务端直接回 PNG。
 * 失败时抛错——它是增强项，调用方静默退回纯色时间轴，不弹错误。
 */
export async function fetchTrimAsset(nodeId: string, kind: "waveform" | "filmstrip"): Promise<Blob> {
    const response = await axios.post<Blob>("/api/canvas/media/trim-assets", { nodeId, kind }, { withCredentials: true, responseType: "blob", timeout: 120_000, validateStatus: () => true });
    if (response.status !== 200 || !(response.data instanceof Blob) || response.data.size === 0) {
        // 出错时响应体是 JSON（包在 Blob 里），翻出来给上层日志留点线索。
        let message = `获取预览资源失败（HTTP ${response.status}）`;
        if (response.data instanceof Blob) {
            try {
                message = readErrorMessage(JSON.parse(await response.data.text()), message);
            } catch { /* 不是 JSON 就用默认消息 */ }
        }
        throw new Error(message);
    }
    return response.data;
}

export type { MediaTaskBody };
