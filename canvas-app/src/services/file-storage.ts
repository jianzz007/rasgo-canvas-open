import localforage from "localforage";
import { nanoid } from "nanoid";
import { apiGetRaw, apiPutRaw, apiPutRawWithRetry } from "@/services/api/request";

export type UploadedFile = { url: string; storageKey: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number; localOnly?: boolean };

const RAW_PREFIX = "/api/fs/raw/";
const MEDIA_KEY_PREFIXES = ["file:", "video:", "audio:"];

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "media_files" });
const objectUrls = new Map<string, string>();
const lruMeta = new Map<string, { bytes: number; ts: number }>();
const MAX_MEDIA_CACHE_ENTRIES = 60;
const MAX_MEDIA_CACHE_BYTES = 300 * 1024 * 1024;

// 负缓存：服务器上不存在的节点（404）记录下来，避免重复拉取。
const negativeCache = new Set<string>();

function setCachedObjectUrl(storageKey: string, url: string) {
    const prev = objectUrls.get(storageKey);
    if (prev && prev !== url) URL.revokeObjectURL(prev);
    objectUrls.set(storageKey, url);
}

function touchMediaLru(storageKey: string, bytes: number) {
    lruMeta.delete(storageKey);
    lruMeta.set(storageKey, { bytes: Math.max(0, bytes || 0), ts: Date.now() });
}

async function evictMediaLruIfNeeded() {
    if (lruMeta.size <= MAX_MEDIA_CACHE_ENTRIES) {
        let total = 0;
        for (const item of lruMeta.values()) total += item.bytes;
        if (total <= MAX_MEDIA_CACHE_BYTES) return;
    }
    let total = 0;
    for (const item of lruMeta.values()) total += item.bytes;
    const toRemove: string[] = [];
    for (const [key, item] of lruMeta) {
        if (lruMeta.size - toRemove.length <= MAX_MEDIA_CACHE_ENTRIES && total <= MAX_MEDIA_CACHE_BYTES) break;
        toRemove.push(key);
        total -= item.bytes;
    }
    for (const key of toRemove) {
        lruMeta.delete(key);
        const url = objectUrls.get(key);
        if (url) URL.revokeObjectURL(url);
        objectUrls.delete(key);
        try { await store.removeItem(key); } catch { /* ignore */ }
    }
}

async function putMediaBlobWithLru(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    touchMediaLru(storageKey, blob.size);
    await evictMediaLruIfNeeded();
}

function toNodeId(storageKey: string) {
    for (const prefix of MEDIA_KEY_PREFIXES) {
        if (storageKey.startsWith(prefix)) return storageKey.slice(prefix.length);
    }
    return storageKey;
}

export async function uploadMediaFile(input: string | Blob, prefix = "file", options: { signal?: AbortSignal } = {}): Promise<UploadedFile> {
    const blob = typeof input === "string" ? await (await fetch(input)).blob() : input;
    const nodeId = nanoid();
    const storageKey = `${prefix}:${nodeId}`;
    const rawUrl = `${RAW_PREFIX}${nodeId}`;
    // 本地缓存 + 读取媒体元数据（宽高/时长）。
    await putMediaBlobWithLru(storageKey, blob);
    const localUrl = URL.createObjectURL(blob);
    setCachedObjectUrl(storageKey, localUrl);
    const meta = blob.type.startsWith("video/") ? await readVideoMeta(localUrl) : blob.type.startsWith("audio/") ? await readAudioMeta(localUrl) : {};
    // 服务器持久化（PUT 整体覆盖，节点 ID 客户端可控）。
    // 视频比图片更容易在这一步失败：一条 2MB 的片子经隧道上行（实测 25KB/s）要一分多钟。
    // 失败先按退避重试，仍失败则照实标 localOnly —— 不标就会被写库时的地址归一伪装成服务器地址。
    try {
        await apiPutRawWithRetry(rawUrl, blob, blob.type || "application/octet-stream", "画布媒体", options);
        negativeCache.delete(storageKey);
        // 成功 → url 为可跨浏览器访问的持久 URL；失败 → 维持本地 blob URL（离线可用）。
        return { url: rawUrl, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
    } catch {
        return { url: localUrl, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta, localOnly: true };
    }
}

/**
 * 登记一份**服务端已经存好**的媒体（视频/音频），并把本机手里这份补进本地缓存。
 * 与 `storeServerImage` 同构，是 `uploadMediaFile` 的反面：这里一个字节都不上行。
 *
 * `blob` 可以给 null（浏览器手里没有副本，例如本地轨只回了 URL 而下载又失败）：
 * 这时不写本地缓存，`resolveMediaUrl` 之后会按 storageKey 走 L3 从服务器取。
 * 尺寸/时长只能由浏览器读（服务端没有 ffmpeg），读不到就留空、由调用方用节点自身尺寸兜底。
 */
export async function storeServerMedia(persisted: { serverNodeId: string; serverUrl: string; bytes?: number; mimeType?: string }, blob: Blob | null, prefix = "video"): Promise<UploadedFile> {
    const storageKey = `${prefix}:${persisted.serverNodeId}`;
    negativeCache.delete(storageKey);
    let localUrl = "";
    if (blob) {
        await putMediaBlobWithLru(storageKey, blob);
        localUrl = URL.createObjectURL(blob);
        setCachedObjectUrl(storageKey, localUrl);
    }
    const meta = !localUrl || !blob ? {} : blob.type.startsWith("video/") ? await readVideoMeta(localUrl) : blob.type.startsWith("audio/") ? await readAudioMeta(localUrl) : {};
    return {
        url: persisted.serverUrl,
        storageKey,
        bytes: blob?.size || persisted.bytes || 0,
        mimeType: blob?.type || persisted.mimeType || "video/mp4",
        ...meta,
    };
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    // L1 内存 blob URL（已加载，seek 最快）。
    const cached = objectUrls.get(storageKey);
    if (cached) {
        const meta = lruMeta.get(storageKey);
        if (meta) touchMediaLru(storageKey, meta.bytes);
        return cached;
    }
    // L2 本地缓存 blob → 重建 blob URL。
    const blob = await store.getItem<Blob>(storageKey);
    if (blob) {
        touchMediaLru(storageKey, blob.size);
        const url = URL.createObjectURL(blob);
        setCachedObjectUrl(storageKey, url);
        return url;
    }
    // L3 未命中 → 拉服务器回填缓存，返回 blob URL 保证 seek 体验（负缓存防重复 404）。
    if (negativeCache.has(storageKey)) return fallback;
    try {
        const serverBlob = await apiGetRaw(`${RAW_PREFIX}${toNodeId(storageKey)}`);
        await putMediaBlobWithLru(storageKey, serverBlob);
        const url = URL.createObjectURL(serverBlob);
        setCachedObjectUrl(storageKey, url);
        return url;
    } catch {
        negativeCache.add(storageKey);
        return fallback;
    }
}

export async function getMediaBlob(storageKey: string) {
    const cached = await store.getItem<Blob>(storageKey);
    if (cached) {
        touchMediaLru(storageKey, cached.size);
        return cached;
    }
    if (negativeCache.has(storageKey)) return null;
    try {
        const blob = await apiGetRaw(`${RAW_PREFIX}${toNodeId(storageKey)}`);
        await putMediaBlobWithLru(storageKey, blob);
        return blob;
    } catch {
        negativeCache.add(storageKey);
        return null;
    }
}

export async function setMediaBlob(storageKey: string, blob: Blob) {
    // 覆盖写（导入/迁移备份用）：服务器 PUT + 本地缓存。
    try {
        await apiPutRaw(`${RAW_PREFIX}${toNodeId(storageKey)}`, blob, blob.type || "application/octet-stream", "画布媒体");
        negativeCache.delete(storageKey);
    } catch {
        // 服务器失败保持本地可用。
    }
    await putMediaBlobWithLru(storageKey, blob);
    const url = URL.createObjectURL(blob);
    setCachedObjectUrl(storageKey, url);
    return url;
}

export async function deleteStoredMedia(keys: Iterable<string>) {
    // 仅做本地驱逐；服务器节点由画布文档的删除流程维护。
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            lruMeta.delete(key);
            negativeCache.delete(key);
            await store.removeItem(key);
        }),
    );
}

export async function cleanupUnusedMedia(usedData: unknown) {
    const usedKeys = collectMediaStorageKeys(usedData);
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (key !== undefined && !usedKeys.has(key)) unused.push(key);
    });
    await deleteStoredMedia(unused);
}

export function collectMediaStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.includes(":")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectMediaStorageKeys(child, keys)) : collectMediaStorageKeys(item, keys)));
    return keys;
}

// 后台标签页里 loadedmetadata 和 error 都可能不触发，必须兜底超时，
// 否则整条生成流程会永远停在「生成中」，即使内容已经下载入库。
const MEDIA_META_TIMEOUT_MS = 5000;

function readVideoMeta(url: string) {
    return new Promise<{ width?: number; height?: number; durationMs?: number }>((resolve) => {
        const video = document.createElement("video");
        // ⚠️ 超时/出错时**不要**伪造 1280×720（旧版行为，2026-10-27 踩过）：假尺寸把竖片摆成横卡片、
        // 还会污染拿它当参考尺寸的工具链。读不到就空着，卡片上的 <video> 真正加载后自愈回写
        //（project.tsx handleVideoNaturalSize）。兜底超时本身必须留：后台标签页 loadedmetadata
        // 可能永远不触发，不能让生成流程卡在「生成中」。
        const done = (loaded: boolean) => {
            clearTimeout(timer);
            const result = loaded ? { width: video.videoWidth || undefined, height: video.videoHeight || undefined, durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined } : {};
            video.onloadedmetadata = null;
            video.onerror = null;
            try { video.removeAttribute("src"); video.load(); } catch { /* ignore */ }
            resolve(result);
        };
        const timer = setTimeout(() => done(false), MEDIA_META_TIMEOUT_MS);
        video.onloadedmetadata = () => done(true);
        video.onerror = () => done(false);
        video.src = url;
    });
}

function readAudioMeta(url: string) {
    return new Promise<{ durationMs?: number }>((resolve) => {
        const audio = document.createElement("audio");
        const done = () => {
            clearTimeout(timer);
            const result = { durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : undefined };
            audio.onloadedmetadata = null;
            audio.onerror = null;
            try { audio.removeAttribute("src"); audio.load(); } catch { /* ignore */ }
            resolve(result);
        };
        const timer = setTimeout(done, MEDIA_META_TIMEOUT_MS);
        audio.onloadedmetadata = done;
        audio.onerror = done;
        audio.src = url;
    });
}