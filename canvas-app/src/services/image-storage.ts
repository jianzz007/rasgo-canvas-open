import localforage from "localforage";
import { saveAs } from "file-saver";

import { nanoid } from "nanoid";
import i18n from "@/i18n";
import {
    acquireHighPriorityNetwork,
    clearLocalImageState,
    markLocalImageInFlight,
    markLocalImageReady,
} from "@/lib/canvas/canvas-network-priority";
import { compressImageBlobForUpload, readImageMeta } from "@/lib/image-utils";
import { apiGetRaw, apiPutRaw, apiPutRawWithRetry } from "@/services/api/request";

export type UploadedImage = {
    url: string;
    storageKey: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
    /** 服务器没收到字节、只在**本机浏览器**里（重试后仍失败）。见 `canvas-media-url.toPersistedContentUrl`。 */
    localOnly?: boolean;
};

// 服务器原始文件路由前缀：/api/fs/raw/<nodeId>。
const RAW_PREFIX = "/api/fs/raw/";
const IMAGE_KEY_PREFIX = "image:";

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "image_files" });
const imageLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" });
const videoLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "video_generation_logs" });
const objectUrls = new Map<string, string>();
const inFlightCaches = new Map<string, Promise<Blob | null>>();

// 负缓存：服务器上不存在的节点（404）记录下来，避免渲染期重复拉取。
const negativeCache = new Set<string>();

/**
 * 本地 IndexedDB 原图缓存 LRU 护栏：
 * 浏览器单站点配额有限，长期只进不出会撞 QuotaExceededError 导致刚生成的原图缓存静默失败。
 * 保留最近最多 180 张 / 450MB 原图，超限或撞配额时自动按最久未用顺序淘汰老图，确保新图永远能秒开秒下。
 */
const LRU_INDEX_STORAGE_KEY = "rasgo:image-cache-lru-v1";
const MAX_LOCAL_IMAGE_COUNT = 180;
const MAX_LOCAL_IMAGE_BYTES = 450 * 1024 * 1024;
type LruEntry = { at: number; bytes: number };
let lruIndex: Record<string, LruEntry> | null = null;
let lruSaveTimer: number | null = null;

function loadLruIndex(): Record<string, LruEntry> {
    if (lruIndex) return lruIndex;
    try {
        const raw = typeof window !== "undefined" ? window.localStorage.getItem(LRU_INDEX_STORAGE_KEY) : null;
        const parsed = raw ? (JSON.parse(raw) as Record<string, LruEntry>) : null;
        lruIndex = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        lruIndex = {};
    }
    return lruIndex;
}

function scheduleSaveLruIndex(): void {
    if (typeof window === "undefined" || lruSaveTimer !== null) return;
    lruSaveTimer = window.setTimeout(() => {
        lruSaveTimer = null;
        if (!lruIndex) return;
        try {
            window.localStorage.setItem(LRU_INDEX_STORAGE_KEY, JSON.stringify(lruIndex));
        } catch {
            /* ignore */
        }
    }, 600);
}

function touchLru(storageKey: string, bytes?: number): void {
    const idx = loadLruIndex();
    const prev = idx[storageKey];
    idx[storageKey] = { at: Date.now(), bytes: bytes != null ? bytes : prev?.bytes || 0 };
    scheduleSaveLruIndex();
}

function removeLru(storageKey: string): void {
    const idx = loadLruIndex();
    if (storageKey in idx) {
        delete idx[storageKey];
        scheduleSaveLruIndex();
    }
}

async function evictOldestCachedBlobs(excludeKey: string, targetRemoveCount?: number): Promise<void> {
    const idx = loadLruIndex();
    const entries = Object.entries(idx).filter(([key]) => key !== excludeKey);
    if (!entries.length) return;
    entries.sort((a, b) => a[1].at - b[1].at);

    let totalBytes = entries.reduce((sum, [, item]) => sum + (item.bytes || 0), 0);
    let remainingCount = entries.length;
    const toRemove: string[] = [];

    for (const [key, item] of entries) {
        const needForQuota = targetRemoveCount != null && toRemove.length < targetRemoveCount;
        const overLimits = remainingCount > MAX_LOCAL_IMAGE_COUNT - 1 || totalBytes > MAX_LOCAL_IMAGE_BYTES;
        if (!needForQuota && !overLimits) break;
        toRemove.push(key);
        remainingCount--;
        totalBytes = Math.max(0, totalBytes - (item.bytes || 0));
    }

    if (!toRemove.length) return;
    for (const key of toRemove) {
        delete idx[key];
        const url = objectUrls.get(key);
        if (url) URL.revokeObjectURL(url);
        objectUrls.delete(key);
        clearLocalImageState(key);
        await store.removeItem(key).catch(() => {});
    }
    scheduleSaveLruIndex();
}

async function putBlobWithLru(storageKey: string, blob: Blob): Promise<void> {
    touchLru(storageKey, blob.size);
    await evictOldestCachedBlobs(storageKey);
    try {
        await store.setItem(storageKey, blob);
    } catch {
        // 撞浏览器存储配额（QuotaExceededError）：紧急腾出最老的 25% 条目后重试一次，保住刚生成的原图缓存。
        const idx = loadLruIndex();
        const total = Object.keys(idx).length;
        await evictOldestCachedBlobs(storageKey, Math.max(12, Math.ceil(total * 0.25)));
        try {
            await store.setItem(storageKey, blob);
        } catch {
            removeLru(storageKey);
        }
    }
}

/** 同步读取内存 L1 blob URL（刚生成/刚上传/刚预热过的原图直接 0ms 命中，供灯箱秒开）。 */
export function getCachedImageObjectUrl(storageKey?: string): string | null {
    if (!storageKey) return null;
    const hit = objectUrls.get(storageKey) || null;
    if (hit) touchLru(storageKey);
    return hit;
}

function toNodeId(storageKey: string, prefix: string) {
    return storageKey.startsWith(prefix) ? storageKey.slice(prefix.length) : storageKey;
}

/**
 * 落库一个图片 Blob。
 *
 * `compress` 只对**用户从本机上传的图**开启（手机照片、拖入文件、剪贴板粘贴）—— 外网走隧道时
 * 原始图动辄几 MB，压缩能把几十秒压到几秒，这是它存在的唯一理由。
 *
 * **AI 生成的结果、以及超分/裁剪/切分这类基于原图的二次加工，一律传 `compress: false`**：
 * 用户要的是能拿走的原图，重编码成 WebP 属于毁坏交付物 —— 生成图下载回来变成 .webp
 * 就是漏传这个参数造成的。别在生成链路里省这个参数。
 *
 * 服务端已代存的图（persist 路径）**不走这个函数**，见 `storeGeneratedImage`。
 */
export async function uploadImage(input: string | Blob, options: { compress?: boolean; signal?: AbortSignal } = {}): Promise<UploadedImage> {
    // 优先取原始 Blob：字符串 URL 时先下载成字节。
    const source = typeof input === "string" ? await (await fetch(input)).blob() : input;
    // 小图、GIF、解不出来的格式会返回 null，此时按原样上传。
    const blob = (options.compress ?? true) ? (await compressImageBlobForUpload(source))?.blob || source : source;
    const nodeId = nanoid();
    const storageKey = `${IMAGE_KEY_PREFIX}${nodeId}`;
    const rawUrl = `${RAW_PREFIX}${nodeId}`;
    // 缓存 Blob 到本地（L2，带 LRU 淘汰防配额写满），失败也不阻断展示（memory/disk 兜底）。
    await putBlobWithLru(storageKey, blob);
    const prevUrl = objectUrls.get(storageKey);
    const url = URL.createObjectURL(blob);
    if (prevUrl && prevUrl !== url) URL.revokeObjectURL(prevUrl);
    objectUrls.set(storageKey, url);
    markLocalImageReady(storageKey);
    // 宽高/MIME 一律以实际上传的字节为准：压缩件已按 EXIF 摆正，读出来的尺寸就是显示尺寸。
    const meta = await readImageMeta(url);

    // 服务器持久化（PUT 整体覆盖，节点 ID 客户端可控、落在“画布资产”目录）。
    // 成功 → url 升级为可跨浏览器访问的持久 URL；失败 → 带退避重试，仍失败则照实标 localOnly，
    // 维持本机 blob URL（离线可用）。**不能不标**：光退回 blob 会被写库时的地址归一伪装成
    // 服务器地址，节点就成了「卡片在、图空白」的空引用 —— 2026-09 全站 21 处就是这么来的。
    const releaseNet = acquireHighPriorityNetwork();
    try {
        await apiPutRawWithRetry(rawUrl, blob, blob.type || "application/octet-stream", "画布图片", { signal: options.signal });
        negativeCache.delete(storageKey);
        return { url: rawUrl, storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type || meta.mimeType };
    } catch {
        return { url, storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type || meta.mimeType, localOnly: true };
    } finally {
        releaseNet();
    }
}

/**
 * 记录一张**服务端已经存好**的生成图：不上传、不阻塞生成，只用服务端给的元数据登记，
 * 然后**在后台把字节补进本地缓存**。
 *
 * 为什么单开一个函数而不在 `uploadImage` 里加分支：那条路的第一步是 `fetch(input)`，
 * 而 persist 路径下前端根本没有 URL 可 fetch（`dataUrl` 是空串）。空串在浏览器里会被解析成
 * **当前页面地址**，于是 `fetch("")` 拿回的是 SPA 的 index.html —— 曾经就这样把节点写成了
 * `1024x1024 / text/html / 1087 bytes`。分开之后，「没有字节」这件事在类型上就是显式的。
 *
 * ⚠️ **必须补本地缓存**（2026-09-18 补）。一开始这里有意不存本地，想着「字节只在服务端存一份」，
 * 但漏算了预览：大图预览层用的是原图 URL（`metadata.content`），本地没缓存就要经隧道拉
 * 2MB+ 的原图，浏览器**一点点往下画**（隧道 211KB/s，2.26MB 要 11 秒）。
 * 所以这里 fire-and-forget 地补一次：不阻塞生成流程（生成耗时不受影响），
 * 拉回来后写进 IndexedDB，之后 `resolveImageUrl` 命中 L2 直接给 blob URL，预览秒开。
 *
 * 失败不报错也不重试：它只是缓存，`getImageBlob` 仍会走 L3 去服务端取。
 */
export async function storeServerImage(persisted: { serverNodeId: string; serverUrl: string; width: number; height: number; bytes: number; mimeType: string }): Promise<UploadedImage> {
    const storageKey = `${IMAGE_KEY_PREFIX}${persisted.serverNodeId}`;
    negativeCache.delete(storageKey);
    // 后台补缓存：不 await —— 生成流程不该为它多等一秒。
    void cacheImageLocally(storageKey, persisted.serverUrl, persisted.mimeType);
    // 宽高为 0 表示服务端也没读出来（sharp 缺失 / 未知格式）：交给调用方用节点自身尺寸兜底，
    // 不要在这里编一个假尺寸 —— 假尺寸会让节点显示比例出错。
    return {
        url: persisted.serverUrl,
        storageKey,
        width: persisted.width || 0,
        height: persisted.height || 0,
        bytes: persisted.bytes || 0,
        mimeType: persisted.mimeType || "image/png",
    };
}

/**
 * 把服务端上的一张图拉回本地缓存（单飞去重 + 高优先级让路：避免同张新图在隧道里被重复下载）。
 * 拉完立即在内存建好 blob URL —— 刚生成完点开预览与点下载都能直接 0ms 命中本地字节。
 */
function cacheImageLocally(storageKey: string, serverUrl: string, _mimeType?: string): Promise<Blob | null> {
    const existing = inFlightCaches.get(storageKey);
    if (existing) return existing;

    const promise = (async (): Promise<Blob | null> => {
        const releaseNet = acquireHighPriorityNetwork();
        markLocalImageInFlight(storageKey, true);
        try {
            const localBlob = await store.getItem<Blob>(storageKey);
            if (localBlob) {
                touchLru(storageKey, localBlob.size);
                if (!objectUrls.has(storageKey)) objectUrls.set(storageKey, URL.createObjectURL(localBlob));
                markLocalImageReady(storageKey);
                return localBlob;
            }
            const response = await fetch(serverUrl, { credentials: "include" });
            if (!response.ok) return null;
            const blob = await response.blob();
            await putBlobWithLru(storageKey, blob);
            if (!objectUrls.has(storageKey)) {
                objectUrls.set(storageKey, URL.createObjectURL(blob));
            }
            markLocalImageReady(storageKey);
            return blob;
        } catch {
            /* 缓存失败不影响使用：取图时还有 L3 兜底 */
            return null;
        } finally {
            markLocalImageInFlight(storageKey, false);
            releaseNet();
        }
    })().finally(() => {
        if (inFlightCaches.get(storageKey) === promise) inFlightCaches.delete(storageKey);
    });

    inFlightCaches.set(storageKey, promise);
    return promise;
}

/**
 * 极速下载画布图片/音视频：
 * 1. 刚生成/刚上传/已缓存的图片直接读内存或 IndexedDB 本地 Blob → 0ms 秒下、零外网重传；
 * 2. 若刚生成图正在后台拉取本地缓存（inFlightCaches），复用同一条下载流不重复打隧道；
 * 3. 未命中本地的老原图或大视频走 `/api/fs/raw/<id>?download=1&filename=...` 浏览器原生流式下载，
 *    直接落盘并显示浏览器原生进度条，不再用 file-saver XHR 把几十 MB 整份缓存在内存里干等。
 */
export async function downloadCanvasMedia(params: {
    storageKey?: string;
    url: string;
    filename: string;
    isImage?: boolean;
}): Promise<void> {
    const { storageKey, url, filename, isImage } = params;
    if (!url) return;

    if (url.startsWith("blob:") || url.startsWith("data:")) {
        saveAs(url, filename);
        return;
    }

    if (isImage && storageKey) {
        try {
            const localBlob = await store.getItem<Blob>(storageKey);
            if (localBlob) {
                if (!objectUrls.has(storageKey)) {
                    objectUrls.set(storageKey, URL.createObjectURL(localBlob));
                    markLocalImageReady(storageKey);
                }
                saveAs(localBlob, filename);
                return;
            }
        } catch {
            /* IndexedDB 不可用时继续走下方兜底 */
        }

        const pending = inFlightCaches.get(storageKey);
        if (pending) {
            const blob = await pending;
            if (blob) {
                saveAs(blob, filename);
                return;
            }
        }
    }

    if (url.startsWith(RAW_PREFIX)) {
        const sep = url.includes("?") ? "&" : "?";
        const downloadUrl = `${url}${sep}download=1&filename=${encodeURIComponent(filename)}`;
        const link = document.createElement("a");
        link.href = downloadUrl;
        link.download = filename;
        link.rel = "noopener";
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        link.remove();
        return;
    }

    saveAs(url, filename);
}

export async function resolveImageUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    // L1 内存 blob URL（当前会话已加载）。
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    // L2 本地缓存 blob → 重建 blob URL（兼容旧数据/离线）。
    const blob = await store.getItem<Blob>(storageKey);
    if (blob) {
        touchLru(storageKey, blob.size);
        const url = URL.createObjectURL(blob);
        objectUrls.set(storageKey, url);
        markLocalImageReady(storageKey);
        return url;
    }
    // L3 未命中本地：直接返回持久服务器 URL（<img> 可直连，HTTP 缓存 86400s）。
    return `${RAW_PREFIX}${toNodeId(storageKey, IMAGE_KEY_PREFIX)}`;
}

export async function getImageBlob(storageKey: string) {
    // 本地缓存优先。
    const cached = await store.getItem<Blob>(storageKey);
    if (cached) {
        touchLru(storageKey, cached.size);
        return cached;
    }
    // 未命中 → 拉服务器并回填缓存（负缓存防重复 404）。
    if (negativeCache.has(storageKey)) return null;
    try {
        const blob = await apiGetRaw(`${RAW_PREFIX}${toNodeId(storageKey, IMAGE_KEY_PREFIX)}`);
        await putBlobWithLru(storageKey, blob);
        return blob;
    } catch {
        negativeCache.add(storageKey);
        return null;
    }
}

export async function setImageBlob(storageKey: string, blob: Blob) {
    // 覆盖写：服务器 PUT（导入/迁移备份用）+ 本地缓存。
    try {
        await apiPutRaw(`${RAW_PREFIX}${toNodeId(storageKey, IMAGE_KEY_PREFIX)}`, blob, blob.type || "application/octet-stream", "画布图片");
        negativeCache.delete(storageKey);
    } catch {
        // 服务器失败保持本地可用。
    }
    await putBlobWithLru(storageKey, blob);
    const prevUrl = objectUrls.get(storageKey);
    const url = URL.createObjectURL(blob);
    if (prevUrl && prevUrl !== url) URL.revokeObjectURL(prevUrl);
    objectUrls.set(storageKey, url);
    markLocalImageReady(storageKey);
    return url;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }) {
    const url = image.dataUrl || (await resolveImageUrl(image.storageKey, image.url || ""));
    if (!url || url.startsWith("data:")) return url;
    return blobToDataUrl(await (await fetch(url)).blob());
}

export async function deleteStoredImages(keys: Iterable<string>) {
    // 仅做本地驱逐；服务器节点由画布文档的删除流程维护，避免误删跨端引用资产。
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            clearLocalImageState(key);
            removeLru(key);
            negativeCache.delete(key);
            await store.removeItem(key);
        }),
    );
}

export async function cleanupUnusedImages(usedData: unknown) {
    const usedKeys = collectImageStorageKeys(usedData);
    await Promise.all([
        imageLogStore.iterate((value) => {
            collectImageStorageKeys(value, usedKeys);
        }),
        videoLogStore.iterate((value) => {
            collectImageStorageKeys(value, usedKeys);
        }),
    ]);
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (key !== undefined && !usedKeys.has(key)) unused.push(key);
    });
    await deleteStoredImages(unused);
}

export function collectImageStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.startsWith(IMAGE_KEY_PREFIX)) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectImageStorageKeys(child, keys)) : collectImageStorageKeys(item, keys)));
    return keys;
}

export function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(i18n.t("common.imageReadFailed")));
        reader.readAsDataURL(blob);
    });
}