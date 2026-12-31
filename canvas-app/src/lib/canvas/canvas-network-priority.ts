const THUMB_PREFIX = "/api/fs/thumbnail/";
const RAW_PREFIX = "/api/fs/raw/";

let highPriorityCount = 0;
const listeners = new Set<(active: boolean) => void>();
const localReadyIds = new Set<string>();
const localInFlightIds = new Set<string>();

function normalizeAssetId(keyOrUrl?: string): string {
    const value = String(keyOrUrl || "").trim();
    if (!value) return "";
    if (value.startsWith("image:")) return value.slice(6);
    if (value.startsWith(RAW_PREFIX)) return value.slice(RAW_PREFIX.length).split(/[?#]/)[0];
    if (value.startsWith(THUMB_PREFIX)) return value.slice(THUMB_PREFIX.length).split(/[?#]/)[0];
    return value;
}

export function markLocalImageReady(keyOrId?: string): void {
    const id = normalizeAssetId(keyOrId);
    if (!id) return;
    localInFlightIds.delete(id);
    localReadyIds.add(id);
}

export function markLocalImageInFlight(keyOrId: string | undefined, active: boolean): void {
    const id = normalizeAssetId(keyOrId);
    if (!id) return;
    if (active) localInFlightIds.add(id);
    else localInFlightIds.delete(id);
}

export function clearLocalImageState(keyOrId?: string): void {
    const id = normalizeAssetId(keyOrId);
    if (!id) return;
    localReadyIds.delete(id);
    localInFlightIds.delete(id);
}

/** 该原图是否已在内存 blob: 就绪，或正由 storeServerImage 后台拉取（避免 prefetchOriginalImage 二次重拉）。 */
export function hasLocalImageOrInFlight(keyOrUrl?: string): boolean {
    const id = normalizeAssetId(keyOrUrl);
    if (!id) return false;
    return localReadyIds.has(id) || localInFlightIds.has(id);
}

function notify(active: boolean): void {
    listeners.forEach((cb) => cb(active));
}

/**
 * 标记一项高优先级网络任务开始（生图、上传、刚生成原图拉取、打开原图灯箱、下载文件等），
 * 返回幂等释放函数；期间远景 LOD 缩略图后台队列自动让路，避免外网隧道带宽被抢占。
 */
export function acquireHighPriorityNetwork(): () => void {
    let released = false;
    highPriorityCount++;
    if (highPriorityCount === 1) notify(true);
    return () => {
        if (released) return;
        released = true;
        highPriorityCount = Math.max(0, highPriorityCount - 1);
        if (highPriorityCount === 0) notify(false);
    };
}

export function isHighPriorityNetworkActive(): boolean {
    return highPriorityCount > 0;
}

export function subscribeHighPriorityNetwork(listener: (active: boolean) => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/**
 * 判断当前页面是否通过公网域名（如 Cloudflare 隧道）访问：
 * 外网环境下自动收窄后台并发，减少单条隧道的队头阻塞。
 */
export function isExternalOrigin(): boolean {
    if (typeof window === "undefined") return false;
    const host = (window.location.hostname || "").toLowerCase();
    if (!host || host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return false;
    if (host.startsWith("192.168.") || host.startsWith("10.")) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    return true;
}

/** 从 `/api/fs/thumbnail/<id>` URL 提取服务端文件节点 ID（支持去除 query/hash）。 */
export function extractThumbFsNodeId(url: string): string | null {
    if (!url || !url.startsWith(THUMB_PREFIX)) return null;
    const rest = url.slice(THUMB_PREFIX.length).split(/[?#]/)[0].trim();
    if (!rest) return null;
    try {
        return decodeURIComponent(rest);
    } catch {
        return rest;
    }
}
