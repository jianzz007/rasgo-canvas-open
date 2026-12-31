import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Empty, Select, Spin, Tooltip } from "antd";
import copyToClipboard from "copy-to-clipboard";
import { BookmarkPlus, Copy, Download, Film, Image as ImageIcon, Plus, RefreshCw } from "lucide-react";

import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { MEDIA_CARD_GRID_CLASS } from "@/lib/card-grid";
import { SlidingTabs, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { SMART_TOOL_BY_ID } from "@/lib/tools/smart-tools-registry";
import { downloadCanvasMedia } from "@/services/image-storage";
import { syncSmartToolsHistoryNow } from "@/services/user-data-sync";
import { exportWorkbenchLogs } from "@/services/workbench-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { readSmartToolsHistory } from "@/stores/use-smart-tools-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType } from "@/types/canvas";

export type UnifiedHistoryEntry = {
    id: string;
    kind: "image" | "video";
    url: string;
    storageKey?: string;
    prompt: string;
    model?: string;
    sourceKey: string;
    sourceLabel: string;
    createdAtMs: number;
    width?: number;
    height?: number;
    mimeType?: string;
};

type RawImageWorkbenchLog = {
    id?: string;
    prompt?: string;
    model?: string;
    createdAt?: string;
    images?: Array<{
        id?: string;
        dataUrl?: string;
        storageKey?: string;
        width?: number;
        height?: number;
        mimeType?: string;
    }>;
};

type RawVideoWorkbenchLog = {
    id?: string;
    prompt?: string;
    model?: string;
    createdAt?: string;
    video?: {
        url?: string;
        storageKey?: string;
        width?: number;
        height?: number;
        mimeType?: string;
    };
};

const MEDIA_FILTERS: SlidingTabItem<"all" | "image" | "video">[] = [
    { key: "all", label: "全部" },
    { key: "image", label: "图片" },
    { key: "video", label: "视频" },
];

function dateGroupLabel(tsMs: number) {
    if (!tsMs) return "更早记录";
    const d = new Date(tsMs);
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
    const dKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (dKey === todayKey) return "今天";
    const yesterday = new Date(now.getTime() - 86400000);
    if (dKey === `${yesterday.getFullYear()}-${yesterday.getMonth()}-${yesterday.getDate()}`) return "昨天";
    return d.toISOString().slice(0, 10);
}

export function GenerationHistoryPanel({
    compact = false,
    onInsertToCanvas,
}: {
    compact?: boolean;
    onInsertToCanvas?: (payload: InsertAssetPayload) => void;
}) {
    const { message } = App.useApp();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const projects = useCanvasStore((state) => state.projects);
    const ensureProjectLoaded = useCanvasStore((state) => state.ensureProjectLoaded);
    const addAsset = useAssetStore((state) => state.addAsset);

    const [loading, setLoading] = useState(true);
    const [mediaFilter, setMediaFilter] = useState<"all" | "image" | "video">("all");
    const [sourceFilter, setSourceFilter] = useState<string>("all");
    const [keyword, setKeyword] = useState("");
    const [workbenchEntries, setWorkbenchEntries] = useState<UnifiedHistoryEntry[]>([]);

    const loadAll = useCallback(async () => {
        setLoading(true);
        try {
            await syncSmartToolsHistoryNow().catch(() => {});
            const [imgLogs, vidLogs, toolRecords] = await Promise.all([
                exportWorkbenchLogs<RawImageWorkbenchLog>("image").catch(() => []),
                exportWorkbenchLogs<RawVideoWorkbenchLog>("video").catch(() => []),
                readSmartToolsHistory().catch(() => []),
            ]);

            // 对尚未展开文档的前 8 个最近画布做轻量按需水合，以便跨画布聚合出图历史
            const toHydrate = projects.filter((p) => p.docLoaded === false).slice(0, 8);
            if (toHydrate.length) {
                await Promise.all(toHydrate.map((p) => ensureProjectLoaded(p.id).catch(() => null)));
            }

            const entries: UnifiedHistoryEntry[] = [];
            for (const log of imgLogs) {
                const ts = log.createdAt ? Date.parse(log.createdAt) || 0 : 0;
                for (const img of log.images || []) {
                    if (!img.dataUrl && !img.storageKey) continue;
                    entries.push({
                        id: `imgwb:${log.id || ""}:${img.id || img.storageKey || img.dataUrl?.slice(0, 24)}`,
                        kind: "image",
                        url: img.dataUrl || "",
                        storageKey: img.storageKey,
                        prompt: log.prompt || "",
                        model: log.model,
                        sourceKey: "workbench:image",
                        sourceLabel: "生图工作台",
                        createdAtMs: ts,
                        width: img.width,
                        height: img.height,
                        mimeType: img.mimeType,
                    });
                }
            }
            for (const log of vidLogs) {
                const ts = log.createdAt ? Date.parse(log.createdAt) || 0 : 0;
                if (!log.video?.url && !log.video?.storageKey) continue;
                entries.push({
                    id: `vidwb:${log.id || log.video.storageKey}`,
                    kind: "video",
                    url: log.video.url || "",
                    storageKey: log.video.storageKey,
                    prompt: log.prompt || "",
                    model: log.model,
                    sourceKey: "workbench:video",
                    sourceLabel: "视频创作台",
                    createdAtMs: ts,
                    width: log.video.width,
                    height: log.video.height,
                    mimeType: log.video.mimeType,
                });
            }
            for (const rec of toolRecords) {
                const toolMeta = SMART_TOOL_BY_ID[rec.toolId];
                const toolTitle = toolMeta ? toolMeta.titleZh : rec.toolId;
                for (const out of rec.outputs || []) {
                    if (!out.url && !out.storageKey) continue;
                    entries.push({
                        id: `smarttool:${rec.id}:${out.id}`,
                        kind: "image",
                        url: out.url || "",
                        storageKey: out.storageKey,
                        prompt: out.label ? `${toolTitle} · ${out.label}` : toolTitle,
                        model: rec.model,
                        sourceKey: "workbench:tools",
                        sourceLabel: "智能工具",
                        createdAtMs: rec.createdAt || 0,
                        width: out.width,
                        height: out.height,
                        mimeType: out.mimeType,
                    });
                }
            }
            setWorkbenchEntries(entries);
        } finally {
            setLoading(false);
        }
    }, [ensureProjectLoaded, projects]);

    useEffect(() => {
        void loadAll();
    }, [loadAll]);

    const canvasEntries = useMemo(() => {
        const list: UnifiedHistoryEntry[] = [];
        for (const project of projects) {
            if (!project.nodes?.length) continue;
            for (const node of project.nodes) {
                if (
                    (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video) ||
                    !node.metadata?.content ||
                    node.metadata.status === "loading" ||
                    node.metadata.status === "error"
                ) {
                    continue;
                }
                const isVideo = node.type === CanvasNodeType.Video;
                list.push({
                    id: `canvas:${project.id}:${node.id}`,
                    kind: isVideo ? "video" : "image",
                    url: node.metadata.content,
                    storageKey: node.metadata.storageKey,
                    prompt: node.metadata.prompt || node.title || "",
                    model: node.metadata.model,
                    sourceKey: `canvas:${project.id}`,
                    sourceLabel: project.title || "未命名画布",
                    createdAtMs: node.metadata.createdAt ? Date.parse(node.metadata.createdAt) || 0 : Date.parse(project.updatedAt) || 0,
                    width: node.metadata.naturalWidth || node.width,
                    height: node.metadata.naturalHeight || node.height,
                    mimeType: node.metadata.mimeType,
                });
            }
        }
        return list;
    }, [projects]);

    const allEntries = useMemo(() => {
        const merged = [...workbenchEntries, ...canvasEntries];
        merged.sort((a, b) => b.createdAtMs - a.createdAtMs);
        return merged;
    }, [canvasEntries, workbenchEntries]);

    const sourceOptions = useMemo(() => {
        const map = new Map<string, string>();
        for (const item of allEntries) map.set(item.sourceKey, item.sourceLabel);
        return [{ value: "all", label: "全部来源" }, ...Array.from(map.entries()).map(([value, label]) => ({ value, label }))];
    }, [allEntries]);

    const filtered = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        return allEntries.filter((item) => {
            if (mediaFilter !== "all" && item.kind !== mediaFilter) return false;
            if (sourceFilter !== "all" && item.sourceKey !== sourceFilter) return false;
            if (!q) return true;
            return `${item.prompt} ${item.model || ""} ${item.sourceLabel}`.toLowerCase().includes(q);
        });
    }, [allEntries, keyword, mediaFilter, sourceFilter]);

    const sections = useMemo(() => {
        const map = new Map<string, UnifiedHistoryEntry[]>();
        for (const item of filtered.slice(0, 120)) {
            const label = dateGroupLabel(item.createdAtMs);
            const bucket = map.get(label) || [];
            bucket.push(item);
            map.set(label, bucket);
        }
        return Array.from(map.entries());
    }, [filtered]);

    const saveEntryToAssets = (item: UnifiedHistoryEntry) => {
        if (item.kind === "video") {
            addAsset({
                kind: "video",
                title: item.prompt.slice(0, 24) || "生成视频",
                coverUrl: "",
                tags: [],
                source: item.sourceLabel,
                data: {
                    url: item.url,
                    storageKey: item.storageKey,
                    width: item.width || 640,
                    height: item.height || 360,
                    bytes: 0,
                    mimeType: item.mimeType || "video/mp4",
                },
                metadata: { prompt: item.prompt, model: item.model },
            });
        } else {
            addAsset({
                kind: "image",
                title: item.prompt.slice(0, 24) || "生成图片",
                coverUrl: item.url,
                tags: [],
                source: item.sourceLabel,
                data: {
                    dataUrl: item.url,
                    storageKey: item.storageKey,
                    width: item.width || 512,
                    height: item.height || 512,
                    bytes: 0,
                    mimeType: item.mimeType || "image/png",
                },
                metadata: { prompt: item.prompt, model: item.model },
            });
        }
        message.success("已存入「我的资产」");
    };

    const insertEntryToCanvas = (item: UnifiedHistoryEntry) => {
        if (!onInsertToCanvas) return;
        if (item.kind === "video") {
            onInsertToCanvas({
                kind: "video",
                url: item.url,
                storageKey: item.storageKey,
                title: item.prompt.slice(0, 24) || "视频",
                width: item.width,
                height: item.height,
            });
        } else {
            onInsertToCanvas({
                kind: "image",
                dataUrl: item.url,
                storageKey: item.storageKey,
                title: item.prompt.slice(0, 24) || "图片",
            });
        }
    };

    const overlayBtnStyle = {
        backgroundColor: "rgba(18, 18, 20, 0.76)",
        borderColor: "rgba(255, 255, 255, 0.16)",
        color: "#f5f5f5",
    } as const;

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className={`flex flex-wrap items-center gap-2 ${compact ? "px-3 pb-2" : "pb-3"}`}>
                <SlidingTabs size="sm" items={MEDIA_FILTERS} value={mediaFilter} onChange={setMediaFilter} />
                <Select
                    size="small"
                    value={sourceFilter}
                    onChange={setSourceFilter}
                    options={sourceOptions}
                    className={compact ? "w-28" : "w-36"}
                />
                <ToolbarSearchInput
                    size="sm"
                    value={keyword}
                    onChange={setKeyword}
                    placeholder="搜索提示词或来源画布"
                    className={compact ? "w-full" : "w-56"}
                />
                <Tooltip title="刷新生成历史">
                    <button
                        type="button"
                        onClick={() => void loadAll()}
                        className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg border transition hover:opacity-80"
                        style={{
                            borderColor: isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.08)",
                            color: isDark ? "#d4d4d4" : "#525252",
                        }}
                    >
                        <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                    </button>
                </Tooltip>
            </div>

            <div className={`thin-scrollbar min-h-0 flex-1 overflow-y-auto ${compact ? "px-3 pb-3" : "pb-6"}`}>
                {loading && !allEntries.length ? (
                    <div className="flex h-48 items-center justify-center">
                        <Spin />
                    </div>
                ) : sections.length ? (
                    <div className="space-y-5">
                        {sections.map(([dateLabel, items]) => (
                            <section key={dateLabel}>
                                <div className="mb-2 flex items-center gap-2">
                                    <span className="text-xs font-semibold opacity-75">{dateLabel}</span>
                                    <span className="text-[11px] tabular-nums opacity-40">{items.length}</span>
                                </div>
                                <div
                                    className={
                                        compact
                                            ? "grid grid-cols-2 gap-2"
                                            : MEDIA_CARD_GRID_CLASS
                                    }
                                >
                                    {items.map((item) => (
                                        <div
                                            key={item.id}
                                            className="group relative aspect-square overflow-hidden rounded-[12px] border"
                                            style={{
                                                borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)",
                                                backgroundColor: isDark ? "#1c1c1f" : "#ffffff",
                                            }}
                                        >
                                            {item.kind === "video" ? (
                                                <div className="grid size-full place-items-center bg-neutral-950 text-neutral-400">
                                                    <Film className="size-7 opacity-60" />
                                                </div>
                                            ) : item.url ? (
                                                <img
                                                    src={thumbnailUrl(item.url, item.storageKey)}
                                                    alt={item.prompt}
                                                    loading="lazy"
                                                    decoding="async"
                                                    className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                                                />
                                            ) : (
                                                <div className="grid size-full place-items-center opacity-35">
                                                    <ImageIcon className="size-6" />
                                                </div>
                                            )}

                                            {/* 来源徽标 */}
                                            <span
                                                className="pointer-events-none absolute left-2 top-2 max-w-[75%] truncate rounded-md px-1.5 py-0.5 text-[10px] backdrop-blur-md"
                                                style={{ backgroundColor: "rgba(18,18,20,0.68)", color: "#f5f5f5" }}
                                            >
                                                {item.sourceLabel}
                                            </span>

                                            {/* 悬停暗底浮层操作 */}
                                            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-1.5 bg-gradient-to-t from-black/85 via-black/45 to-transparent p-2 pt-8 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
                                                {item.prompt ? (
                                                    <div className="line-clamp-2 text-[11px] leading-4 text-white/95">{item.prompt}</div>
                                                ) : null}
                                                <div className="flex items-center justify-end gap-1">
                                                    {item.prompt ? (
                                                        <Tooltip title="复制提示词">
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    copyToClipboard(item.prompt);
                                                                    message.success("已复制提示词");
                                                                }}
                                                                className="grid size-6 cursor-pointer place-items-center rounded-md border backdrop-blur-md transition hover:opacity-90"
                                                                style={overlayBtnStyle}
                                                                aria-label="复制提示词"
                                                            >
                                                                <Copy className="size-3" />
                                                            </button>
                                                        </Tooltip>
                                                    ) : null}
                                                    <Tooltip title="存入资产">
                                                        <button
                                                            type="button"
                                                            onClick={() => saveEntryToAssets(item)}
                                                            className="grid size-6 cursor-pointer place-items-center rounded-md border backdrop-blur-md transition hover:opacity-90"
                                                            style={overlayBtnStyle}
                                                            aria-label="存入资产"
                                                        >
                                                            <BookmarkPlus className="size-3" />
                                                        </button>
                                                    </Tooltip>
                                                    <Tooltip title="下载">
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                void downloadCanvasMedia({
                                                                    storageKey: item.storageKey,
                                                                    url: item.url,
                                                                    filename: `history-${item.kind}-${Date.now()}.${item.kind === "video" ? "mp4" : "png"}`,
                                                                    isImage: item.kind === "image",
                                                                })
                                                            }
                                                            className="grid size-6 cursor-pointer place-items-center rounded-md border backdrop-blur-md transition hover:opacity-90"
                                                            style={overlayBtnStyle}
                                                            aria-label="下载"
                                                        >
                                                            <Download className="size-3" />
                                                        </button>
                                                    </Tooltip>
                                                    {onInsertToCanvas ? (
                                                        <Tooltip title="插回画布">
                                                            <button
                                                                type="button"
                                                                onClick={() => insertEntryToCanvas(item)}
                                                                className="grid size-6 cursor-pointer place-items-center rounded-md border backdrop-blur-md transition hover:opacity-90"
                                                                style={overlayBtnStyle}
                                                                aria-label="插回画布"
                                                            >
                                                                <Plus className="size-3.5" />
                                                            </button>
                                                        </Tooltip>
                                                    ) : null}
                                                </div>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </section>
                        ))}
                    </div>
                ) : (
                    <div className="py-16">
                        <Empty description="暂无跨工作台生成记录" />
                    </div>
                )}
            </div>
        </div>
    );
}
