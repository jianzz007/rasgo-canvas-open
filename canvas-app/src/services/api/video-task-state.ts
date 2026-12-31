/**
 * 视频「续跑句柄」的本机存储。放在独立文件、且刻意零依赖， reasons 与 `image-task-state.ts` 同一条：
 * `video.ts` 顶层拉起 axios / i18n / store，那些有浏览器依赖，node 下测不动。
 *
 * 为什么视频能续跑而改造前不能：两条服务端轨（内置网关 `/api/v1/videos`、本地 MiniMax-H3
 * `/api/canvas/video-task`）都是 `res.json()` 之后 `void runVideoTask(task)` —— 任务脱离这条 HTTP
 * 连接在后台跑，浏览器关掉根本不掐它。丢的从来不是服务端那一半，而是**前端把 taskId 扔了**，
 * 刷新后只能把节点判成「已中断」。这里补的就是那个句柄。
 *
 * 为什么和生图分两张表（而不是共用 `canvas-image-tasks::`）：
 * - 生图的句柄就是一个 taskId 字符串（服务端任务表认我们给的 id）；
 * - 视频要拿**整个 handle**（provider / model / requestModel / path）才能重新解析出该问哪个端点；
 * - 更要紧的是：混在一张表里，生图那条续跑会拿视频节点的 id 去查生图任务表，查不到就 404 判死。
 *
 * 与生图同一套契约：只存这台机器这个浏览器、**不进画布文档**（换设备本来就不该接着续跑）、
 * 坏数据一律当空表，绝不抛错挡住画布载入。
 */

/** 与 `video.ts` 的 `VideoGenerationTask` 同形；provider 用白名单收窄，见 `decodeVideoHandle`。 */
export type VideoTaskHandle = {
    id: string;
    provider: "openai" | "seedance" | "local-comfy";
    model: string;
    requestModel?: string;
    path?: string;
};

/** 存储键按 projectId 分区；不带用户 id 后缀的理由同生图（换账号后画布都不是自己的了）。 */
export const VIDEO_TASK_STORAGE_PREFIX = "canvas-video-tasks::";

export function videoTaskStorageKey(projectId: string) {
    return `${VIDEO_TASK_STORAGE_PREFIX}${projectId}`;
}

/**
 * `plugin` 轨**不在名单里**，这是有意排除而不是漏：脚本化模型的结果存在本页内存的 Map 里
 * （`video.ts` 的 `pluginVideoResults`），刷新即失，记了句柄也只能续出一个「已过期」的假错误。
 * 白名单同时把解码结果收窄成上面那个 union，不用对外面类型做断言。
 */
const RESUMABLE_PROVIDERS = ["openai", "seedance", "local-comfy"] as const;

export function encodeVideoHandle(handle: VideoTaskHandle | null | undefined): string {
    if (!handle?.id || !RESUMABLE_PROVIDERS.includes(handle.provider as (typeof RESUMABLE_PROVIDERS)[number])) return "";
    return JSON.stringify(handle);
}

/** 解码：坏 JSON、缺 id、provider 不认的一律回 null（调用方按「没有句柄」处置）。 */
export function decodeVideoHandle(raw: unknown): VideoTaskHandle | null {
    if (typeof raw !== "string" || !raw) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const value = parsed as Partial<VideoTaskHandle>;
    if (typeof value.id !== "string" || !value.id) return null;
    if (typeof value.provider !== "string" || !RESUMABLE_PROVIDERS.includes(value.provider as (typeof RESUMABLE_PROVIDERS)[number])) return null;
    const model = typeof value.model === "string" ? value.model : "";
    const requestModel = typeof value.requestModel === "string" && value.requestModel ? value.requestModel : undefined;
    const path = typeof value.path === "string" && value.path ? value.path : undefined;
    return { id: value.id, provider: value.provider as VideoTaskHandle["provider"], model, ...(requestModel ? { requestModel } : {}), ...(path ? { path } : {}) };
}

type TaskStorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/** 节点 id → 句柄。解码逐条走 `decodeVideoHandle`，所以一条坏记录不会带崩整张表。 */
export function readNodeVideoHandleMap(projectId: string, storage: TaskStorageLike | undefined = globalThis.localStorage): Record<string, VideoTaskHandle> {
    if (!projectId || !storage) return {};
    try {
        const raw = storage.getItem(videoTaskStorageKey(projectId));
        if (!raw) return {};
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out: Record<string, VideoTaskHandle> = {};
        for (const [nodeId, value] of Object.entries(parsed as Record<string, unknown>)) {
            const handle = decodeVideoHandle(typeof value === "string" ? value : JSON.stringify(value));
            if (handle) out[nodeId] = handle;
        }
        return out;
    } catch {
        return {};
    }
}

/**
 * 记下「这个节点正在等这条视频」。
 * 与生图同样**不在成功/失败时清除**，只在载入时按「节点还在不在」剪枝：同节点重试时旧请求的收尾
 * 是异步的，去判断「存的是不是本次的 id」很容易把新提交的句柄一起清掉（反而丢续跑）。
 */
export function rememberNodeVideoTask(projectId: string, nodeId: string, handle: VideoTaskHandle | null | undefined, storage: TaskStorageLike | undefined = globalThis.localStorage): void {
    if (!projectId || !nodeId || !storage) return;
    const encoded = encodeVideoHandle(handle);
    if (!encoded) return;
    try {
        const key = videoTaskStorageKey(projectId);
        const current = readNodeVideoHandleMap(projectId, storage);
        current[nodeId] = handle as VideoTaskHandle;
        storage.setItem(key, JSON.stringify(current));
    } catch {
        /* 存不下就不能续跑，不影响本次生成 */
    }
}

/**
 * 剪掉「画布上已经不存在的节点」的条目（载入时调用）。
 * 不做 TTL：任务真丢了，续跑那一拍会拿到服务端的如实报错并把节点判掉。
 */
export function pruneNodeVideoTaskMap(projectId: string, aliveNodeIds: Set<string>, storage: TaskStorageLike | undefined = globalThis.localStorage): void {
    if (!projectId || !storage) return;
    try {
        const key = videoTaskStorageKey(projectId);
        const map = readNodeVideoHandleMap(projectId, storage);
        const kept: Record<string, VideoTaskHandle> = {};
        for (const [nodeId, handle] of Object.entries(map)) {
            if (aliveNodeIds.has(nodeId)) kept[nodeId] = handle;
        }
        if (Object.keys(kept).length === Object.keys(map).length) return;
        storage.setItem(key, JSON.stringify(kept));
    } catch {
        /* 同上 */
    }
}
