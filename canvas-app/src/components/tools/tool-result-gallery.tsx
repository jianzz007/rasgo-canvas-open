import { useMemo, useState, type CSSProperties, type DragEvent, type MouseEvent } from "react";
import { App, Dropdown, Image, Tooltip, type MenuProps } from "antd";
import JSZip from "jszip";
import {
    ArrowUpLeft,
    BookmarkPlus,
    Brush,
    CircleAlert,
    Columns2,
    Download,
    ExternalLink,
    FileCode2,
    Gem,
    Info,
    Layers,
    Maximize2,
    MoreHorizontal,
    Orbit,
    Package,
    RotateCcw,
    Scissors,
    Sparkles,
    Sun,
    Trash2,
    WandSparkles,
    X,
    type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { CanvasNodeLoadingBackdrop } from "@/components/canvas/canvas-node-loading-backdrop";
import { SMART_TOOL_IMAGE_MIME } from "@/components/tools/tool-showcase-card";
import { ToolResultInfoModal } from "@/components/tools/tool-result-info-modal";
import { MEDIA_CARD_GRID_CLASS } from "@/lib/card-grid";
import { imageExtension } from "@/lib/canvas/canvas-generation-helpers";
import { previewImageUrl, thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { SMART_TOOLS, SMART_TOOL_BY_ID, type SmartToolId, type SmartToolMeta } from "@/lib/tools/smart-tools-registry";
import { retryLayerSplitLayers, type SmartToolImageRef, type SmartToolOutputImage } from "@/lib/tools/smart-tools-runner";
import { downloadCanvasMedia } from "@/services/image-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useSmartToolsStore, type SmartToolHistoryRecord, type SmartToolJob } from "@/stores/use-smart-tools-store";
import { useThemeStore } from "@/stores/use-theme-store";

const CHECKER_LIGHT: CSSProperties = {
    backgroundColor: "#ececec",
    backgroundImage:
        "linear-gradient(45deg, #d8d8d8 25%, transparent 25%), linear-gradient(-45deg, #d8d8d8 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #d8d8d8 75%), linear-gradient(-45deg, transparent 75%, #d8d8d8 75%)",
    backgroundSize: "12px 12px",
    backgroundPosition: "0 0, 0 6px, 6px -6px, -6px 0",
};

const CHECKER_DARK: CSSProperties = {
    backgroundColor: "#1d1f26",
    backgroundImage:
        "linear-gradient(45deg, #2a2d36 25%, transparent 25%), linear-gradient(-45deg, #2a2d36 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #2a2d36 75%), linear-gradient(-45deg, transparent 75%, #2a2d36 75%)",
    backgroundSize: "12px 12px",
    backgroundPosition: "0 0, 0 6px, 6px -6px, -6px 0",
};

const ICON_BTN_STYLE: CSSProperties = {
    backgroundColor: "rgba(18,18,20,0.78)",
    border: "1px solid rgba(255,255,255,0.15)",
    backdropFilter: "blur(10px)",
    color: "#f5f5f5",
};

const TOOLTIP_COLOR = "rgba(20,20,20,0.95)";

// 「继续加工」子菜单工具图标：与生图工作台「更多」菜单（pages/image/index.tsx）逐条一致。
// Record<SmartToolId, …> 穷举，registry 新增工具时 tsc 会强制补图标。图标放 UI 层，不进 lib/tools registry。
const SMART_TOOL_ICONS: Record<SmartToolId, LucideIcon> = {
    maskEdit: Brush,
    layerSplit: Layers,
    svgLayering: FileCode2,
    outpaint: Maximize2,
    superResolve: Sparkles,
    matting: Scissors,
    angle: Orbit,
    lighting: Sun,
    material: Gem,
};

function smartToolMenuIcon(toolId: SmartToolId) {
    const Icon = SMART_TOOL_ICONS[toolId];
    return <Icon className="size-3.5 shrink-0 opacity-75" />;
}

type GalleryItem = {
    key: string;
    src: string;
    title: string;
};

function safeDisplaySrc(url: string, storageKey?: string): string {
    const thumb = thumbnailUrl(url, storageKey);
    return thumb || url;
}

function attachDragImage(event: DragEvent<HTMLElement>, image: SmartToolImageRef) {
    try {
        event.dataTransfer.setData(SMART_TOOL_IMAGE_MIME, JSON.stringify(image));
        event.dataTransfer.effectAllowed = "copy";
    } catch {
        /* 忽略受限环境 */
    }
}

/**
 * 右侧「最近处理」简约双列纯图流（严格对照「提示词库 / 我的资产」卡片范式）：
 * - 一行两列（grid-cols-2）：单图与进行中任务占 1 列（1:1 纯净全出血卡），智能分层占 2 列原地平铺透明图层；
 * - 静默态纯净无底栏，悬停底部渐变露工具名与 26×26 深色磨砂纯图标钮（无冗长按钮文字）；
 * - 点击任意单图或智能分层任意单层，直开原生 Antd Image.PreviewGroup 全屏缩放画廊（左右方向键切换）。
 */
export function ToolResultGallery({
    isEn,
    allowedToolIds,
    runningJobs,
    history,
    onCancelJob,
    onSetWorkingImage,
    onChainTool,
    onOpenInCanvas,
    onDeleteRecord,
    onEditSvg,
    gridClassName,
}: {
    isEn: boolean;
    allowedToolIds?: SmartToolId[];
    runningJobs: SmartToolJob[];
    history: SmartToolHistoryRecord[];
    onCancelJob: (jobId: string) => void;
    onSetWorkingImage: (image: SmartToolImageRef) => void;
    onChainTool: (toolId: SmartToolId, image: SmartToolImageRef) => void;
    onOpenInCanvas: (record: SmartToolHistoryRecord) => void;
    onDeleteRecord: (id: string) => void;
    onEditSvg?: (record: SmartToolHistoryRecord, output: SmartToolOutputImage) => void;
    gridClassName?: string;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const addAsset = useAssetStore((state) => state.addAsset);
    const [zippingId, setZippingId] = useState<string | null>(null);
    const allowedTools = useMemo<readonly SmartToolMeta[]>(() => {
        if (!allowedToolIds) return SMART_TOOLS;
        const allowSet = new Set(allowedToolIds);
        return SMART_TOOLS.filter((tool) => allowSet.has(tool.id));
    }, [allowedToolIds]);

    const [previewState, setPreviewState] = useState<{ open: boolean; items: GalleryItem[]; current: number }>({
        open: false,
        items: [],
        current: 0,
    });

    const getToolLabel = (toolId: SmartToolId) => {
        const meta = SMART_TOOL_BY_ID[toolId];
        if (!meta) return toolId;
        return t(meta.titleKey as any, { defaultValue: isEn ? meta.titleEn : meta.titleZh });
    };

    const allSingleGallery = useMemo<GalleryItem[]>(() => {
        const list: GalleryItem[] = [];
        for (const rec of history) {
            const meta = SMART_TOOL_BY_ID[rec.toolId];
            const toolLabel = meta ? t(meta.titleKey as any, { defaultValue: isEn ? meta.titleEn : meta.titleZh }) : rec.toolId;
            for (const out of rec.outputs) {
                list.push({
                    key: `${rec.id}:${out.id}`,
                    src: previewImageUrl(out.url, out.storageKey),
                    title: out.label ? `${toolLabel} · ${out.label}` : toolLabel,
                });
            }
        }
        return list;
    }, [history, isEn, t]);

    const openRecordGallery = (record: SmartToolHistoryRecord, targetOutputId?: string) => {
        const toolLabel = getToolLabel(record.toolId);
        if (record.toolId === "layerSplit" && (record.outputs.length > 1 || record.cancelled === true)) {
            const items: GalleryItem[] = [
                ...record.outputs.map((out) => ({
                    key: `${record.id}:${out.id}`,
                    src: previewImageUrl(out.url, out.storageKey),
                    title: out.label || toolLabel,
                })),
                ...(record.source?.url
                    ? [{ key: `${record.id}:source`, src: previewImageUrl(record.source.url, record.source.storageKey), title: isEn ? "Original" : "原图" }]
                    : []),
            ];
            const idx = targetOutputId ? items.findIndex((it) => it.key === `${record.id}:${targetOutputId}`) : 0;
            setPreviewState({ open: true, items, current: Math.max(0, idx) });
            return;
        }
        const targetKey = targetOutputId ? `${record.id}:${targetOutputId}` : `${record.id}:${record.outputs[0]?.id || ""}`;
        const idx = allSingleGallery.findIndex((it) => it.key === targetKey);
        if (idx >= 0) {
            setPreviewState({ open: true, items: allSingleGallery, current: idx });
        } else if (record.outputs[0]?.url) {
            setPreviewState({
                open: true,
                items: [{ key: targetKey, src: previewImageUrl(record.outputs[0].url, record.outputs[0].storageKey), title: toolLabel }],
                current: 0,
            });
        }
    };

    const handleDownloadSingle = async (output: SmartToolOutputImage, toolName: string) => {
        try {
            const ext = imageExtension(output.url, output.mimeType) || "png";
            await downloadCanvasMedia({
                url: output.url,
                storageKey: output.storageKey,
                filename: `${toolName}-${output.label || output.id.slice(0, 6)}.${ext}`,
                isImage: true,
            });
        } catch {
            message.error(isEn ? "Download failed" : "下载失败");
        }
    };

    const handleDownloadAllLayers = async (record: SmartToolHistoryRecord) => {
        if (zippingId) return;
        setZippingId(record.id);
        try {
            const zip = new JSZip();
            for (let i = 0; i < record.outputs.length; i++) {
                const layer = record.outputs[i];
                const resp = await fetch(layer.url);
                const blob = await resp.blob();
                const ext = imageExtension(layer.url, layer.mimeType) || "png";
                const safeName = (layer.label || `layer-${i + 1}`).replace(/[\\/:*?"<>|]/g, "_");
                zip.file(`${String(i + 1).padStart(2, "0")}-${safeName}.${ext}`, blob);
            }
            const content = await zip.generateAsync({ type: "blob" });
            const url = URL.createObjectURL(content);
            const link = document.createElement("a");
            link.href = url;
            link.download = `smart-layers-${record.outputs.length}.zip`;
            link.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        } catch {
            message.error(isEn ? "Export ZIP failed" : "打包下载失败");
        } finally {
            setZippingId(null);
        }
    };

    const handleSaveToAssets = async (output: SmartToolOutputImage, toolName: string) => {
        try {
            await addAsset({
                kind: "image",
                title: output.label ? `${toolName} · ${output.label}` : toolName,
                coverUrl: output.url,
                tags: [],
                data: {
                    dataUrl: output.url,
                    storageKey: output.storageKey,
                    width: output.width,
                    height: output.height,
                    bytes: output.bytes || 0,
                    mimeType: output.mimeType,
                },
            });
            message.success(isEn ? "Saved to My Assets" : "已收藏到我的资产");
        } catch {
            message.error(isEn ? "Failed to save asset" : "收藏失败");
        }
    };

    const isEmpty = runningJobs.length === 0 && history.length === 0;

    return (
        <>
            {isEmpty ? (
                <div className="flex h-full min-h-[280px] flex-col items-center justify-center gap-3 px-6 text-center">
                    <div
                        className="flex size-12 items-center justify-center rounded-full"
                        style={{
                            backgroundColor: isDark ? "rgba(255,255,255,0.055)" : "rgba(0,0,0,0.04)",
                            color: "var(--muted-foreground)",
                        }}
                    >
                        <Sparkles className="size-5" strokeWidth={1.5} />
                    </div>
                    <div className="text-[13px]" style={{ color: "var(--muted-foreground)" }}>
                        {isEn ? "No results yet" : "暂无处理记录"}
                    </div>
                </div>
            ) : (
                <div className={gridClassName || MEDIA_CARD_GRID_CLASS}>
                    {/* 进行中非阻塞占位卡（占 1 列，统一 1:1 正方形） */}
                    {runningJobs.map((job) => {
                        const meta = SMART_TOOL_BY_ID[job.toolId];
                        const toolLabel = getToolLabel(job.toolId);
                        return (
                            <div
                                key={job.id}
                                className="relative aspect-square overflow-hidden rounded-[12px]"
                                style={{
                                    backgroundColor: isDark ? "#18191e" : "#ffffff",
                                    border: `1px solid ${isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)"}`,
                                }}
                            >
                                <CanvasNodeLoadingBackdrop startedAt={job.startedAt} kind={meta?.loadingKind || "generate"} />
                                {job.partialOutputs?.length ? (
                                    // 智能分层「一层出一层显示」：已出的层做小缩略图铺在占位卡上，不等全部出完。
                                    <div className="absolute inset-0 z-[1] grid grid-cols-2 gap-1 p-1">
                                        {job.partialOutputs.map((out) => (
                                            <img
                                                key={out.id}
                                                src={safeDisplaySrc(out.url, out.storageKey)}
                                                alt={out.label || ""}
                                                className="h-full w-full rounded-[8px] object-contain"
                                                style={isDark ? CHECKER_DARK : CHECKER_LIGHT}
                                            />
                                        ))}
                                    </div>
                                ) : null}
                                <div
                                    className="pointer-events-none absolute left-2 top-2 z-10 flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                    style={ICON_BTN_STYLE}
                                >
                                    <span>{toolLabel}</span>
                                    {job.totalLayers ? (
                                        <span className="opacity-80">
                                            {job.completedLayers ?? 0}/{job.totalLayers}
                                        </span>
                                    ) : null}
                                </div>
                                <Tooltip title={isEn ? "Cancel" : "取消"} color={TOOLTIP_COLOR}>
                                    <button
                                        type="button"
                                        onClick={() => onCancelJob(job.id)}
                                        className="absolute right-2 top-2 z-10 flex size-[26px] cursor-pointer items-center justify-center rounded-[7px]"
                                        style={ICON_BTN_STYLE}
                                        aria-label={isEn ? "Cancel" : "取消"}
                                    >
                                        <X className="size-3.5" />
                                    </button>
                                </Tooltip>
                            </div>
                        );
                    })}

                    {/* 已完成记录流：单图占 1 列（一行两卡）；智能分层占 2 列原地平铺透明图层 */}
                    {history.map((record) => {
                        const toolLabel = getToolLabel(record.toolId);
                        const isLayerGroup = record.toolId === "layerSplit" && (record.outputs.length > 1 || record.cancelled === true);
                        if (!record.outputs.length) return null;

                        if (isLayerGroup) {
                            return (
                                <LayerGroupResultCard
                                    key={record.id}
                                    record={record}
                                    toolLabel={toolLabel}
                                    allowedTools={allowedTools}
                                    isEn={isEn}
                                    isDark={isDark}
                                    zipping={zippingId === record.id}
                                    onZoomLayer={(outputId) => openRecordGallery(record, outputId)}
                                    onSetWorkingImage={onSetWorkingImage}
                                    onChainTool={onChainTool}
                                    onDownloadLayer={(out) => void handleDownloadSingle(out, toolLabel)}
                                    onSaveLayer={(out) => void handleSaveToAssets(out, toolLabel)}
                                    onDownloadZip={() => void handleDownloadAllLayers(record)}
                                    onOpenInCanvas={() => onOpenInCanvas(record)}
                                    onDelete={() => onDeleteRecord(record.id)}
                                />
                            );
                        }

                        return (
                            <SingleResultCard
                                key={record.id}
                                record={record}
                                toolLabel={toolLabel}
                                allowedTools={allowedTools}
                                isEn={isEn}
                                isDark={isDark}
                                onZoom={() => openRecordGallery(record, record.outputs[0].id)}
                                onSetWorkingImage={onSetWorkingImage}
                                onChainTool={onChainTool}
                                onDownload={() => void handleDownloadSingle(record.outputs[0], toolLabel)}
                                onSave={() => void handleSaveToAssets(record.outputs[0], toolLabel)}
                                onOpenInCanvas={() => onOpenInCanvas(record)}
                                onDelete={() => onDeleteRecord(record.id)}
                                onEditSvg={onEditSvg ? (out) => onEditSvg(record, out) : undefined}
                            />
                        );
                    })}
                </div>
            )}

            {/* 原生全屏缩放画廊（包在 hidden 容器内零占位） */}
            <div className="hidden">
                <Image.PreviewGroup
                    items={previewState.items.map((item) => ({ src: item.src, alt: item.title }))}
                    preview={{
                        zIndex: 1200,
                        open: previewState.open,
                        current: previewState.current,
                        onOpenChange: (visible) => setPreviewState((prev) => ({ ...prev, open: visible })),
                        onChange: (current) => setPreviewState((prev) => ({ ...prev, current })),
                    }}
                />
            </div>
        </>
    );
}

/** 单图全出血纯图卡（严格对照「我的资产」AssetCard：静默纯图，悬停底栏左露工具名 + 右仅留常用钮与「⋯ 更多」菜单） */
function SingleResultCard({
    record,
    toolLabel,
    allowedTools,
    isEn,
    isDark,
    onZoom,
    onSetWorkingImage,
    onChainTool,
    onDownload,
    onSave,
    onOpenInCanvas,
    onDelete,
    onEditSvg,
}: {
    record: SmartToolHistoryRecord;
    toolLabel: string;
    allowedTools: readonly SmartToolMeta[];
    isEn: boolean;
    isDark: boolean;
    onZoom: () => void;
    onSetWorkingImage: (image: SmartToolImageRef) => void;
    onChainTool: (toolId: SmartToolId, image: SmartToolImageRef) => void;
    onDownload: () => void;
    onSave: () => void;
    onOpenInCanvas: () => void;
    onDelete: () => void;
    onEditSvg?: (output: SmartToolOutputImage) => void;
}) {
    const { t } = useTranslation();
    const { modal } = App.useApp();
    const primary = record.outputs[0];
    const [compareMode, setCompareMode] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const [splitPct, setSplitPct] = useState(50);
    const [imgFallback, setImgFallback] = useState(false);
    const [sourceImgFallback, setSourceImgFallback] = useState(false);
    const [infoOpen, setInfoOpen] = useState(false);

    const canCompare = Boolean(record.source?.url) && record.toolId !== "outpaint";
    const isTransparent =
        Boolean(primary.isTransparent) ||
        record.toolId === "matting" ||
        (record.toolId === "layerSplit" && !primary.isBackground);
    const displaySrc = imgFallback ? primary.url : safeDisplaySrc(primary.url, primary.storageKey);

    const imageRef: SmartToolImageRef = {
        url: primary.url,
        storageKey: primary.storageKey,
        width: primary.width,
        height: primary.height,
        mimeType: primary.mimeType,
        name: primary.label || toolLabel,
        ...(primary.svgUrl ? { svgUrl: primary.svgUrl, svgStorageKey: primary.svgStorageKey } : {}),
    };

    const handleDownloadSvg = () => {
        if (!primary.svgUrl) return;
        const link = document.createElement("a");
        link.href = primary.svgUrl;
        link.download = `${(primary.label || toolLabel).replace(/[\\/:*?"<>|]/g, "_")}.svg`;
        link.click();
    };

    const confirmDelete = () => {
        modal.confirm({
            title: isEn ? "Delete this record?" : "确定删除这条记录？",
            okText: isEn ? "Delete" : "删除",
            cancelText: isEn ? "Cancel" : "取消",
            okButtonProps: { danger: true },
            centered: true,
            onOk: onDelete,
        });
    };

    const moreMenuItems: MenuProps["items"] = [
        ...(primary.svgUrl && onEditSvg
            ? [
                  {
                      key: "editSvg",
                      icon: <FileCode2 className="size-3.5" />,
                      label: isEn ? "Edit vector SVG" : "编辑矢量图",
                      onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                          domEvent.stopPropagation();
                          onEditSvg(primary);
                      },
                  },
                  {
                      key: "downloadSvg",
                      icon: <Download className="size-3.5" />,
                      label: isEn ? "Download .svg" : "下载 .svg",
                      onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                          domEvent.stopPropagation();
                          handleDownloadSvg();
                      },
                  },
              ]
            : []),
        ...(canCompare
            ? [
                  {
                      key: "compare",
                      icon: <Columns2 className="size-3.5" />,
                      label: compareMode ? (isEn ? "Exit compare" : "退出对比") : isEn ? "Before / After" : "前后对比",
                      onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                          domEvent.stopPropagation();
                          setCompareMode((v) => !v);
                      },
                  },
              ]
            : []),
        ...(allowedTools.length
            ? [
                  {
                      key: "chain",
                      icon: <WandSparkles className="size-3.5" />,
                      label: isEn ? "Continue with tool" : "继续加工",
                      children: allowedTools.map((tool) => ({
                          key: `chain:${tool.id}`,
                          icon: smartToolMenuIcon(tool.id),
                          label: t(tool.titleKey as any, { defaultValue: isEn ? tool.titleEn : tool.titleZh }),
                          onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                              domEvent.stopPropagation();
                              onChainTool(tool.id, imageRef);
                          },
                      })),
                  },
              ]
            : []),
        {
            key: "canvas",
            icon: <ExternalLink className="size-3.5" />,
            label: isEn ? "Open in Canvas" : "在画布打开",
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                onOpenInCanvas();
            },
        },
        {
            key: "save",
            icon: <BookmarkPlus className="size-3.5" />,
            label: isEn ? "Save to My Assets" : "加入我的资产",
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                onSave();
            },
        },
        {
            key: "info",
            icon: <Info className="size-3.5" />,
            label: t("canvas.nodeToolbar.infoTitle"),
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                setMenuOpen(false);
                setInfoOpen(true);
            },
        },
        { type: "divider" },
        {
            key: "delete",
            icon: <Trash2 className="size-3.5" />,
            label: isEn ? "Delete" : "删除",
            danger: true,
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                confirmDelete();
            },
        },
    ];

    const handleCompareMove = (event: MouseEvent<HTMLDivElement>) => {
        if (!compareMode) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (rect.width <= 0) return;
        setSplitPct(Math.max(5, Math.min(95, ((event.clientX - rect.left) / rect.width) * 100)));
    };

    const overlayVisibleClass = menuOpen
        ? "opacity-100 pointer-events-auto"
        : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto";

    return (
        <>
        <div
            draggable={!compareMode}
            onDragStart={(e) => attachDragImage(e, imageRef)}
            onMouseMove={handleCompareMove}
            onClick={() => {
                if (!compareMode) onZoom();
            }}
            className={`group relative aspect-square w-full overflow-hidden rounded-[12px] select-none transition-transform duration-200 hover:-translate-y-0.5 ${
                compareMode ? "cursor-ew-resize" : "cursor-zoom-in"
            }`}
            style={{
                ...(isTransparent
                    ? isDark
                        ? CHECKER_DARK
                        : CHECKER_LIGHT
                    : { backgroundColor: isDark ? "#18191e" : "#ffffff" }),
                border: `1px solid ${isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)"}`,
            }}
        >
            <img
                src={displaySrc}
                alt={toolLabel}
                loading="lazy"
                onError={() => setImgFallback(true)}
                className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.025]"
            />

            {/* 原地前后对比（仅开启对比时右上浮出退出钮） */}
            {compareMode && canCompare ? (
                <>
                    <img
                        src={sourceImgFallback ? record.source.url : safeDisplaySrc(record.source.url, record.source.storageKey)}
                        alt=""
                        draggable={false}
                        onError={() => setSourceImgFallback(true)}
                        className="pointer-events-none absolute inset-0 h-full w-full object-cover"
                        style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                    />
                    <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 w-[1.5px]"
                        style={{
                            left: `${splitPct}%`,
                            backgroundColor: "rgba(255,255,255,0.92)",
                            boxShadow: "0 0 10px rgba(0,0,0,0.45)",
                        }}
                    />
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            setCompareMode(false);
                        }}
                        className="absolute right-2 top-2 z-10 flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-opacity hover:opacity-90"
                        style={ICON_BTN_STYLE}
                    >
                        <X className="size-3" />
                        <span>{isEn ? "Exit" : "退出"}</span>
                    </button>
                </>
            ) : null}

            {/* 左上角常驻「编辑 SVG」按钮：矢量编辑产物主功能就是继续编辑，无需藏在 ⋯ 菜单里 */}
            {primary.svgUrl && onEditSvg && !compareMode ? (
                <button
                    type="button"
                    aria-label={isEn ? "Edit SVG" : "编辑 SVG"}
                    onClick={(e) => {
                        e.stopPropagation();
                        onEditSvg(primary);
                    }}
                    className="absolute left-2 top-2 z-10 flex h-7 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[11px] font-medium transition-transform duration-150 hover:scale-[1.03]"
                    style={ICON_BTN_STYLE}
                >
                    <FileCode2 className="size-3.5" />
                    <span>{isEn ? "Edit" : "编辑"}</span>
                </button>
            ) : null}

            {/* 悬停底栏（对照我的资产：左单行工具名 + 右常用操作 + 「⋯」更多菜单） */}
            <div
                onClick={(e) => e.stopPropagation()}
                className={`absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/80 via-black/40 to-transparent p-2.5 pt-10 transition-opacity duration-200 ${overlayVisibleClass}`}
            >
                <span className="min-w-0 flex-1 truncate pb-0.5 text-[12px] font-medium text-white/95 drop-shadow-sm">
                    {toolLabel}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                    <Tooltip title={isEn ? "Use image" : "设为工作图"} color={TOOLTIP_COLOR}>
                        <button
                            type="button"
                            aria-label={isEn ? "Use image" : "设为工作图"}
                            onClick={() => onSetWorkingImage(imageRef)}
                            className="flex size-[26px] cursor-pointer items-center justify-center rounded-[7px]"
                            style={ICON_BTN_STYLE}
                        >
                            <ArrowUpLeft className="size-3.5" />
                        </button>
                    </Tooltip>
                    <Tooltip title={isEn ? "Download" : "下载原图"} color={TOOLTIP_COLOR}>
                        <button
                            type="button"
                            aria-label={isEn ? "Download" : "下载原图"}
                            onClick={onDownload}
                            className="flex size-[26px] cursor-pointer items-center justify-center rounded-[7px]"
                            style={ICON_BTN_STYLE}
                        >
                            <Download className="size-3.5" />
                        </button>
                    </Tooltip>
                    <Dropdown
                        trigger={["click"]}
                        placement="topRight"
                        open={menuOpen}
                        onOpenChange={setMenuOpen}
                        menu={{ items: moreMenuItems }}
                    >
                        <button
                            type="button"
                            aria-label={isEn ? "More actions" : "更多操作"}
                            className="flex size-[26px] cursor-pointer items-center justify-center rounded-[7px]"
                            style={ICON_BTN_STYLE}
                        >
                            <MoreHorizontal className="size-3.5" />
                        </button>
                    </Dropdown>
                </div>
            </div>
        </div>
        {/* 弹窗放卡片根节点外：React 合成事件会穿过 portal 冒泡，放里面点弹窗会触发卡片 onClick（开大图） */}
        <ToolResultInfoModal record={record} toolLabel={toolLabel} isEn={isEn} open={infoOpen} onClose={() => setInfoOpen(false)} />
        </>
    );
}

/** 智能分层分组卡（方案 A：自适应原图比例去黑边、弱化外框、静默纯图与单图卡视觉统一、操作收进 ⋯） */
function LayerGroupResultCard({
    record,
    toolLabel,
    allowedTools,
    isEn,
    isDark,
    zipping,
    onZoomLayer,
    onSetWorkingImage,
    onChainTool,
    onDownloadLayer,
    onSaveLayer,
    onDownloadZip,
    onOpenInCanvas,
    onDelete,
}: {
    record: SmartToolHistoryRecord;
    toolLabel: string;
    allowedTools: readonly SmartToolMeta[];
    isEn: boolean;
    isDark: boolean;
    zipping: boolean;
    onZoomLayer: (outputId: string) => void;
    onSetWorkingImage: (image: SmartToolImageRef) => void;
    onChainTool: (toolId: SmartToolId, image: SmartToolImageRef) => void;
    onDownloadLayer: (out: SmartToolOutputImage) => void;
    onSaveLayer: (out: SmartToolOutputImage) => void;
    onDownloadZip: () => void;
    onOpenInCanvas: () => void;
    onDelete: () => void;
}) {
    const { t } = useTranslation();
    const { modal } = App.useApp();
    const [failedIds, setFailedIds] = useState<Record<string, boolean>>({});
    const [openMenuLayerId, setOpenMenuLayerId] = useState<string | null>(null);
    const [infoOpen, setInfoOpen] = useState(false);

    const layerCount = record.outputs.length;
    const effectiveConfig = useEffectiveConfig();
    const [retrying, setRetrying] = useState(false);
    const failedLayers = record.failedLayers || [];
    const plannedCount = layerCount + failedLayers.length;
    const cancelled = record.cancelled === true;

    const handleRetryFailed = async () => {
        if (!failedLayers.length || retrying) return;
        setRetrying(true);
        try {
            const targets = failedLayers.map((fl) => ({ index: fl.index, name: fl.name }));
            const { outputs: newOutputs, failedLayers: stillFailed } = await retryLayerSplitLayers(record.source, targets, effectiveConfig, {
                model: record.model,
            });
            await useSmartToolsStore.getState().updateRecordOutputs(record.id, newOutputs, stillFailed);
        } finally {
            setRetrying(false);
        }
    };

    const confirmDelete = () => {
        modal.confirm({
            title: isEn ? "Delete this record?" : "确定删除这条记录？",
            okText: isEn ? "Delete" : "删除",
            cancelText: isEn ? "Cancel" : "取消",
            okButtonProps: { danger: true },
            centered: true,
            onOk: onDelete,
        });
    };

    const groupMenuItems: MenuProps["items"] = [
        {
            key: "canvas",
            icon: <ExternalLink className="size-3.5" />,
            label: isEn ? "Open in Canvas" : "在画布打开",
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                onOpenInCanvas();
            },
        },
        {
            key: "info",
            icon: <Info className="size-3.5" />,
            label: t("canvas.nodeToolbar.infoTitle"),
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                setInfoOpen(true);
            },
        },
        { type: "divider" },
        {
            key: "delete",
            icon: <Trash2 className="size-3.5" />,
            label: isEn ? "Delete" : "删除",
            danger: true,
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                confirmDelete();
            },
        },
    ];

    return (
        <div
            className="col-span-full overflow-hidden rounded-[14px] p-2.5"
            style={{
                backgroundColor: isDark ? "rgba(255,255,255,0.024)" : "rgba(0,0,0,0.024)",
                border: `1px solid ${isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)"}`,
            }}
        >
            <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                    <Layers className="size-3.5 shrink-0 opacity-65" />
                    <span className="truncate text-[12px] font-medium" style={{ color: isDark ? "#f0f0f2" : "#171717" }}>
                        {toolLabel}
                    </span>
                    <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                        {layerCount} {isEn ? "layers" : "层"}
                    </span>
                </div>
                <div className="flex items-center gap-1">
                    <Tooltip title={isEn ? "Download ZIP" : "打包下载"} color={TOOLTIP_COLOR}>
                        <button
                            type="button"
                            disabled={zipping}
                            onClick={onDownloadZip}
                            className="flex size-6 cursor-pointer items-center justify-center rounded-[6px] transition-opacity hover:opacity-80"
                            style={{ color: "var(--muted-foreground)" }}
                        >
                            <Package className="size-3.5" />
                        </button>
                    </Tooltip>
                    <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: groupMenuItems }}>
                        <button
                            type="button"
                            aria-label={isEn ? "More actions" : "更多操作"}
                            className="flex size-6 cursor-pointer items-center justify-center rounded-[6px] transition-opacity hover:opacity-80"
                            style={{ color: "var(--muted-foreground)" }}
                        >
                            <MoreHorizontal className="size-3.5" />
                        </button>
                    </Dropdown>
                </div>
            </div>

            {failedLayers.length > 0 ? (
                <div
                    className="mb-2 rounded-[10px] px-2.5 py-2 text-[11px]"
                    style={{
                        backgroundColor: isDark ? "rgba(240,160,60,0.08)" : "rgba(240,160,60,0.10)",
                        border: "1px solid " + (isDark ? "rgba(240,160,60,0.22)" : "rgba(240,160,60,0.25)"),
                        color: isDark ? "#f0c177" : "#8a5a12",
                    }}
                >
                    <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1 font-medium">
                            <CircleAlert className="size-3.5 shrink-0" />
                            <span className="truncate">
                                {cancelled
                                    ? isEn
                                        ? "Cancelled · " + layerCount + " done / " + failedLayers.length + " not generated · credits refunded"
                                        : "已取消 · 已出 " + layerCount + " 层 / 未出 " + failedLayers.length + " 层 · 未出层积分已退回"
                                    : isEn
                                      ? "Planned " + plannedCount + " · Done " + layerCount + " · Failed " + failedLayers.length
                                      : "计划 " + plannedCount + " 层 / 成功 " + layerCount + " 层 / 失败 " + failedLayers.length + " 层"}
                            </span>
                        </span>
                        <button
                            type="button"
                            disabled={retrying}
                            onClick={() => void handleRetryFailed()}
                            className="flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            <RotateCcw className={"size-3" + (retrying ? " animate-spin" : "")} />
                            {cancelled ? (isEn ? "Retry missing" : "重试未出层") : isEn ? "Retry failed" : "重试失败层"}
                        </button>
                    </div>
                    <ul className="mt-1 list-none space-y-0.5 pl-0 opacity-90">
                        {failedLayers.map((fl) => (
                            <li key={fl.index} className="truncate">
                                {"L" + fl.index + " · " + fl.name + "：" + fl.error}
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}

            <div className={MEDIA_CARD_GRID_CLASS}>
                {record.outputs.map((layer) => {
                    const src = failedIds[layer.id] ? layer.url : safeDisplaySrc(layer.url, layer.storageKey);
                    const layerRef: SmartToolImageRef = {
                        url: layer.url,
                        storageKey: layer.storageKey,
                        width: layer.width,
                        height: layer.height,
                        mimeType: layer.mimeType,
                        name: layer.label || toolLabel,
                    };
                    const overlayVisible =
                        openMenuLayerId === layer.id
                            ? "opacity-100 pointer-events-auto"
                            : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto";
                    return (
                        <div
                            key={layer.id}
                            draggable
                            onDragStart={(e) => attachDragImage(e, layerRef)}
                            onClick={() => onZoomLayer(layer.id)}
                            className="group relative aspect-square cursor-zoom-in overflow-hidden rounded-[11px] select-none transition-transform duration-200 hover:-translate-y-0.5"
                            style={{
                                ...(layer.isBackground
                                    ? { backgroundColor: isDark ? "#101114" : "#f3f3f3" }
                                    : isDark
                                      ? CHECKER_DARK
                                      : CHECKER_LIGHT),
                                border: `1px solid ${isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)"}`,
                            }}
                        >
                            <img
                                src={src}
                                alt={layer.label || ""}
                                loading="lazy"
                                onError={() => setFailedIds((prev) => ({ ...prev, [layer.id]: true }))}
                                className={`h-full w-full transition-transform duration-300 group-hover:scale-[1.025] ${
                                    layer.isBackground ? "object-cover" : "object-contain"
                                }`}
                            />
                            {/* 静默纯图，悬停底栏样式与单图卡 100% 统一：左层名 + 右 [设为工作图, 下载, ⋯] */}
                            <div
                                onClick={(e) => e.stopPropagation()}
                                className={`absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/80 via-black/40 to-transparent p-2.5 pt-10 transition-opacity duration-200 ${overlayVisible}`}
                            >
                                <span className="min-w-0 flex-1 truncate pb-0.5 text-[12px] font-medium text-white/95 drop-shadow-sm">
                                    {layer.label || "Layer"}
                                </span>
                                <div className="flex shrink-0 items-center gap-1">
                                    <Tooltip title={isEn ? "Use layer" : "设为工作图"} color={TOOLTIP_COLOR}>
                                        <button
                                            type="button"
                                            aria-label={isEn ? "Use layer" : "设为工作图"}
                                            onClick={() => onSetWorkingImage(layerRef)}
                                            className="flex size-[26px] cursor-pointer items-center justify-center rounded-[7px]"
                                            style={ICON_BTN_STYLE}
                                        >
                                            <ArrowUpLeft className="size-3.5" />
                                        </button>
                                    </Tooltip>
                                    <Tooltip title={isEn ? "Download" : "下载"} color={TOOLTIP_COLOR}>
                                        <button
                                            type="button"
                                            aria-label={isEn ? "Download" : "下载"}
                                            onClick={() => onDownloadLayer(layer)}
                                            className="flex size-[26px] cursor-pointer items-center justify-center rounded-[7px]"
                                            style={ICON_BTN_STYLE}
                                        >
                                            <Download className="size-3.5" />
                                        </button>
                                    </Tooltip>
                                    <Dropdown
                                        trigger={["click"]}
                                        placement="topRight"
                                        open={openMenuLayerId === layer.id}
                                        onOpenChange={(visible) => setOpenMenuLayerId(visible ? layer.id : null)}
                                        menu={{
                                            items: [
                                                ...(allowedTools.length
                                                    ? [
                                                          {
                                                              key: "chain",
                                                              icon: <WandSparkles className="size-3.5" />,
                                                              label: isEn ? "Continue with tool" : "继续加工",
                                                              children: allowedTools.map((tool) => ({
                                                                  key: `layer-chain:${tool.id}`,
                                                                  icon: smartToolMenuIcon(tool.id),
                                                                  label: t(tool.titleKey as any, {
                                                                      defaultValue: isEn ? tool.titleEn : tool.titleZh,
                                                                  }),
                                                                  onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                                                      domEvent.stopPropagation();
                                                                      setOpenMenuLayerId(null);
                                                                      onChainTool(tool.id, layerRef);
                                                                  },
                                                              })),
                                                          },
                                                      ]
                                                    : []),
                                                {
                                                    key: "save",
                                                    icon: <BookmarkPlus className="size-3.5" />,
                                                    label: isEn ? "Save to My Assets" : "加入我的资产",
                                                    onClick: ({ domEvent }) => {
                                                        domEvent.stopPropagation();
                                                        onSaveLayer(layer);
                                                    },
                                                },
                                            ],
                                        }}
                                    >
                                        <button
                                            type="button"
                                            aria-label={isEn ? "More actions" : "更多操作"}
                                            className="flex size-[26px] cursor-pointer items-center justify-center rounded-[7px]"
                                            style={ICON_BTN_STYLE}
                                        >
                                            <MoreHorizontal className="size-3.5" />
                                        </button>
                                    </Dropdown>
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
            <ToolResultInfoModal record={record} toolLabel={toolLabel} isEn={isEn} open={infoOpen} onClose={() => setInfoOpen(false)} />
        </div>
    );
}
