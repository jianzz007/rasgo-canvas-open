import React, { useEffect, useRef } from "react";

import { canvasThemes, type CanvasBackgroundMode, type CanvasTheme } from "@/lib/canvas-theme";
import {
    extractThumbFsNodeId,
    isExternalOrigin,
    isHighPriorityNetworkActive,
    subscribeHighPriorityNetwork,
} from "@/lib/canvas/canvas-network-priority";
import { computeAdaptiveGridMetrics, type NodeSpatialIndex, type ViewportChannel } from "@/lib/canvas/canvas-viewport-engine";
import { thumbnailUrl, videoPosterUrl } from "@/lib/canvas/thumbnail-url";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type ViewportTransform } from "@/types/canvas";

const SELECTION_BLUE = "#2f80ff";
/** 远景微缩 Mipmap 缓存上限（96px 长边 ≈ 27KB/张，2400 张仅约 60MB，1500+ 节点全屏常驻零抖动）。 */
const MAX_MICRO_THUMB_CACHE = 2400;
/** 中近景高清缩略图缓存上限（单卡屏幕尺寸 > 72px 时同屏仅数十张，绝不发生缓存颠簸）。 */
const MAX_CRISP_THUMB_CACHE = 240;
const MICRO_THUMB_MAX_EDGE = 96;
const CRISP_SCREEN_THRESHOLD = 72;
/** 单张加载并发上限：局域网/本机 12 路，外网隧道自动收窄到 4 路避免挤占主链路。 */
const LOCAL_CONCURRENT_LOD_LOADS = 12;
const EXTERNAL_CONCURRENT_LOD_LOADS = 4;
/** 批量远景微缩图参数：每批 48 张（~150KB/请求），1500 图仅 ~32 次请求即可铺满全景。 */
const MICRO_BATCH_SIZE = 48;
const LOCAL_MICRO_BATCH_CONCURRENCY = 3;
const EXTERNAL_MICRO_BATCH_CONCURRENCY = 2;
const MICRO_CACHE_STORAGE_NAME = "rasgo-micro-thumbs-v1";
/** 瞬时网络/服务抖动失败后的静默重试冷却（15s），避免永久拉黑缩略图。 */
const FAILED_RETRY_COOLDOWN_MS = 15_000;
/** 所有画布卸载后延迟回收远景微缩位图的空闲时间（60s），兼顾切页返回秒开与长期内存释放。 */
const IDLE_CACHE_RELEASE_MS = 60_000;

/** 节点级缩略图 URL 弱引用缓存：避免每帧 60fps 对 1500 个节点重复正则拼接 thumbnailUrl。 */
const nodeThumbUrlCache = new WeakMap<CanvasNodeData, string>();

function resolveNodeThumbUrl(node: CanvasNodeData): string {
    const cached = nodeThumbUrlCache.get(node);
    if (cached !== undefined) return cached;
    const url =
        node.type === CanvasNodeType.Video
            ? videoPosterUrl(node.metadata?.content, node.metadata?.storageKey, node.metadata?.localOnly)
            : node.metadata?.uploading
              ? node.metadata?.uploadPreview || node.metadata?.content || ""
              : thumbnailUrl(node.metadata?.content || "", node.metadata?.storageKey, node.metadata?.localOnly);
    nodeThumbUrlCache.set(node, url);
    return url;
}

type MicroEntry = {
    source: HTMLCanvasElement;
    width: number;
    height: number;
    lastUsed: number;
    lastFrame: number;
};

type CrispEntry = {
    img: HTMLImageElement;
    width: number;
    height: number;
    lastUsed: number;
    lastFrame: number;
};

type DrawableThumb = {
    source: CanvasImageSource;
    width: number;
    height: number;
};

function createMicroMipmapFromSource(
    source: CanvasImageSource,
    iw: number,
    ih: number,
): { source: HTMLCanvasElement; width: number; height: number } | null {
    if (!iw || !ih) return null;
    const scale = Math.min(1, MICRO_THUMB_MAX_EDGE / Math.max(iw, ih));
    const w = Math.max(1, Math.round(iw * scale));
    const h = Math.max(1, Math.round(ih * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "medium";
    ctx.drawImage(source, 0, 0, w, h);
    return { source: canvas, width: w, height: h };
}

function createMicroMipmap(img: HTMLImageElement): { source: HTMLCanvasElement; width: number; height: number } | null {
    return createMicroMipmapFromSource(img, img.naturalWidth, img.naturalHeight);
}

async function decodeBlobToMicroMipmap(blob: Blob): Promise<{ source: HTMLCanvasElement; width: number; height: number } | null> {
    if (typeof createImageBitmap === "function") {
        let bmp: ImageBitmap | null = null;
        try {
            bmp = await createImageBitmap(blob);
            return createMicroMipmapFromSource(bmp, bmp.width, bmp.height);
        } catch {
            return null;
        } finally {
            bmp?.close();
        }
    }
    return new Promise((resolve) => {
        const objUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.decoding = "async";
        img.onload = () => {
            const mip = createMicroMipmap(img);
            URL.revokeObjectURL(objUrl);
            resolve(mip);
        };
        img.onerror = () => {
            URL.revokeObjectURL(objUrl);
            resolve(null);
        };
        img.src = objUrl;
    });
}

function base64ToWebpBlob(b64: string): Blob {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "image/webp" });
}

let microCacheStoragePromise: Promise<Cache | null> | null = null;
function openMicroCacheStorage(): Promise<Cache | null> {
    if (microCacheStoragePromise) return microCacheStoragePromise;
    if (typeof window === "undefined" || !("caches" in window)) {
        microCacheStoragePromise = Promise.resolve(null);
        return microCacheStoragePromise;
    }
    microCacheStoragePromise = window.caches.open(MICRO_CACHE_STORAGE_NAME).catch(() => null);
    return microCacheStoragePromise;
}

function microCacheKey(nodeId: string): string {
    return `/__rasgo_micro_thumb__/${encodeURIComponent(nodeId)}`;
}

type PendingLoadCandidate = {
    url: string;
    keepCrisp: boolean;
    distSq: number;
};

/**
 * 三级 Mipmap LOD 缩略图缓存：
 * - L1 内存 micro 96px（上限 2400）：1500+ 节点全景常驻，零逐出抖动、blit 极快；
 * - L2 浏览器 CacheStorage（跨刷新持久化 128px 微缩图）：二次打开零网络流量；
 * - L3 服务端批量微缩图（POST /api/fs/micro-thumbs，48 张/批）：外网冷开流量直降 10 倍；
 * - 中近景 crisp 640px（上限 240）按需拉取；生图/上传/看大图/下载期间自动让路释放外网带宽。
 */
class LodImageCache {
    private readonly micro = new Map<string, MicroEntry>();
    private readonly crisp = new Map<string, CrispEntry>();
    private readonly inFlight = new Set<string>();
    private readonly queued = new Map<string, boolean>();
    private readonly microBatchQueued = new Map<string, string>(); // url -> fsNodeId
    private readonly framePending = new Map<string, PendingLoadCandidate>();
    private readonly failedAt = new Map<string, number>();
    private activeBatches = 0;
    private batchEndpointSupported = true;
    private clock = 0;
    private frameId = 0;
    private readonly onReadyCallbacks = new Set<() => void>();
    private notifyTimer: number | null = null;
    private idleCleanupTimer: number | null = null;
    private priorityUnsub: (() => void) | null = null;

    private maxSingleLoads(): number {
        return isExternalOrigin() ? EXTERNAL_CONCURRENT_LOD_LOADS : LOCAL_CONCURRENT_LOD_LOADS;
    }

    private maxBatchConcurrency(): number {
        return isExternalOrigin() ? EXTERNAL_MICRO_BATCH_CONCURRENCY : LOCAL_MICRO_BATCH_CONCURRENCY;
    }

    beginFrame(): void {
        this.frameId++;
        this.framePending.clear();
    }

    /** 帧末按离视口中心由近及远刷新待加载队列：远景服务端微缩图走批量接口 + CacheStorage，其余走单图受控并发。 */
    flushFrameQueue(): void {
        if (this.framePending.size === 0) return;
        const candidates = Array.from(this.framePending.values());
        candidates.sort((a, b) => a.distSq - b.distSq);
        this.queued.clear();
        this.microBatchQueued.clear();

        for (let i = 0; i < candidates.length; i++) {
            const item = candidates[i];
            if (this.inFlight.has(item.url)) continue;
            const fsId = !item.keepCrisp && this.batchEndpointSupported ? extractThumbFsNodeId(item.url) : null;
            if (fsId) {
                this.microBatchQueued.set(item.url, fsId);
            } else {
                this.queued.set(item.url, item.keepCrisp);
            }
        }
        this.framePending.clear();

        if (!isHighPriorityNetworkActive()) {
            this.pumpMicroBatches();
            this.pumpQueue();
        }
    }

    subscribe(cb: () => void): () => void {
        if (this.idleCleanupTimer !== null) {
            window.clearTimeout(this.idleCleanupTimer);
            this.idleCleanupTimer = null;
        }
        if (!this.priorityUnsub) {
            this.priorityUnsub = subscribeHighPriorityNetwork((active) => {
                if (!active && this.onReadyCallbacks.size > 0) {
                    // 高优先级传输（生图/看大图/下载）结束后立即恢复后台微缩图补齐。
                    this.pumpMicroBatches();
                    this.pumpQueue();
                }
            });
        }
        this.onReadyCallbacks.add(cb);
        return () => {
            this.onReadyCallbacks.delete(cb);
            if (this.onReadyCallbacks.size === 0) {
                this.crisp.clear();
                this.queued.clear();
                this.microBatchQueued.clear();
                if (this.idleCleanupTimer !== null) window.clearTimeout(this.idleCleanupTimer);
                this.idleCleanupTimer = window.setTimeout(() => {
                    this.idleCleanupTimer = null;
                    if (this.onReadyCallbacks.size > 0) return;
                    for (const entry of this.micro.values()) {
                        entry.source.width = 0;
                        entry.source.height = 0;
                    }
                    this.micro.clear();
                    this.failedAt.clear();
                }, IDLE_CACHE_RELEASE_MS);
            }
        };
    }

    get(url: string, needCrisp: boolean, allowQueueLoad: boolean, distSq: number): DrawableThumb | null {
        const frame = this.frameId;

        if (needCrisp) {
            const c = this.crisp.get(url);
            if (c) {
                c.lastUsed = ++this.clock;
                c.lastFrame = frame;
                return { source: c.img, width: c.width, height: c.height };
            }
        }

        const m = this.micro.get(url);
        if (m) {
            m.lastUsed = ++this.clock;
            m.lastFrame = frame;
            if (needCrisp && allowQueueLoad) {
                this.collectPending(url, true, distSq);
            }
            return { source: m.source, width: m.width, height: m.height };
        }

        if (allowQueueLoad) {
            this.collectPending(url, needCrisp, distSq);
        }
        return null;
    }

    private isCoolingDown(url: string): boolean {
        const ts = this.failedAt.get(url);
        if (ts === undefined) return false;
        if (Date.now() - ts < FAILED_RETRY_COOLDOWN_MS) return true;
        this.failedAt.delete(url);
        return false;
    }

    private collectPending(url: string, keepCrisp: boolean, distSq: number): void {
        if (this.inFlight.has(url) || this.isCoolingDown(url)) return;
        const prev = this.framePending.get(url);
        if (!prev) {
            this.framePending.set(url, { url, keepCrisp, distSq });
        } else {
            if (keepCrisp) prev.keepCrisp = true;
            if (distSq < prev.distSq) prev.distSq = distSq;
        }
    }

    private storeMicroMip(url: string, mip: { source: HTMLCanvasElement; width: number; height: number }): void {
        const frame = this.frameId;
        if (this.micro.has(url)) {
            mip.source.width = 0;
            mip.source.height = 0;
            return;
        }
        const evicted = this.evictOldest(this.micro, MAX_MICRO_THUMB_CACHE, frame);
        if (evicted) {
            evicted.source.width = 0;
            evicted.source.height = 0;
        }
        this.micro.set(url, { ...mip, lastUsed: ++this.clock, lastFrame: frame });
    }

    private pumpMicroBatches(): void {
        if (!this.batchEndpointSupported || isHighPriorityNetworkActive()) return;
        const maxBatches = this.maxBatchConcurrency();

        while (this.activeBatches < maxBatches && this.microBatchQueued.size > 0) {
            const batch: Array<{ url: string; id: string }> = [];
            for (const [url, id] of this.microBatchQueued) {
                this.microBatchQueued.delete(url);
                if (this.inFlight.has(url) || this.micro.has(url) || this.isCoolingDown(url)) continue;
                this.inFlight.add(url);
                batch.push({ url, id });
                if (batch.length >= MICRO_BATCH_SIZE) break;
            }
            if (batch.length === 0) break;
            this.activeBatches++;
            void this.runMicroBatch(batch).finally(() => {
                this.activeBatches = Math.max(0, this.activeBatches - 1);
                this.pumpMicroBatches();
                this.pumpQueue();
            });
        }
    }

    private async runMicroBatch(batch: Array<{ url: string; id: string }>): Promise<void> {
        const cacheStorage = await openMicroCacheStorage();
        const networkMisses: Array<{ url: string; id: string }> = [];
        let anyLoaded = false;

        // 1. 先查浏览器 CacheStorage（跨刷新持久化，零外网流量）
        if (cacheStorage) {
            await Promise.all(
                batch.map(async (item) => {
                    try {
                        const hit = await cacheStorage.match(microCacheKey(item.id));
                        if (hit && hit.ok) {
                            const blob = await hit.blob();
                            const mip = await decodeBlobToMicroMipmap(blob);
                            if (mip) {
                                this.storeMicroMip(item.url, mip);
                                this.inFlight.delete(item.url);
                                anyLoaded = true;
                                return;
                            }
                        }
                    } catch {
                        /* 忽略单条本地缓存异常，回落网络批量取 */
                    }
                    networkMisses.push(item);
                }),
            );
            if (anyLoaded) this.scheduleNotify();
        } else {
            networkMisses.push(...batch);
        }

        if (networkMisses.length === 0) return;

        // 2. 命中高优先级网络让路时，把尚未发出的网络批次放回队列尾等待恢复
        if (isHighPriorityNetworkActive()) {
            for (const item of networkMisses) {
                this.inFlight.delete(item.url);
                this.microBatchQueued.set(item.url, item.id);
            }
            return;
        }

        // 3. 批量请求 128px 微缩图（1 次 HTTP 拉 48 张，~150KB）
        try {
            const resp = await fetch("/api/fs/micro-thumbs", {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ids: networkMisses.map((x) => x.id) }),
            });
            if (resp.status === 404 || resp.status === 405) {
                // 服务端尚未重启启用新接口时自动无缝降级为单图 /api/fs/thumbnail/<id>，零报错不白屏。
                this.batchEndpointSupported = false;
                for (const item of networkMisses) {
                    this.inFlight.delete(item.url);
                    this.queued.set(item.url, false);
                }
                return;
            }
            if (!resp.ok) {
                const now = Date.now();
                for (const item of networkMisses) {
                    this.inFlight.delete(item.url);
                    this.failedAt.set(item.url, now);
                }
                return;
            }
            const json = (await resp.json()) as { ok?: boolean; items?: Record<string, string> };
            const items = json?.items || {};
            let batchDecoded = false;

            await Promise.all(
                networkMisses.map(async (item) => {
                    try {
                        const b64 = items[item.id];
                        if (!b64) {
                            // 服务端没出 micro（如特殊格式/跳过）：降级走单图一次兜底
                            this.queued.set(item.url, false);
                            return;
                        }
                        const blob = base64ToWebpBlob(b64);
                        const mip = await decodeBlobToMicroMipmap(blob);
                        if (mip) {
                            this.storeMicroMip(item.url, mip);
                            this.failedAt.delete(item.url);
                            batchDecoded = true;
                            if (cacheStorage) {
                                void cacheStorage
                                    .put(
                                        microCacheKey(item.id),
                                        new Response(blob, { headers: { "Content-Type": "image/webp" } }),
                                    )
                                    .catch(() => {});
                            }
                        } else {
                            this.failedAt.set(item.url, Date.now());
                        }
                    } finally {
                        this.inFlight.delete(item.url);
                    }
                }),
            );
            if (batchDecoded) this.scheduleNotify();
        } catch {
            const now = Date.now();
            for (const item of networkMisses) {
                this.inFlight.delete(item.url);
                this.failedAt.set(item.url, now);
            }
        }
    }

    private pumpQueue(): void {
        if (isHighPriorityNetworkActive()) return;
        const limit = this.maxSingleLoads();
        while (this.inFlight.size < limit && this.queued.size > 0) {
            const next = this.queued.entries().next().value as [string, boolean] | undefined;
            if (!next) break;
            const [url, keepCrisp] = next;
            this.queued.delete(url);
            if (this.inFlight.has(url) || this.isCoolingDown(url)) continue;
            if (!keepCrisp && this.micro.has(url)) continue;
            if (keepCrisp && this.crisp.has(url)) continue;
            this.startLoad(url, keepCrisp);
        }
    }

    private startLoad(url: string, keepCrisp: boolean): void {
        this.inFlight.add(url);
        const img = new Image();
        img.decoding = "async";

        const finish = (ok: boolean) => {
            this.inFlight.delete(url);
            if (!ok || !img.naturalWidth || !img.naturalHeight) {
                this.failedAt.set(url, Date.now());
                this.pumpQueue();
                return;
            }
            this.failedAt.delete(url);
            const frame = this.frameId;
            if (!this.micro.has(url)) {
                const mip = createMicroMipmap(img);
                if (mip) this.storeMicroMip(url, mip);
            }
            if (keepCrisp) {
                this.evictOldest(this.crisp, MAX_CRISP_THUMB_CACHE, frame);
                this.crisp.set(url, {
                    img,
                    width: img.naturalWidth,
                    height: img.naturalHeight,
                    lastUsed: ++this.clock,
                    lastFrame: frame,
                });
            }
            this.scheduleNotify();
            this.pumpQueue();
        };

        img.onload = () => finish(true);
        img.onerror = () => finish(false);
        img.src = url;
    }

    private evictOldest<T extends { lastUsed: number; lastFrame: number }>(map: Map<string, T>, limit: number, currentFrame: number): T | null {
        if (map.size < limit) return null;
        let oldestKey: string | null = null;
        let oldestEntry: T | null = null;
        let oldestClock = Infinity;
        for (const [key, entry] of map) {
            // 保护当前帧正在绘制的条目不被逐出，彻底杜绝可见集合大于缓存容量时的循环闪烁。
            if (entry.lastFrame === currentFrame) continue;
            if (entry.lastUsed < oldestClock) {
                oldestClock = entry.lastUsed;
                oldestKey = key;
                oldestEntry = entry;
            }
        }
        if (oldestKey) map.delete(oldestKey);
        return oldestEntry;
    }

    private scheduleNotify(): void {
        if (this.notifyTimer !== null) return;
        // 批量加载期间以 ~48ms 合并重绘，让上千张图平滑分批浮现，不抢占 60fps 交互帧。
        this.notifyTimer = window.setTimeout(() => {
            this.notifyTimer = null;
            requestAnimationFrame(() => {
                this.onReadyCallbacks.forEach((cb) => cb());
            });
        }, 48);
    }
}

const sharedLodImageCache = new LodImageCache();

/**
 * 自适应背景网格画布（Canvas2D）：
 * 订阅 ViewportChannel 在缩放/平移的每一帧直接重绘，零 React 重渲染；
 * 网格间距随缩放自动倍增（48 → 96 → 192 → 384），消除缩放到 5% 时的密纹闪烁与 CSS 全屏重绘开销。
 */
export const CanvasAdaptiveGrid = React.memo(function CanvasAdaptiveGrid({
    channel,
    mode,
    viewportSize,
}: {
    channel: ViewportChannel;
    mode: CanvasBackgroundMode;
    viewportSize: { width: number; height: number };
}) {
    const colorTheme = useThemeStore((state) => state.theme);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const redrawRef = useRef<(() => void) | null>(null);
    const propsRef = useRef({ mode, theme: canvasThemes[colorTheme], width: viewportSize.width, height: viewportSize.height });
    propsRef.current = { mode, theme: canvasThemes[colorTheme], width: viewportSize.width, height: viewportSize.height };

    useEffect(() => {
        if (mode === "blank") return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d", { alpha: true });
        if (!ctx) return;

        let lastPixelW = 0;
        let lastPixelH = 0;
        let lastDpr = 1;

        const draw = (viewport: ViewportTransform) => {
            const { mode: activeMode, theme, width, height } = propsRef.current;
            if (activeMode === "blank" || width <= 0 || height <= 0) return;

            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const pixelW = Math.max(1, Math.round(width * dpr));
            const pixelH = Math.max(1, Math.round(height * dpr));
            if (pixelW !== lastPixelW || pixelH !== lastPixelH || dpr !== lastDpr) {
                canvas.width = pixelW;
                canvas.height = pixelH;
                lastPixelW = pixelW;
                lastPixelH = pixelH;
                lastDpr = dpr;
            }

            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, width, height);

            const { stepPx, alpha, dotRadius } = computeAdaptiveGridMetrics(viewport.k, 48);
            const offsetX = ((viewport.x % stepPx) + stepPx) % stepPx;
            const offsetY = ((viewport.y % stepPx) + stepPx) % stepPx;

            ctx.save();
            ctx.globalAlpha = alpha;
            if (activeMode === "dots") {
                ctx.fillStyle = theme.canvas.dot;
                const size = dotRadius * 2;
                const half = dotRadius;
                ctx.beginPath();
                for (let x = offsetX; x < width + stepPx; x += stepPx) {
                    const rx = x - half;
                    for (let y = offsetY; y < height + stepPx; y += stepPx) {
                        ctx.rect(rx, y - half, size, size);
                    }
                }
                ctx.fill();
            } else {
                ctx.strokeStyle = theme.canvas.line;
                ctx.lineWidth = 1;
                ctx.beginPath();
                for (let x = offsetX; x < width + stepPx; x += stepPx) {
                    const sx = Math.round(x) + 0.5;
                    ctx.moveTo(sx, 0);
                    ctx.lineTo(sx, height);
                }
                for (let y = offsetY; y < height + stepPx; y += stepPx) {
                    const sy = Math.round(y) + 0.5;
                    ctx.moveTo(0, sy);
                    ctx.lineTo(width, sy);
                }
                ctx.stroke();
            }
            ctx.restore();
        };

        const redraw = () => draw(channel.get());
        redrawRef.current = redraw;
        redraw();
        const unsub = channel.subscribe((vp) => draw(vp));
        return () => {
            unsub();
            if (redrawRef.current === redraw) redrawRef.current = null;
        };
    }, [channel, mode]);

    useEffect(() => {
        redrawRef.current?.();
    }, [colorTheme, viewportSize.height, viewportSize.width]);

    if (mode === "blank") return null;

    return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" style={{ width: "100%", height: "100%" }} aria-hidden />;
});

export type CanvasDragPreview = {
    ids: ReadonlySet<string>;
    dx: number;
    dy: number;
} | null;

export type CanvasLodLayerProps = {
    channel: ViewportChannel;
    viewportSize: { width: number; height: number };
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    nodeById: ReadonlyMap<string, CanvasNodeData>;
    spatialIndex: NodeSpatialIndex;
    selectedNodeIds: ReadonlySet<string>;
    relatedNodeIds: ReadonlySet<string>;
    relatedConnectionIds: ReadonlySet<string>;
    selectedConnectionId: string | null;
    activeNodeId: string | null;
    /** 节点拖拽期命令式位移叠加，免去 60fps 全量 setNodes 与重建空间索引。 */
    dragPreviewRef?: React.RefObject<CanvasDragPreview>;
    /** 是否由本层接管节点绘制（高密度 / 远景 / 交互期）。 */
    renderNodesRef: React.RefObject<boolean>;
    /** 是否由本层接管连线绘制（LOD 模式或可见连线较多时）。 */
    renderConnectionsRef: React.RefObject<boolean>;
    /** 外部可在同一帧强制触发重绘（例如 DOM→LOD 切换瞬间零闪白）。 */
    redrawFnRef?: React.MutableRefObject<(() => void) | null>;
};

/**
 * Canvas2D 高密度 LOD 与连线层：
 * - 1500+ 节点缩小时单次重绘仅 1~2ms（60~120fps），完全规避数万 DOM 节点与图层光栅化瓶颈；
 * - 图像节点复用两级 Mipmap 缩略图缓存绘制圆角缩略图，5% 全景下横竖图均清晰呈现且零闪烁。
 */
export const CanvasLodLayer = React.memo(function CanvasLodLayer({
    channel,
    viewportSize,
    nodes,
    connections,
    nodeById,
    spatialIndex,
    selectedNodeIds,
    relatedNodeIds,
    relatedConnectionIds,
    selectedConnectionId,
    activeNodeId,
    dragPreviewRef,
    renderNodesRef,
    renderConnectionsRef,
    redrawFnRef,
}: CanvasLodLayerProps) {
    const colorTheme = useThemeStore((state) => state.theme);
    const canvasRef = useRef<HTMLCanvasElement>(null);

    const stateRef = useRef({
        theme: canvasThemes[colorTheme],
        isDark: colorTheme === "dark",
        viewportSize,
        nodes,
        connections,
        nodeById,
        spatialIndex,
        selectedNodeIds,
        relatedNodeIds,
        relatedConnectionIds,
        selectedConnectionId,
        activeNodeId,
    });

    stateRef.current = {
        theme: canvasThemes[colorTheme],
        isDark: colorTheme === "dark",
        viewportSize,
        nodes,
        connections,
        nodeById,
        spatialIndex,
        selectedNodeIds,
        relatedNodeIds,
        relatedConnectionIds,
        selectedConnectionId,
        activeNodeId,
    };

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d", { alpha: true });
        if (!ctx) return;

        let lastPixelW = 0;
        let lastPixelH = 0;
        let lastDpr = 1;
        let wasDrawn = false;

        const draw = (viewport: ViewportTransform, interacting: boolean) => {
            const drawNodes = Boolean(renderNodesRef.current);
            const drawConnections = Boolean(renderConnectionsRef.current);
            const { viewportSize: size } = stateRef.current;
            const width = size.width;
            const height = size.height;

            if ((!drawNodes && !drawConnections) || width <= 0 || height <= 0) {
                if (wasDrawn && lastPixelW > 0 && lastPixelH > 0) {
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.clearRect(0, 0, lastPixelW, lastPixelH);
                    wasDrawn = false;
                }
                return;
            }

            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const pixelW = Math.max(1, Math.round(width * dpr));
            const pixelH = Math.max(1, Math.round(height * dpr));
            if (pixelW !== lastPixelW || pixelH !== lastPixelH || dpr !== lastDpr) {
                canvas.width = pixelW;
                canvas.height = pixelH;
                lastPixelW = pixelW;
                lastPixelH = pixelH;
                lastDpr = dpr;
            }

            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, width, height);
            wasDrawn = true;

            const s = stateRef.current;
            const dragPreview = dragPreviewRef?.current ?? null;
            const k = viewport.k;
            const viewLeft = -viewport.x / k;
            const viewTop = -viewport.y / k;
            const viewRight = viewLeft + width / k;
            const viewBottom = viewTop + height / k;

            // 1. 绘制连线（在节点之下）
            if (drawConnections && s.connections.length > 0) {
                drawConnectionsPass(ctx, viewport, viewLeft, viewTop, viewRight, viewBottom, s, dragPreview);
            }

            // 2. 绘制节点（先画 Group 容器，再画普通节点，最后画选中节点保持正确 Z-order）
            if (drawNodes) {
                sharedLodImageCache.beginFrame();
                const padX = dragPreview ? Math.abs(dragPreview.dx) : 0;
                const padY = dragPreview ? Math.abs(dragPreview.dy) : 0;
                const visible = s.spatialIndex.queryRect(viewLeft - padX, viewTop - padY, viewRight + padX, viewBottom + padY);
                if (visible.length === 0) return;

                const groups: CanvasNodeData[] = [];
                const normal: CanvasNodeData[] = [];
                const selected: CanvasNodeData[] = [];
                for (let i = 0; i < visible.length; i++) {
                    const n = visible[i];
                    if (n.type === CanvasNodeType.Group) groups.push(n);
                    else if (s.selectedNodeIds.has(n.id)) selected.push(n);
                    else normal.push(n);
                }

                // 交互高速缩放时暂停发起新图片网络请求，仅绘制已缓存 Mipmap，停稳后自动补齐剩余缩略图。
                const allowImageLoad = !interacting && !dragPreview;
                const centerX = width * 0.5;
                const centerY = height * 0.5;

                for (let i = 0; i < groups.length; i++) {
                    drawSingleNode(ctx, groups[i], viewport, s, allowImageLoad, centerX, centerY, dragPreview);
                }
                for (let i = 0; i < normal.length; i++) {
                    drawSingleNode(ctx, normal[i], viewport, s, allowImageLoad, centerX, centerY, dragPreview);
                }
                for (let i = 0; i < selected.length; i++) {
                    drawSingleNode(ctx, selected[i], viewport, s, allowImageLoad, centerX, centerY, dragPreview);
                }
                if (allowImageLoad) {
                    sharedLodImageCache.flushFrameQueue();
                }
            }
        };

        const redrawNow = () => draw(channel.get(), channel.isInteracting());
        if (redrawFnRef) redrawFnRef.current = redrawNow;

        redrawNow();
        const unsubViewport = channel.subscribe((vp, interacting) => draw(vp, interacting));
        const unsubImages = sharedLodImageCache.subscribe(() => {
            if (renderNodesRef.current) redrawNow();
        });

        return () => {
            unsubViewport();
            unsubImages();
            if (redrawFnRef && redrawFnRef.current === redrawNow) {
                redrawFnRef.current = null;
            }
        };
    }, [channel, redrawFnRef, renderConnectionsRef, renderNodesRef]);

    // 当业务数据（节点位置、选中态、连线、主题、画布尺寸）变化时立即刷新当前画面
    useEffect(() => {
        redrawFnRef?.current?.();
    }, [
        activeNodeId,
        colorTheme,
        connections,
        nodeById,
        nodes,
        redrawFnRef,
        relatedConnectionIds,
        relatedNodeIds,
        selectedConnectionId,
        selectedNodeIds,
        spatialIndex,
        viewportSize.height,
        viewportSize.width,
    ]);

    return (
        <canvas
            ref={canvasRef}
            className="pointer-events-none absolute inset-0 z-[1] h-full w-full"
            style={{ width: "100%", height: "100%" }}
            aria-hidden
        />
    );
});

type DrawState = {
    theme: CanvasTheme;
    isDark: boolean;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    nodeById: ReadonlyMap<string, CanvasNodeData>;
    selectedNodeIds: ReadonlySet<string>;
    relatedNodeIds: ReadonlySet<string>;
    relatedConnectionIds: ReadonlySet<string>;
    selectedConnectionId: string | null;
    activeNodeId: string | null;
};

function drawConnectionsPass(
    ctx: CanvasRenderingContext2D,
    viewport: ViewportTransform,
    viewLeft: number,
    viewTop: number,
    viewRight: number,
    viewBottom: number,
    state: DrawState,
    dragPreview: CanvasDragPreview,
) {
    const k = viewport.k;
    const vx = viewport.x;
    const vy = viewport.y;
    const margin = 120;
    const { connections, nodeById, selectedConnectionId, relatedConnectionIds, theme } = state;

    const activeConns: Array<{ x1: number; y1: number; cx1: number; cx2: number; x2: number; y2: number }> = [];

    ctx.save();
    ctx.strokeStyle = theme.node.muted;
    ctx.globalAlpha = k < 0.16 ? 0.45 : 0.72;
    ctx.lineWidth = Math.max(0.85, Math.min(2.2, 2 * k));
    ctx.beginPath();

    for (let i = 0; i < connections.length; i++) {
        const conn = connections[i];
        const from = nodeById.get(conn.fromNodeId);
        const to = nodeById.get(conn.toNodeId);
        if (!from || !to) continue;

        const fromDx = dragPreview && dragPreview.ids.has(from.id) ? dragPreview.dx : 0;
        const fromDy = dragPreview && dragPreview.ids.has(from.id) ? dragPreview.dy : 0;
        const toDx = dragPreview && dragPreview.ids.has(to.id) ? dragPreview.dx : 0;
        const toDy = dragPreview && dragPreview.ids.has(to.id) ? dragPreview.dy : 0;

        const wx1 = from.position.x + fromDx + from.width;
        const wy1 = from.position.y + fromDy + from.height * 0.5;
        const wx2 = to.position.x + toDx;
        const wy2 = to.position.y + toDy + to.height * 0.5;

        const minX = (wx1 < wx2 ? wx1 : wx2) - margin;
        const maxX = (wx1 > wx2 ? wx1 : wx2) + margin;
        const minY = (wy1 < wy2 ? wy1 : wy2) - margin;
        const maxY = (wy1 > wy2 ? wy1 : wy2) + margin;
        if (maxX < viewLeft || minX > viewRight || maxY < viewTop || minY > viewBottom) continue;

        const dx = Math.abs(wx2 - wx1);
        const curvature = Math.max(dx * 0.5, 50);
        const sx1 = vx + wx1 * k;
        const sy1 = vy + wy1 * k;
        const sx2 = vx + wx2 * k;
        const sy2 = vy + wy2 * k;
        const scx1 = vx + (wx1 + curvature) * k;
        const scx2 = vx + (wx2 - curvature) * k;

        if (conn.id === selectedConnectionId || relatedConnectionIds.has(conn.id)) {
            activeConns.push({ x1: sx1, y1: sy1, cx1: scx1, cx2: scx2, x2: sx2, y2: sy2 });
            continue;
        }

        ctx.moveTo(sx1, sy1);
        ctx.bezierCurveTo(scx1, sy1, scx2, sy2, sx2, sy2);
    }
    ctx.stroke();

    if (activeConns.length > 0) {
        ctx.strokeStyle = theme.node.activeStroke;
        ctx.globalAlpha = 1;
        ctx.lineWidth = Math.max(1.5, Math.min(3.2, 3 * k));
        ctx.beginPath();
        for (let i = 0; i < activeConns.length; i++) {
            const c = activeConns[i];
            ctx.moveTo(c.x1, c.y1);
            ctx.bezierCurveTo(c.cx1, c.y1, c.cx2, c.y2, c.x2, c.y2);
        }
        ctx.stroke();
    }
    ctx.restore();
}

function drawSingleNode(
    ctx: CanvasRenderingContext2D,
    node: CanvasNodeData,
    viewport: ViewportTransform,
    state: DrawState,
    allowImageLoad: boolean,
    centerX: number,
    centerY: number,
    dragPreview: CanvasDragPreview,
) {
    const k = viewport.k;
    const offsetX = dragPreview && dragPreview.ids.has(node.id) ? dragPreview.dx : 0;
    const offsetY = dragPreview && dragPreview.ids.has(node.id) ? dragPreview.dy : 0;
    const sx = viewport.x + (node.position.x + offsetX) * k;
    const sy = viewport.y + (node.position.y + offsetY) * k;
    const sw = node.width * k;
    const sh = node.height * k;

    if (sw < 0.75 && sh < 0.75) return;

    const { theme, isDark, selectedNodeIds, relatedNodeIds, activeNodeId } = state;
    const isSelected = selectedNodeIds.has(node.id);
    const isRelated = relatedNodeIds.has(node.id);
    const isFocusRelated = activeNodeId === node.id;
    const isMarked = Boolean(node.metadata?.marked);
    const isHighlighted = isSelected || isFocusRelated || isMarked;
    const isGroup = node.type === CanvasNodeType.Group;

    // 极微尘尺度（单卡 < 6px）退化为中性灰/高亮矩形，绝不使用绿色 minimap 块。
    if (sw < 6 || sh < 6) {
        const w = Math.max(sw, 2);
        const h = Math.max(sh, 2);
        if (isGroup) {
            ctx.strokeStyle = isHighlighted ? SELECTION_BLUE : theme.node.stroke;
            ctx.lineWidth = 1;
            ctx.strokeRect(sx, sy, w, h);
            return;
        }
        if (isHighlighted) {
            ctx.fillStyle = SELECTION_BLUE;
        } else if (node.metadata?.status === "error") {
            ctx.fillStyle = "#ef4444";
        } else {
            ctx.fillStyle = theme.node.fill;
        }
        ctx.fillRect(sx, sy, w, h);
        return;
    }

    const radius = Math.min(16 * k, sw * 0.25, sh * 0.25, 16);
    const hasImageContent = node.type === CanvasNodeType.Image && Boolean(node.metadata?.content || node.metadata?.uploadPreview);
    const hasVideoContent = node.type === CanvasNodeType.Video && Boolean(node.metadata?.content);

    // 编组虚线容器
    if (isGroup) {
        ctx.save();
        traceRoundedRect(ctx, sx, sy, sw, sh, radius);
        ctx.fillStyle = isDark ? "rgba(26,26,26,0.38)" : "rgba(255,255,255,0.42)";
        ctx.fill();
        ctx.setLineDash([Math.max(3, 6 * k), Math.max(3, 6 * k)]);
        ctx.strokeStyle = isHighlighted ? SELECTION_BLUE : theme.node.stroke;
        ctx.lineWidth = Math.max(0.75, (isMarked ? 2.5 : isHighlighted ? 1.5 : 1) * k);
        ctx.stroke();
        ctx.restore();
        return;
    }

    // 图片与视频节点：5%–6% 视角下的横图/视频均直接用 96px 微缩 Mipmap 绘出真实缩略图/首帧封面。
    if ((hasImageContent || hasVideoContent) && node.metadata?.status !== "loading" && node.metadata?.status !== "error") {
        const url = resolveNodeThumbUrl(node);
        const needCrisp = Math.max(sw, sh) > CRISP_SCREEN_THRESHOLD;
        const dx = sx + sw * 0.5 - centerX;
        const dy = sy + sh * 0.5 - centerY;
        const thumb = url ? sharedLodImageCache.get(url, needCrisp, allowImageLoad, dx * dx + dy * dy) : null;

        if (thumb) {
            if (radius >= 2.5) {
                ctx.save();
                traceRoundedRect(ctx, sx, sy, sw, sh, radius);
                ctx.clip();
                if (hasVideoContent) {
                    ctx.fillStyle = "#0a0a0a";
                    ctx.fillRect(sx, sy, sw, sh);
                }
                drawImageFitted(ctx, thumb, sx, sy, sw, sh, Boolean(node.metadata?.freeResize));
                ctx.restore();
            } else {
                if (hasVideoContent) {
                    ctx.fillStyle = "#0a0a0a";
                    ctx.fillRect(sx, sy, sw, sh);
                }
                // 极小圆角（如 5%~10% 远景 < 2.5px）免 clip/save/restore，1500 张微缩图绘制耗时直降一半。
                drawImageFitted(ctx, thumb, sx, sy, sw, sh, Boolean(node.metadata?.freeResize));
            }
        } else {
            // 未就绪时的中性卡片底色（视频深黑底、图片中性灰底，不闪烁、不变绿）
            ctx.fillStyle = hasVideoContent ? "#121214" : theme.node.fill;
            if (radius >= 2.5) {
                ctx.beginPath();
                traceRoundedRect(ctx, sx, sy, sw, sh, radius);
                ctx.fill();
            } else {
                ctx.fillRect(sx, sy, sw, sh);
            }
        }

        // 视频节点在卡片尺寸足够大时叠加简约播放三角徽标，一眼区分图片与视频
        if (hasVideoContent && sw >= 28 && sh >= 24) {
            const br = Math.min(16, Math.max(6, Math.min(sw, sh) * 0.16));
            const cx = sx + sw * 0.5;
            const cy = sy + sh * 0.5;
            ctx.save();
            ctx.fillStyle = "rgba(0,0,0,0.58)";
            ctx.beginPath();
            ctx.arc(cx, cy, br, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = "rgba(255,255,255,0.92)";
            const tr = br * 0.44;
            ctx.beginPath();
            ctx.moveTo(cx - tr * 0.65, cy - tr);
            ctx.lineTo(cx + tr * 1.05, cy);
            ctx.lineTo(cx - tr * 0.65, cy + tr);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
        }

        if (isHighlighted || isRelated) {
            ctx.save();
            traceRoundedRect(ctx, sx, sy, sw, sh, radius);
            ctx.strokeStyle = isHighlighted ? SELECTION_BLUE : theme.node.muted;
            ctx.lineWidth = Math.max(1, (isMarked ? 2.5 : 1.5) * k);
            ctx.stroke();
            ctx.restore();
        }
    } else {
        // 文本 / 视频 / 音频 / 配置 / 加载态 / 错误态 / 插件卡片
        ctx.save();
        traceRoundedRect(ctx, sx, sy, sw, sh, radius);
        if (node.type === CanvasNodeType.Video && node.metadata?.content && node.metadata?.status !== "loading" && node.metadata?.status !== "error") {
            ctx.fillStyle = "#0a0a0a";
        } else {
            ctx.fillStyle = theme.node.fill;
        }
        ctx.fill();
        ctx.strokeStyle = isHighlighted ? SELECTION_BLUE : isRelated ? theme.node.muted : theme.node.stroke;
        ctx.lineWidth = Math.max(0.75, (isMarked ? 2.5 : isHighlighted ? 1.5 : 1) * k);
        ctx.stroke();

        if (sw >= 28 && sh >= 24) {
            ctx.clip();
            if (node.metadata?.status === "error") {
                ctx.fillStyle = "rgba(239,68,68,0.22)";
                ctx.fillRect(sx, sy, sw, sh);
            } else if (node.metadata?.status === "loading") {
                ctx.fillStyle = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)";
                const barH = Math.max(3, sh * 0.1);
                ctx.fillRect(sx + sw * 0.2, sy + sh * 0.45, sw * 0.6, barH);
            } else if (node.type === CanvasNodeType.Text) {
                drawTextCardPreview(ctx, node, sx, sy, sw, sh, k, theme);
            } else if (node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio) {
                ctx.fillStyle = isDark ? "rgba(255,255,255,0.35)" : "rgba(0,0,0,0.28)";
                const r = Math.min(sw, sh) * 0.12;
                ctx.beginPath();
                ctx.arc(sx + sw * 0.5, sy + sh * 0.5, Math.max(3, r), 0, Math.PI * 2);
                ctx.fill();
            } else {
                ctx.fillStyle = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.09)";
                ctx.fillRect(sx + sw * 0.12, sy + sh * 0.22, sw * 0.5, Math.max(2, sh * 0.08));
                ctx.fillRect(sx + sw * 0.12, sy + sh * 0.42, sw * 0.72, Math.max(2, sh * 0.06));
            }
        }
        ctx.restore();
    }

    // 标记角标（与 DOM 一致的蓝点）
    if (isMarked) {
        const badgeR = k >= 0.4 ? 8 : k >= 0.2 ? 6 : 4;
        ctx.save();
        ctx.fillStyle = SELECTION_BLUE;
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(sx + sw, sy, badgeR, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
    }
}

function drawImageFitted(
    ctx: CanvasRenderingContext2D,
    thumb: DrawableThumb,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    freeResize: boolean,
) {
    if (freeResize) {
        ctx.drawImage(thumb.source, sx, sy, sw, sh);
        return;
    }
    const scaleFit = Math.min(sw / thumb.width, sh / thumb.height);
    const dw = thumb.width * scaleFit;
    const dh = thumb.height * scaleFit;
    ctx.drawImage(thumb.source, sx + (sw - dw) * 0.5, sy + (sh - dh) * 0.5, dw, dh);
}

function drawTextCardPreview(
    ctx: CanvasRenderingContext2D,
    node: CanvasNodeData,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    k: number,
    theme: CanvasTheme,
) {
    const content = node.metadata?.content || "";
    const fontPx = Math.max(7, Math.min(14, (node.metadata?.fontSize || 14) * k));
    if (sw >= 56 && fontPx >= 7.5 && content) {
        ctx.fillStyle = theme.node.text;
        ctx.globalAlpha = 0.85;
        ctx.font = `${fontPx.toFixed(1)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.textBaseline = "top";
        const padX = Math.max(5, 14 * k);
        const padY = Math.max(6, 26 * k);
        const lineH = fontPx * 1.45;
        const maxLines = Math.min(6, Math.max(1, Math.floor((sh - padY * 1.4) / lineH)));
        const maxChars = Math.max(6, Math.floor((sw - padX * 2) / (fontPx * 0.65)));
        const rawLines = content.split(/\r?\n/);
        let lineIdx = 0;
        for (let r = 0; r < rawLines.length && lineIdx < maxLines; r++) {
            const line = rawLines[r].slice(0, maxChars);
            if (line) {
                ctx.fillText(line, sx + padX, sy + padY + lineIdx * lineH);
                lineIdx++;
            }
        }
        return;
    }

    ctx.fillStyle = theme.node.muted;
    ctx.globalAlpha = 0.28;
    const padX = sw * 0.12;
    const barH = Math.max(2, sh * 0.055);
    const gap = Math.max(3, sh * 0.11);
    const widths = [0.68, 0.76, 0.52, 0.62];
    for (let i = 0; i < widths.length; i++) {
        const y = sy + sh * 0.18 + i * gap;
        if (y + barH > sy + sh - 4) break;
        ctx.fillRect(sx + padX, y, (sw - padX * 2) * widths[i], barH);
    }
}

function traceRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    ctx.beginPath();
    if (r <= 0.5) {
        ctx.rect(x, y, w, h);
        return;
    }
    if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, w, h, r);
        return;
    }
    const cr = Math.min(r, w * 0.5, h * 0.5);
    ctx.moveTo(x + cr, y);
    ctx.lineTo(x + w - cr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + cr);
    ctx.lineTo(x + w, y + h - cr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - cr, y + h);
    ctx.lineTo(x + cr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - cr);
    ctx.lineTo(x, y + cr);
    ctx.quadraticCurveTo(x, y, x + cr, y);
    ctx.closePath();
}
