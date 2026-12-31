import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { App, Button, Dropdown, Empty, Image, Tooltip, type MenuProps } from "antd";
import { BookmarkCheck, BookmarkPlus, Download, ExternalLink, Film, MoreHorizontal, RotateCcw, Trash2, X } from "lucide-react";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import { CountBadge } from "@/components/ui/surface-controls";
import { MEDIA_CARD_GRID_CLASS } from "@/lib/card-grid";
import { previewImageUrl, thumbnailUrl, videoPosterUrl } from "@/lib/canvas/thumbnail-url";
import { localDayKey } from "@/lib/daily-shuffle";
import { SMART_TOOL_BY_ID } from "@/lib/tools/smart-tools-registry";
import { sendPromptToImageWorkbench, sendPromptToVideoWorkbench } from "@/lib/workbench-handoff";
import {
    deleteGenerationHistoryItem,
    fetchGenerationHistory,
    type ServerGenerationHistoryItem,
} from "@/services/api/generation-history";
import { useAssetStore } from "@/stores/use-asset-store";
import { useUserStore } from "@/stores/use-user-store";
import {
    useImageWorkbenchStore,
    type GeneratedImage,
    type GenerationLog,
} from "@/stores/use-image-workbench-store";
import { useSmartToolsStore, type SmartToolHistoryRecord } from "@/stores/use-smart-tools-store";
import { useThemeStore } from "@/stores/use-theme-store";
import {
    useVideoWorkbenchStore,
    type GeneratedVideo,
    type VideoGenerationLog,
} from "@/stores/use-video-workbench-store";

export type HistorySourceFilter = "all" | "image" | "video" | "tools" | "canvas" | "studio";
export type HistoryKindFilter = "all" | "image" | "video" | "tool";

export type UnifiedHistoryItem = {
    key: string;
    source: "image" | "video" | "tools" | "canvas" | "studio";
    sourceLabel: string;
    kind: "image" | "video" | "tool";
    createdAt: number;
    title: string;
    prompt: string;
    model: string;
    url: string;
    thumbUrl: string;
    storageKey?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    bytes?: number;
    projectId?: string;
    projectTitle?: string;
    serverId?: string;
    // 原始来源引用（用于删除/收藏）
    imageLog?: GenerationLog;
    imageItem?: GeneratedImage;
    videoLog?: VideoGenerationLog;
    videoItem?: GeneratedVideo;
    toolRecord?: SmartToolHistoryRecord;
    toolOutputIndex?: number;
};

const CARD_TOOLTIP_COLOR = "rgba(20,20,20,0.95)";
const CARD_ICON_BTN_CLASS =
    "grid size-[26px] min-w-[26px] cursor-pointer place-items-center rounded-[7px] border shadow-sm backdrop-blur-md transition hover:scale-105 hover:opacity-95";
const CARD_ICON_BTN_STYLE = {
    background: "rgba(18,18,20,0.74)",
    color: "#f5f5f5",
    borderColor: "rgba(255,255,255,0.16)",
} as const;

function formatDayLabel(dayKey: string, todayKey: string, yesterdayKey: string): string {
    if (dayKey === todayKey) return `今天 · ${dayKey}`;
    if (dayKey === yesterdayKey) return `昨天 · ${dayKey}`;
    return dayKey;
}

function fileExtFromMime(mime?: string, fallback = "png"): string {
    const m = (mime || "").toLowerCase();
    if (m.includes("mp4")) return "mp4";
    if (m.includes("webm")) return "webm";
    if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
    if (m.includes("webp")) return "webp";
    if (m.includes("svg")) return "svg";
    if (m.includes("png")) return "png";
    return fallback;
}

export function useUnifiedGenerationHistory(
    active = true,
    filters?: { source?: HistorySourceFilter; kind?: HistoryKindFilter; q?: string },
) {
    const { i18n } = useTranslation();
    const isEn = i18n.language === "en-US";
    const userId = useUserStore((s) => s.user?.id || "");
    const isAuthenticated = Boolean(userId);
    const imageLogs = useImageWorkbenchStore((s) => s.logs);
    const loadImageLogs = useImageWorkbenchStore((s) => s.loadInitial);
    const deleteImageLog = useImageWorkbenchStore((s) => s.deleteLog);

    const videoLogs = useVideoWorkbenchStore((s) => s.logs);
    const loadVideoLogs = useVideoWorkbenchStore((s) => s.loadInitial);
    const deleteVideoLog = useVideoWorkbenchStore((s) => s.deleteLog);

    const toolHistory = useSmartToolsStore((s) => s.history);
    const hydrateToolHistory = useSmartToolsStore((s) => s.hydrateHistory);
    const removeToolHistory = useSmartToolsStore((s) => s.removeHistoryItem);

    // 仅在切到「生成记录」时才按需分页拉取服务端画布/成片工坊流水，绝不拖慢应用启动或资产主页打开
    const [serverItems, setServerItems] = useState<ServerGenerationHistoryItem[]>([]);
    const [serverCounts, setServerCounts] = useState<{ canvas: number; studio: number }>({ canvas: 0, studio: 0 });
    const [hasMore, setHasMore] = useState(false);
    const [nextCursor, setNextCursor] = useState<{ ts: number; id: string } | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    const loadedQueryKeyRef = useRef<string>("");
    const requestSeqRef = useRef(0);

    const serverSource = filters?.source === "canvas" || filters?.source === "studio" ? filters.source : undefined;
    const serverKind = filters?.kind === "image" || filters?.kind === "video" ? filters.kind : undefined;
    const rawQ = (filters?.q || "").trim();
    const [debouncedQ, setDebouncedQ] = useState(rawQ);
    useEffect(() => {
        const timer = window.setTimeout(() => setDebouncedQ(rawQ), 220);
        return () => window.clearTimeout(timer);
    }, [rawQ]);

    // 账号切换时立即清空旧账号内存缓存
    useEffect(() => {
        loadedQueryKeyRef.current = "";
        setServerItems([]);
        setServerCounts({ canvas: 0, studio: 0 });
        setHasMore(false);
        setNextCursor(null);
    }, [userId]);

    const queryKey = `${userId}|${serverSource || ""}|${serverKind || ""}|${debouncedQ}`;

    const loadServerPage = useCallback(
        async (cursor?: { ts: number; id: string }) => {
            if (!isAuthenticated) return;
            const seq = ++requestSeqRef.current;
            const skipServerForLocalOnly =
                filters?.source === "image" || filters?.source === "video" || filters?.source === "tools" || filters?.kind === "tool";
            if (skipServerForLocalOnly) {
                if (!cursor) {
                    setServerItems([]);
                    setHasMore(false);
                    setNextCursor(null);
                    loadedQueryKeyRef.current = queryKey;
                }
                return;
            }
            const page = await fetchGenerationHistory({
                limit: 60,
                source: serverSource,
                kind: serverKind,
                q: debouncedQ || undefined,
                before: cursor?.ts,
                beforeId: cursor?.id,
            });
            if (seq !== requestSeqRef.current) return;
            setServerCounts({
                canvas: page.counts?.canvas ?? 0,
                studio: page.counts?.studio ?? 0,
            });
            setHasMore(Boolean(page.hasMore));
            setNextCursor(page.hasMore && page.nextBefore ? { ts: page.nextBefore, id: page.nextBeforeId || "" } : null);
            setServerItems((prev) => {
                if (!cursor) return page.items || [];
                const seen = new Set(prev.map((i) => i.id));
                const extra = (page.items || []).filter((i) => !seen.has(i.id));
                return [...prev, ...extra];
            });
            loadedQueryKeyRef.current = queryKey;
        },
        [debouncedQ, filters?.kind, filters?.source, isAuthenticated, queryKey, serverKind, serverSource],
    );

    const refresh = useCallback(async () => {
        await Promise.allSettled([
            loadImageLogs(),
            loadVideoLogs(),
            hydrateToolHistory(),
            loadServerPage(undefined),
        ]);
    }, [hydrateToolHistory, loadImageLogs, loadServerPage, loadVideoLogs]);

    const loadMore = useCallback(async () => {
        if (!hasMore || !nextCursor || loadingMore) return;
        setLoadingMore(true);
        try {
            await loadServerPage(nextCursor);
        } finally {
            setLoadingMore(false);
        }
    }, [hasMore, loadServerPage, loadingMore, nextCursor]);

    // 首次进入或筛选/搜索变化时按需拉取第一页（命中复合索引，实测 < 4ms）
    useEffect(() => {
        if (!active) return;
        if (loadedQueryKeyRef.current !== queryKey) {
            void loadServerPage(undefined);
        }
    }, [active, loadServerPage, queryKey]);

    const items = useMemo<UnifiedHistoryItem[]>(() => {
        const list: UnifiedHistoryItem[] = [];

        for (const log of imageLogs) {
            for (const img of log.images || []) {
                if (!img.dataUrl && !img.storageKey) continue;
                const url = img.serverUrl || img.dataUrl;
                list.push({
                    key: `img:${log.id}:${img.id}`,
                    source: "image",
                    sourceLabel: isEn ? "Image Studio" : "生图工作台",
                    kind: "image",
                    createdAt: log.createdAt || 0,
                    title: log.prompt?.trim() || log.title || (isEn ? "Generated image" : "生成图片"),
                    prompt: log.prompt || "",
                    model: img.meta?.model || log.model || "",
                    url,
                    thumbUrl: thumbnailUrl(url, img.storageKey),
                    storageKey: img.storageKey,
                    mimeType: img.mimeType || "image/png",
                    width: img.width,
                    height: img.height,
                    bytes: img.bytes,
                    imageLog: log,
                    imageItem: img,
                });
            }
        }

        for (const log of videoLogs) {
            const vid = log.video;
            if (!vid?.url) continue;
            list.push({
                key: `vid:${log.id}:${vid.id}`,
                source: "video",
                sourceLabel: isEn ? "Video Studio" : "视频工作台",
                kind: "video",
                createdAt: log.createdAt || 0,
                title: log.prompt?.trim() || log.title || (isEn ? "Generated video" : "生成视频"),
                prompt: log.prompt || "",
                model: log.model || "",
                url: vid.url,
                thumbUrl: vid.url,
                storageKey: vid.storageKey,
                mimeType: vid.mimeType || "video/mp4",
                width: vid.width,
                height: vid.height,
                bytes: vid.bytes,
                videoLog: log,
                videoItem: vid,
            });
        }

        for (const rec of toolHistory) {
            const meta = SMART_TOOL_BY_ID[rec.toolId];
            const toolLabel = meta ? (isEn ? meta.titleEn : meta.titleZh) : isEn ? "Smart Tool" : "智能工具";
            const outputs = rec.outputs || [];
            outputs.forEach((out, idx) => {
                if (!out.url) return;
                list.push({
                    key: `tool:${rec.id}:${idx}`,
                    source: "tools",
                    sourceLabel: toolLabel,
                    kind: "tool",
                    createdAt: rec.createdAt || 0,
                    title: out.label ? `${toolLabel} · ${out.label}` : rec.summary || toolLabel,
                    prompt: "",
                    model: rec.model || toolLabel,
                    url: out.url,
                    thumbUrl: thumbnailUrl(out.url, out.storageKey),
                    storageKey: out.storageKey,
                    mimeType: out.mimeType || "image/png",
                    width: out.width,
                    height: out.height,
                    bytes: out.bytes,
                    toolRecord: rec,
                    toolOutputIndex: idx,
                });
            });
        }

        for (const row of serverItems) {
            if (row.source !== "canvas" && row.source !== "studio") continue;
            if (!row.url) continue;
            const isVideo = row.kind === "video";
            list.push({
                key: `srv:${row.id}`,
                serverId: row.id,
                source: row.source,
                sourceLabel: row.source === "canvas" ? (isEn ? "Canvas" : "画布") : isEn ? "Film Studio" : "成片工坊",
                kind: isVideo ? "video" : "image",
                createdAt: row.createdAt || 0,
                title: row.title || row.prompt || (row.source === "canvas" ? "画布生成" : "成片工坊"),
                prompt: row.prompt || "",
                model: row.model || "",
                url: row.url,
                thumbUrl: isVideo ? row.url : thumbnailUrl(row.url, row.storageKey),
                storageKey: row.storageKey,
                mimeType: row.mimeType || (isVideo ? "video/mp4" : "image/png"),
                width: row.width,
                height: row.height,
                projectId: row.projectId,
                projectTitle: row.projectTitle,
            });
        }

        return list.sort((a, b) => b.createdAt - a.createdAt);
    }, [imageLogs, isEn, serverItems, toolHistory, videoLogs]);

    const sourceCounts = useMemo(() => {
        const localImage = items.filter((i) => i.source === "image").length;
        const localVideo = items.filter((i) => i.source === "video").length;
        const localTools = items.filter((i) => i.source === "tools").length;
        const canvasCount = Math.max(serverCounts.canvas, items.filter((i) => i.source === "canvas").length);
        const studioCount = Math.max(serverCounts.studio, items.filter((i) => i.source === "studio").length);
        return {
            all: localImage + localVideo + localTools + canvasCount + studioCount,
            image: localImage,
            video: localVideo,
            tools: localTools,
            canvas: canvasCount,
            studio: studioCount,
        };
    }, [items, serverCounts.canvas, serverCounts.studio]);

    const removeItem = useCallback(
        async (item: UnifiedHistoryItem) => {
            if (item.source === "image" && item.imageLog && item.imageItem) {
                deleteImageLog(item.imageLog, item.imageItem.id);
                return;
            }
            if (item.source === "video" && item.videoLog) {
                deleteVideoLog(item.videoLog);
                return;
            }
            if (item.source === "tools" && item.toolRecord) {
                await removeToolHistory(item.toolRecord.id);
                return;
            }
            if ((item.source === "canvas" || item.source === "studio") && item.serverId) {
                await deleteGenerationHistoryItem(item.serverId);
                setServerItems((prev) => prev.filter((r) => r.id !== item.serverId));
                setServerCounts((prev) => ({
                    ...prev,
                    [item.source]: Math.max(0, prev[item.source as "canvas" | "studio"] - 1),
                }));
            }
        },
        [deleteImageLog, deleteVideoLog, removeToolHistory],
    );

    return { items, sourceCounts, refresh, removeItem, hasMore, loadingMore, loadMore };
}

function VideoHistoryThumb({
    src,
    storageKey,
    title,
    onPreview,
}: {
    src: string;
    storageKey?: string;
    title: string;
    onPreview: () => void;
}) {
    const poster = videoPosterUrl(src, storageKey);
    const [posterFailed, setPosterFailed] = useState(false);
    const [hovered, setHovered] = useState(false);
    const usePosterOnly = Boolean(poster) && !posterFailed && !hovered;

    return (
        <div
            role="button"
            tabIndex={0}
            aria-label={title}
            className="relative h-full w-full cursor-pointer bg-black"
            onClick={onPreview}
            onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onPreview();
                }
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
        >
            {usePosterOnly ? (
                <img
                    src={poster}
                    alt={title}
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover"
                    onError={() => setPosterFailed(true)}
                />
            ) : (
                <video
                    src={src}
                    poster={poster && !posterFailed ? poster : undefined}
                    muted
                    loop
                    autoPlay={hovered}
                    playsInline
                    preload={hovered ? "auto" : "metadata"}
                    className="h-full w-full object-cover"
                />
            )}
        </div>
    );
}

function FramelessVideoLightbox({
    src,
    onClose,
}: {
    src: string;
    onClose: () => void;
}) {
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") onClose();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);

    if (typeof document === "undefined") return null;
    return createPortal(
        <div
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-[1400] flex items-center justify-center bg-black/82 p-4 backdrop-blur-sm sm:p-8"
            onClick={onClose}
        >
            <button
                type="button"
                aria-label="关闭"
                onClick={(e) => {
                    e.stopPropagation();
                    onClose();
                }}
                className="fixed right-5 top-5 z-10 grid size-9 cursor-pointer place-items-center rounded-full bg-white/12 text-white backdrop-blur-md transition hover:bg-white/24"
            >
                <X className="size-4.5" />
            </button>
            <video
                src={src}
                controls
                autoPlay
                playsInline
                onClick={(e) => e.stopPropagation()}
                className="max-h-[88vh] max-w-[92vw] rounded-xl bg-black object-contain shadow-2xl outline-none"
            />
        </div>,
        document.body,
    );
}

export function GenerationHistoryView({
    items,
    sourceFilter,
    kindFilter,
    keyword,
    onRemove,
    hasMore = false,
    loadingMore = false,
    onLoadMore,
}: {
    items: UnifiedHistoryItem[];
    sourceFilter: HistorySourceFilter;
    kindFilter: HistoryKindFilter;
    keyword: string;
    onRemove: (item: UnifiedHistoryItem) => Promise<void>;
    hasMore?: boolean;
    loadingMore?: boolean;
    onLoadMore?: () => void;
}) {
    const { message, modal } = App.useApp();
    const navigate = useNavigate();
    const isDark = useThemeStore((s) => s.theme) === "dark";
    const addAsset = useAssetStore((s) => s.addAsset);
    const savedAssets = useAssetStore((s) => s.assets);
    const [videoPreview, setVideoPreview] = useState<UnifiedHistoryItem | null>(null);

    const savedKeySet = useMemo(() => {
        const set = new Set<string>();
        for (const a of savedAssets) {
            if (a.kind === "image") {
                if (a.data.storageKey) set.add(`sk:${a.data.storageKey}`);
                if (a.data.dataUrl) set.add(`url:${a.data.dataUrl}`);
            } else if (a.kind === "video") {
                if (a.data.storageKey) set.add(`sk:${a.data.storageKey}`);
                if (a.data.url) set.add(`url:${a.data.url}`);
            }
        }
        return set;
    }, [savedAssets]);

    const isItemSaved = useCallback(
        (item: UnifiedHistoryItem) =>
            Boolean((item.storageKey && savedKeySet.has(`sk:${item.storageKey}`)) || (item.url && savedKeySet.has(`url:${item.url}`))),
        [savedKeySet],
    );

    const filtered = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        return items.filter((item) => {
            if (sourceFilter !== "all" && item.source !== sourceFilter) return false;
            if (kindFilter !== "all" && item.kind !== kindFilter) return false;
            if (kw) {
                const hay = `${item.title} ${item.prompt} ${item.model} ${item.sourceLabel}`.toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        });
    }, [items, keyword, kindFilter, sourceFilter]);

    const dayGroups = useMemo(() => {
        const now = Date.now();
        const todayKey = localDayKey(new Date(now));
        const yesterdayKey = localDayKey(new Date(now - 86_400_000));
        const map = new Map<string, UnifiedHistoryItem[]>();
        for (const item of filtered) {
            const dk = localDayKey(new Date(item.createdAt || now));
            const list = map.get(dk);
            if (list) list.push(item);
            else map.set(dk, [item]);
        }
        return Array.from(map.entries())
            .sort((a, b) => b[0].localeCompare(a[0]))
            .map(([dayKey, groupItems]) => ({
                dayKey,
                label: formatDayLabel(dayKey, todayKey, yesterdayKey),
                items: groupItems,
            }));
    }, [filtered]);

    const handleSaveToAssets = useCallback(
        (item: UnifiedHistoryItem) => {
            if (isItemSaved(item)) {
                message.info("已在我的资产中");
                return;
            }
            try {
                if (item.kind === "video") {
                    addAsset({
                        kind: "video",
                        title: item.title.slice(0, 48),
                        coverUrl: "",
                        tags: [],
                        source: item.sourceLabel,
                        note: item.prompt || undefined,
                        data: {
                            url: item.url,
                            storageKey: item.storageKey,
                            width: item.width || 0,
                            height: item.height || 0,
                            bytes: item.bytes || 0,
                            mimeType: item.mimeType || "video/mp4",
                        },
                        metadata: { source: "history" },
                    });
                } else {
                    addAsset({
                        kind: "image",
                        title: item.title.slice(0, 48),
                        coverUrl: item.url,
                        tags: [],
                        source: item.sourceLabel,
                        note: item.prompt || undefined,
                        data: {
                            dataUrl: item.url,
                            storageKey: item.storageKey,
                            width: item.width || 0,
                            height: item.height || 0,
                            bytes: item.bytes || 0,
                            mimeType: item.mimeType || "image/png",
                        },
                        metadata: { source: "history" },
                    });
                }
                message.success("已收藏到我的资产");
            } catch {
                message.error("收藏失败，请重试");
            }
        },
        [addAsset, isItemSaved, message],
    );

    const handleDownload = useCallback(
        (item: UnifiedHistoryItem) => {
            const ext = fileExtFromMime(item.mimeType, item.kind === "video" ? "mp4" : "png");
            const safe = (item.title || "rasgo-history").slice(0, 32).replace(/[\\/:*?"<>|]/g, "_");
            saveAs(item.url, `${safe}.${ext}`);
        },
        [],
    );

    const handleReuse = useCallback(
        (item: UnifiedHistoryItem) => {
            if (!item.prompt.trim()) return;
            if (item.kind === "video") {
                sendPromptToVideoWorkbench(item.prompt, navigate);
            } else {
                sendPromptToImageWorkbench(item.prompt, navigate);
            }
        },
        [navigate],
    );

    const handleDelete = useCallback(
        (item: UnifiedHistoryItem) => {
            const isGroupedTool = item.source === "tools" && (item.toolRecord?.outputs.length || 0) > 1;
            modal.confirm({
                title: "删除生成记录？",
                content: isGroupedTool
                    ? "将删除该次工具处理的整条记录；已收藏到「我的资产」的副本不受影响。"
                    : "仅删除此条历史记录；已收藏到「我的资产」的副本不受影响。",
                okText: "删除",
                okType: "danger",
                cancelText: "取消",
                centered: true,
                onOk: () => onRemove(item),
            });
        },
        [modal, onRemove],
    );

    const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

    if (!dayGroups.length) {
        return (
            <div className="flex h-full min-h-[300px] items-center justify-center">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无生成记录" />
            </div>
        );
    }

    const stickyStyle = { backgroundColor: isDark ? "#18191e" : "#ffffff" } as const;

    return (
        <>
            <Image.PreviewGroup preview={{ zIndex: 1200 }}>
                <div className="space-y-6 pb-8">
                    {dayGroups.map((group) => (
                        <section key={group.dayKey}>
                            <div className="sticky top-0 z-10 -mx-1 mb-3 flex items-center gap-2 px-1 py-1.5" style={stickyStyle}>
                                <span
                                    className="text-[13px] font-semibold tracking-tight text-neutral-800 dark:text-neutral-200"
                                    style={{ lineHeight: "20px" }}
                                >
                                    {group.label}
                                </span>
                                <CountBadge count={group.items.length} className="translate-y-0" />
                            </div>
                            <div className={MEDIA_CARD_GRID_CLASS}>
                                {group.items.map((item) => {
                                    const saved = isItemSaved(item);
                                    const menuOpen = openMenuKey === item.key;
                                    const overlayVisible = menuOpen
                                        ? "opacity-100"
                                        : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";
                                    const moreItems: MenuProps["items"] = [
                                        ...(item.source === "canvas" && item.projectId
                                            ? [
                                                  {
                                                      key: "openCanvas",
                                                      icon: <ExternalLink className="size-3.5" />,
                                                      label: "在原画布中打开",
                                                      onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                                          domEvent.stopPropagation();
                                                          navigate(`/canvas/${encodeURIComponent(item.projectId!)}`);
                                                      },
                                                  },
                                              ]
                                            : []),
                                        ...(item.prompt.trim()
                                            ? [
                                                  {
                                                      key: "reuse",
                                                      icon: <RotateCcw className="size-3.5" />,
                                                      label: "复用提示词",
                                                      onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                                          domEvent.stopPropagation();
                                                          handleReuse(item);
                                                      },
                                                  },
                                              ]
                                            : []),
                                        ...((item.source === "canvas" && item.projectId) || item.prompt.trim()
                                            ? [{ type: "divider" as const }]
                                            : []),
                                        {
                                            key: "delete",
                                            icon: <Trash2 className="size-3.5" />,
                                            label: "删除记录",
                                            danger: true,
                                            onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                                domEvent.stopPropagation();
                                                handleDelete(item);
                                            },
                                        },
                                    ];
                                    return (
                                        <article
                                            key={item.key}
                                            className="group relative aspect-square overflow-hidden rounded-[12px] border border-black/[0.07] bg-black/[0.04] transition-colors hover:border-black/[0.16] dark:border-white/[0.08] dark:bg-white/[0.04] dark:hover:border-white/[0.18]"
                                        >
                                            {item.kind === "video" ? (
                                                <VideoHistoryThumb
                                                    src={item.url}
                                                    storageKey={item.storageKey}
                                                    title={item.title}
                                                    onPreview={() => setVideoPreview(item)}
                                                />
                                            ) : (
                                                <Image
                                                    src={item.thumbUrl}
                                                    alt={item.title}
                                                    loading="lazy"
                                                    decoding="async"
                                                    className="h-full w-full object-cover"
                                                    preview={{ mask: null, src: previewImageUrl(item.url, item.storageKey) }}
                                                    styles={{
                                                        root: { display: "block", width: "100%", height: "100%" },
                                                        image: { width: "100%", height: "100%", objectFit: "cover" },
                                                    }}
                                                />
                                            )}

                                            {/* 静默态仅视频保留极简左上角小图标，图片保持全出血零遮挡 */}
                                            {item.kind === "video" ? (
                                                <span className="pointer-events-none absolute left-2 top-2 grid size-6 place-items-center rounded-[6px] bg-black/55 text-white backdrop-blur-sm">
                                                    <Film className="size-3.5" />
                                                </span>
                                            ) : null}

                                            {/* 悬停底栏（严格对照「我的资产」与智能工具纯图卡：左单行来源名 + 右 收藏 / 下载 / ⋯） */}
                                            <div
                                                onClick={(e) => e.stopPropagation()}
                                                className={`pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/80 via-black/38 to-transparent p-2.5 pt-10 transition-opacity duration-200 ${overlayVisible}`}
                                            >
                                                <span className="min-w-0 flex-1 truncate pb-0.5 text-[12px] font-medium text-white/95 drop-shadow-sm" title={item.title}>
                                                    {item.sourceLabel}
                                                </span>
                                                <div className="pointer-events-auto flex shrink-0 items-center gap-1">
                                                    <Tooltip color={CARD_TOOLTIP_COLOR} title={saved ? "已在我的资产中" : "收藏到我的资产"}>
                                                        <button
                                                            type="button"
                                                            aria-label={saved ? "已在我的资产中" : "收藏到我的资产"}
                                                            className={CARD_ICON_BTN_CLASS}
                                                            style={
                                                                saved
                                                                    ? { ...CARD_ICON_BTN_STYLE, color: "#4ade80", borderColor: "rgba(74,222,128,0.4)" }
                                                                    : CARD_ICON_BTN_STYLE
                                                            }
                                                            onClick={() => handleSaveToAssets(item)}
                                                        >
                                                            {saved ? <BookmarkCheck className="size-3.5" /> : <BookmarkPlus className="size-3.5" />}
                                                        </button>
                                                    </Tooltip>
                                                    <Tooltip color={CARD_TOOLTIP_COLOR} title="下载">
                                                        <button
                                                            type="button"
                                                            aria-label="下载"
                                                            className={CARD_ICON_BTN_CLASS}
                                                            style={CARD_ICON_BTN_STYLE}
                                                            onClick={() => handleDownload(item)}
                                                        >
                                                            <Download className="size-3.5" />
                                                        </button>
                                                    </Tooltip>
                                                    <Dropdown
                                                        trigger={["click"]}
                                                        placement="topRight"
                                                        open={menuOpen}
                                                        onOpenChange={(next) => setOpenMenuKey(next ? item.key : null)}
                                                        menu={{ items: moreItems }}
                                                    >
                                                        <button
                                                            type="button"
                                                            aria-label="更多操作"
                                                            className={CARD_ICON_BTN_CLASS}
                                                            style={CARD_ICON_BTN_STYLE}
                                                        >
                                                            <MoreHorizontal className="size-3.5" />
                                                        </button>
                                                    </Dropdown>
                                                </div>
                                            </div>
                                        </article>
                                    );
                                })}
                            </div>
                        </section>
                    ))}
                </div>
            </Image.PreviewGroup>

            {hasMore && onLoadMore ? (
                <div className="flex justify-center pb-6">
                    <Button loading={loadingMore} onClick={onLoadMore}>
                        加载更多
                    </Button>
                </div>
            ) : null}

            {videoPreview ? (
                <FramelessVideoLightbox src={videoPreview.url} onClose={() => setVideoPreview(null)} />
            ) : null}
        </>
    );
}
