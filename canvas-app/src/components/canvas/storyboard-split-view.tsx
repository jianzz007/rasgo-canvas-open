import { useEffect, useRef, useState } from "react";
import { Popconfirm, Popover, Tooltip } from "antd";
import {
    AlertTriangle,
    Check,
    ChevronDown,
    Copy,
    ImagePlus,
    LoaderCircle,
    Lock,
    MessageSquareQuote,
    Play,
    Plus,
    Trash2,
    Volume2,
    X,
} from "lucide-react";

import { useSettingsPalette } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { resolveEffectiveStoryboardVideoMode, type StoryboardVideoRefMode } from "@/lib/canvas/storyboard-video-mode";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import type { VideoModelSpec } from "@/lib/video/video-model-spec";
import type { CanvasNodeData, CanvasStoryboardRow } from "@/types/canvas";

const SHOT_SIZES = ["远景", "全景", "中景", "近景", "特写"] as const;
const CAMERA_MOVES = ["固定", "推", "拉", "摇", "移", "跟", "环绕"] as const;
const DURATIONS = [5, 10, 15] as const;
const RAIL_WIDTH_KEY = "rasgo_studio_split_rail_w";
const DEFAULT_RAIL_WIDTH = 300;
const MIN_RAIL_WIDTH = 220;
const MAX_RAIL_WIDTH = 720;

function readSavedRailWidth(): number {
    try {
        const raw = Number(localStorage.getItem(RAIL_WIDTH_KEY));
        if (Number.isFinite(raw) && raw >= MIN_RAIL_WIDTH && raw <= MAX_RAIL_WIDTH) return Math.round(raw);
    } catch {
        /* ignore */
    }
    return DEFAULT_RAIL_WIDTH;
}

function estimateDialogueSec(text: string): number {
    const clean = text.replace(/[\s，。！？、；：,.!?;:]/g, "");
    return clean ? Math.ceil(clean.length / 3.5) : 0;
}

export function StoryboardSplitView({
    rows,
    activeRowId,
    onActiveRowChange,
    validSelected,
    dragRowId,
    dragOverRowId,
    dragProps,
    renderSelectCheckbox,
    characterNodes,
    mediaModeByRow,
    setMediaModeByRow,
    canCancelVideo,
    vidRefMode = "fl",
    vidSpec = null,
    canGenImage = true,
    canGenVideo = true,
    onUpdateRow,
    onDuplicateRow,
    onRemoveRow,
    onRunSingleFrame,
    onRunSingleVideo,
    onCancelFrame,
    onCancelVideo,
    onOpenFramePreview,
}: {
    rows: CanvasStoryboardRow[];
    activeRowId: string;
    onActiveRowChange: (rowId: string) => void;
    validSelected: string[];
    dragRowId: string | null;
    dragOverRowId: string | null;
    dragProps: (rowId: string) => Record<string, unknown>;
    renderSelectCheckbox: (rowId: string) => React.ReactNode;
    characterNodes: CanvasNodeData[];
    mediaModeByRow: Record<string, "frame" | "video">;
    setMediaModeByRow: React.Dispatch<React.SetStateAction<Record<string, "frame" | "video">>>;
    canCancelVideo: boolean;
    vidRefMode?: StoryboardVideoRefMode;
    vidSpec?: VideoModelSpec | null;
    canGenImage?: boolean;
    canGenVideo?: boolean;
    onUpdateRow: (rowId: string, patch: Partial<CanvasStoryboardRow>) => void;
    onDuplicateRow: (rowId: string) => void;
    onRemoveRow: (rowId: string) => void;
    onRunSingleFrame: (rowId: string) => void;
    onRunSingleVideo: (rowId: string) => void;
    onCancelFrame: (rowId: string) => void;
    onCancelVideo: (rowId: string) => void;
    onOpenFramePreview: (row: CanvasStoryboardRow) => void;
    onZoomVideo?: (url: string, title: string) => void;
}) {
    const p = useSettingsPalette();
    const isDark = p.isDark;

    const [sizeOpen, setSizeOpen] = useState(false);
    const [moveOpen, setMoveOpen] = useState(false);
    const [charPickerOpen, setCharPickerOpen] = useState(false);
    const [inlinePlaying, setInlinePlaying] = useState(false);
    const [railWidth, setRailWidth] = useState<number>(readSavedRailWidth);
    const [resizingRail, setResizingRail] = useState(false);
    const [nowMs, setNowMs] = useState<number>(() => Date.now());
    const containerRef = useRef<HTMLDivElement | null>(null);
    const busyStartedAtRef = useRef<Map<string, number>>(new Map());

    // 记录每镜独立开始时间，切镜再切回也能延续真实已耗时秒数
    useEffect(() => {
        const map = busyStartedAtRef.current;
        const activeKeys = new Set<string>();
        const now = Date.now();
        for (const r of rows) {
            if (r.frameStatus === "loading") {
                const k = `${r.id}:frame`;
                activeKeys.add(k);
                if (!map.has(k)) map.set(k, now);
            }
            if (r.videoStatus === "loading") {
                const k = `${r.id}:video`;
                activeKeys.add(k);
                if (!map.has(k)) map.set(k, now);
            }
        }
        for (const k of Array.from(map.keys())) {
            if (!activeKeys.has(k)) map.delete(k);
        }
        if (activeKeys.size === 0) return;
        setNowMs(Date.now());
        const timer = window.setInterval(() => setNowMs(Date.now()), 500);
        return () => window.clearInterval(timer);
    }, [rows]);

    const activeRow = rows.find((r) => r.id === activeRowId) || rows[0];
    const activeIdx = activeRow ? rows.findIndex((r) => r.id === activeRow.id) : -1;

    useEffect(() => {
        setInlinePlaying(false);
    }, [activeRow?.id]);

    // 键盘 ↑ / ↓ 快速切镜审片（输入框聚焦时不触发）
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            const el = e.target as HTMLElement | null;
            const tag = el?.tagName?.toLowerCase();
            if (tag === "input" || tag === "textarea" || tag === "select" || el?.isContentEditable) return;
            if (e.key === "ArrowDown") {
                if (activeIdx >= 0 && activeIdx < rows.length - 1) {
                    e.preventDefault();
                    onActiveRowChange(rows[activeIdx + 1].id);
                }
            } else if (e.key === "ArrowUp") {
                if (activeIdx > 0) {
                    e.preventDefault();
                    onActiveRowChange(rows[activeIdx - 1].id);
                }
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [activeIdx, rows, onActiveRowChange]);

    if (!activeRow) return null;

    const borderSoft = isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)";
    const surfaceBg = isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.025)";
    const chipBg = isDark ? "rgba(255,255,255,0.06)" : "#ffffff";

    const hasVideo = Boolean(activeRow.videoUrl);
    const hasFrame = Boolean(activeRow.frameUrl);
    const isFrameBusy = activeRow.frameStatus === "loading";
    const isVideoBusy = activeRow.videoStatus === "loading";
    const mode: "video" | "frame" = hasVideo ? (mediaModeByRow[activeRow.id] || "video") : "frame";
    const showingVideo = hasVideo && mode === "video";
    const boundCharIds = activeRow.characterNodeIds || [];
    const hasBoundVoiceRef = boundCharIds.some((cid) => Boolean(characterNodes.find((n) => n.id === cid)?.metadata?.characterProfile?.voiceUrl));
    const showVoiceConflictToggle = hasBoundVoiceRef && Boolean(vidSpec?.refs?.framesExclusive) && !vidSpec?.refs?.firstLastOnly;
    const effectiveModeInfo = resolveEffectiveStoryboardVideoMode({
        preferredMode: vidRefMode,
        hasRefAudio: hasBoundVoiceRef,
        spec: vidSpec,
        rowModeOverride: activeRow.videoRefMode,
    });
    const dialogueSec = estimateDialogueSec(activeRow.dialogue || "");
    const dialogueTooLong = dialogueSec > (activeRow.durationSec || 5);
    const hasContent = Boolean(activeRow.prompt.trim() || activeRow.dialogue?.trim() || hasFrame || hasVideo);

    const toggleChar = (charId: string) => {
        const next = boundCharIds.includes(charId)
            ? boundCharIds.filter((id) => id !== charId)
            : [...boundCharIds, charId];
        onUpdateRow(activeRow.id, { characterNodeIds: next });
    };

    const renderMenuList = (options: readonly string[], current: string, onPick: (val: string) => void) => (
        <div className="flex w-[108px] flex-col gap-0.5">
            {options.map((opt) => {
                const selected = opt === current;
                return (
                    <button
                        key={opt}
                        type="button"
                        onClick={() => onPick(opt)}
                        className="flex cursor-pointer items-center justify-between rounded-[7px] px-2.5 py-1.5 text-left text-xs transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                        style={{
                            color: selected ? p.text : p.muted,
                            fontWeight: selected ? 600 : 400,
                            backgroundColor: selected ? (isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.05)") : "transparent",
                        }}
                    >
                        <span>{opt}</span>
                        {selected ? <Check className="size-3" /> : null}
                    </button>
                );
            })}
        </div>
    );

    const handleRailResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const container = containerRef.current;
        if (!container) return;
        const startX = e.clientX;
        const originW = railWidth;
        const containerW = container.getBoundingClientRect().width;
        const maxAllowed = Math.min(MAX_RAIL_WIDTH, Math.max(MIN_RAIL_WIDTH, Math.floor(containerW * 0.5)));
        let latest = originW;
        setResizingRail(true);
        const prevCursor = document.body.style.cursor;
        const prevSelect = document.body.style.userSelect;
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";

        const move = (ev: PointerEvent) => {
            latest = Math.round(Math.max(MIN_RAIL_WIDTH, Math.min(maxAllowed, originW + (ev.clientX - startX))));
            setRailWidth(latest);
        };
        const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            document.body.style.cursor = prevCursor;
            document.body.style.userSelect = prevSelect;
            setResizingRail(false);
            try {
                localStorage.setItem(RAIL_WIDTH_KEY, String(latest));
            } catch {
                /* ignore */
            }
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };

    const handleRailReset = () => {
        setRailWidth(DEFAULT_RAIL_WIDTH);
        try {
            localStorage.setItem(RAIL_WIDTH_KEY, String(DEFAULT_RAIL_WIDTH));
        } catch {
            /* ignore */
        }
    };

    return (
        <div
            ref={containerRef}
            className="flex h-full min-h-0 flex-col md:flex-row"
            style={{ "--split-rail-w": `${railWidth}px` } as React.CSSProperties}
        >
            {/* ── 左侧：紧凑镜次轨（支持拖拽调宽、勾选与拖拽排序） ── */}
            <aside
                className="flex w-full shrink-0 flex-col border-b md:w-[var(--split-rail-w)] md:border-b-0"
                style={{ borderColor: borderSoft }}
            >
                <div className="thin-scrollbar flex flex-1 gap-1 overflow-x-auto p-2 md:flex-col md:overflow-x-hidden md:overflow-y-auto">
                    {rows.map((row) => {
                        const isActive = row.id === activeRow.id;
                        const isChecked = validSelected.includes(row.id);
                        const isDropTarget = dragOverRowId === row.id && dragRowId !== row.id;
                        const busy = row.frameStatus === "loading" || row.videoStatus === "loading";
                        const dotColor = busy
                            ? "#60a5fa"
                            : row.videoUrl
                              ? "#34d399"
                              : row.frameUrl
                                ? "#fbbf24"
                                : isDark
                                  ? "rgba(255,255,255,0.28)"
                                  : "rgba(0,0,0,0.22)";

                        return (
                            <div
                                key={row.id}
                                {...dragProps(row.id)}
                                onClick={() => onActiveRowChange(row.id)}
                                className="group flex w-[200px] shrink-0 cursor-pointer select-none items-center gap-2.5 rounded-[10px] border p-2 transition md:w-auto"
                                style={{
                                    borderColor: isActive
                                        ? isDark
                                            ? "rgba(255,255,255,0.26)"
                                            : "rgba(0,0,0,0.24)"
                                        : "transparent",
                                    backgroundColor: isActive
                                        ? isDark
                                            ? "rgba(255,255,255,0.065)"
                                            : "rgba(0,0,0,0.045)"
                                        : isChecked
                                          ? isDark
                                              ? "rgba(255,255,255,0.03)"
                                              : "rgba(0,0,0,0.02)"
                                          : "transparent",
                                    opacity: dragRowId === row.id ? 0.45 : 1,
                                    boxShadow: isDropTarget ? "inset 0 2px 0 0 #fafafa" : undefined,
                                }}
                            >
                                <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                                    {renderSelectCheckbox(row.id)}
                                </div>

                                <div
                                    className="relative aspect-[16/9] shrink-0 overflow-hidden rounded-[6px]"
                                    style={{
                                        width: `${Math.round(Math.max(72, Math.min(136, railWidth * 0.25)))}px`,
                                        backgroundColor: isDark ? "#0d0d11" : "#e9eaee",
                                    }}
                                >
                                    {row.frameUrl ? (
                                        <img
                                            src={thumbnailUrl(row.frameUrl)}
                                            alt={row.shotNumber}
                                            draggable={false}
                                            className="size-full object-cover"
                                        />
                                    ) : row.videoUrl ? (
                                        <video src={row.videoUrl} muted playsInline className="size-full object-cover" />
                                    ) : null}

                                    <span
                                        className="absolute left-1 top-1 rounded px-1 font-mono text-[9px] font-semibold leading-tight text-white"
                                        style={{ backgroundColor: "rgba(10,10,14,0.68)" }}
                                    >
                                        {row.shotNumber}
                                    </span>

                                    {busy ? (
                                        <span className="absolute inset-0 grid place-items-center bg-black/45">
                                            <LoaderCircle className="size-3.5 animate-spin text-white" />
                                        </span>
                                    ) : (
                                        <span
                                            className="absolute bottom-1 right-1 size-1.5 rounded-full shadow"
                                            style={{ backgroundColor: dotColor }}
                                        />
                                    )}
                                </div>

                                <div className="min-w-0 flex-1 space-y-0.5">
                                    <div className="flex items-center justify-between gap-1 font-mono text-[10.5px]" style={{ color: p.muted }}>
                                        <span className="truncate">
                                            {row.shotSize} · {row.cameraMove || "固定"}
                                        </span>
                                        <span className="shrink-0 tabular-nums">{row.durationSec || 5}s</span>
                                    </div>
                                    <p
                                        className={`break-words text-[12px] leading-[1.55] ${
                                            railWidth >= 500 ? "line-clamp-3" : railWidth >= 340 ? "line-clamp-2" : "line-clamp-1"
                                        }`}
                                        style={{
                                            color: isActive ? p.text : p.muted,
                                            fontWeight: isActive ? 500 : 400,
                                        }}
                                    >
                                        {row.dialogue?.trim() || row.prompt.trim() || "空白镜次"}
                                    </p>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </aside>

            {/* ── 可左右拖动分隔条（8px 热区，双击复位 276px） ── */}
            <div
                role="separator"
                aria-orientation="vertical"
                aria-label="调整分镜栏宽度"
                onPointerDown={handleRailResizeStart}
                onDoubleClick={handleRailReset}
                className="group/resizer relative hidden w-[1px] shrink-0 cursor-col-resize select-none md:block"
                style={{ backgroundColor: borderSoft }}
            >
                <span className="absolute inset-y-0 -left-[4px] -right-[4px] z-20" />
                <span
                    className={`pointer-events-none absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 transition-opacity ${
                        resizingRail ? "opacity-100" : "opacity-0 group-hover/resizer:opacity-100"
                    }`}
                    style={{ backgroundColor: isDark ? "rgba(250,250,250,0.55)" : "rgba(24,24,27,0.45)" }}
                />
            </div>

            {/* ── 右侧：大影院视口 + 单行参数工具条 + 一体化编剧卡片（2K/4K 下居中限宽并放大视口） ── */}
            <main className="thin-scrollbar flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-5 py-4 xl:px-7">
                <div className="mx-auto flex min-h-0 w-full max-w-[1360px] flex-1 flex-col gap-3.5">
                {/* 大视口预览舞台（随窗口高度自适应：1280×720 一屏同显，2K 屏展开至 640px 高） */}
                <div
                    className="group relative flex min-h-[200px] max-h-[min(640px,56vh)] w-full flex-1 items-center justify-center overflow-hidden rounded-[12px]"
                    style={{
                        backgroundColor: "#08080b",
                        border: `1px solid ${borderSoft}`,
                        boxShadow: isDark ? "0 10px 30px rgba(0,0,0,0.45)" : "0 8px 24px rgba(0,0,0,0.08)",
                    }}
                >
                    {showingVideo ? (
                        <video
                            key={activeRow.videoUrl}
                            src={activeRow.videoUrl}
                            poster={activeRow.frameUrl ? thumbnailUrl(activeRow.frameUrl) : undefined}
                            controls={inlinePlaying}
                            autoPlay={inlinePlaying}
                            playsInline
                            loop
                            onPlay={() => setInlinePlaying(true)}
                            className="size-full object-contain"
                        />
                    ) : hasFrame ? (
                        <img
                            src={activeRow.frameUrl}
                            alt={activeRow.shotNumber}
                            draggable={false}
                            onClick={() => onOpenFramePreview(activeRow)}
                            className="size-full cursor-zoom-in object-contain"
                        />
                    ) : (
                        <div className="flex size-full flex-col items-center justify-center gap-2.5 text-white/45">
                            <ImagePlus className="size-7 opacity-50" />
                            <button
                                type="button"
                                disabled={isFrameBusy || !activeRow.prompt.trim()}
                                onClick={() => onRunSingleFrame(activeRow.id)}
                                className="h-7 cursor-pointer rounded-[7px] border border-white/15 bg-white/10 px-3 text-xs font-medium text-white/90 transition hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-35"
                            >
                                {activeRow.prompt.trim() ? "生成首帧" : "先填写画面描述"}
                            </button>
                        </div>
                    )}

                    {/* 未播放视频时的中央大播放按钮（left-1/2 top-1/2 绝对居中，杜绝 flex 偏左上） */}
                    {showingVideo && !inlinePlaying && !isVideoBusy ? (
                        <button
                            type="button"
                            aria-label="播放视频"
                            onClick={() => setInlinePlaying(true)}
                            className="absolute left-1/2 top-1/2 z-10 grid size-12 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full border border-white/25 backdrop-blur-md transition hover:scale-105"
                            style={{ backgroundColor: "rgba(0,0,0,0.58)", color: "#fafafa" }}
                        >
                            <Play className="ml-0.5 size-5" stroke="none" fill="#fafafa" />
                        </button>
                    ) : null}

                    {/* 生成中遮罩（实时显示本镜真实已耗时秒数） */}
                    {isFrameBusy || isVideoBusy ? (
                        (() => {
                            const busyKey = isVideoBusy ? `${activeRow.id}:video` : `${activeRow.id}:frame`;
                            const startedAt = busyStartedAtRef.current.get(busyKey) ?? nowMs;
                            const elapsedSec = Math.max(1, Math.floor((nowMs - startedAt) / 1000) + 1);
                            return (
                                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-black/55 backdrop-blur-sm">
                                    <LoaderCircle className="size-6 animate-spin text-white" />
                                    <span className="text-xs font-medium tabular-nums text-white/90">
                                        {isVideoBusy ? `视频生成中${elapsedSec}s...` : `首帧生成中${elapsedSec}s...`}
                                    </span>
                            {isFrameBusy ? (
                                <button
                                    type="button"
                                    onClick={() => onCancelFrame(activeRow.id)}
                                    className="mt-1 h-6 cursor-pointer rounded-md bg-[#dc2626] px-2.5 text-[11px] font-medium text-white transition hover:opacity-90"
                                >
                                    取消
                                </button>
                            ) : canCancelVideo ? (
                                <button
                                    type="button"
                                    onClick={() => onCancelVideo(activeRow.id)}
                                    className="mt-1 h-6 cursor-pointer rounded-md bg-[#dc2626] px-2.5 text-[11px] font-medium text-white transition hover:opacity-90"
                                >
                                    取消
                                </button>
                            ) : null}
                                </div>
                            );
                        })()
                    ) : null}

                    {/* 左上：镜号 + 极简状态点徽章 */}
                    <div className="pointer-events-none absolute left-3 top-3 z-10 flex items-center gap-1.5">
                        <span className="rounded-[6px] bg-black/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-white backdrop-blur-md">
                            {activeRow.shotNumber}
                        </span>
                        <span className="inline-flex items-center gap-1.5 rounded-[6px] bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white/90 backdrop-blur-md">
                            <span
                                className="size-1.5 rounded-full"
                                style={{
                                    backgroundColor: showingVideo ? "#34d399" : hasFrame ? "#fbbf24" : "#a1a1aa",
                                }}
                            />
                            <span>{showingVideo ? "视频" : hasFrame ? "首帧" : "待生成"}</span>
                        </span>
                    </div>

                    {/* 右上：仅保留简洁的视频 / 首帧切换（已移除放大按钮） */}
                    {hasVideo && hasFrame ? (
                        <div className={`absolute right-3 top-3 z-10 flex items-center transition-opacity ${inlinePlaying ? "opacity-80 hover:opacity-100" : "opacity-100"}`}>
                            <div className="inline-flex rounded-[7px] border border-white/10 bg-black/60 p-0.5 text-[11px] font-medium backdrop-blur-md">
                                <button
                                    type="button"
                                    onClick={() => setMediaModeByRow((prev) => ({ ...prev, [activeRow.id]: "video" }))}
                                    className="cursor-pointer rounded-[5px] px-2 py-0.5 transition"
                                    style={{
                                        backgroundColor: mode === "video" ? "#fafafa" : "transparent",
                                        color: mode === "video" ? "#0f0f13" : "rgba(255,255,255,0.75)",
                                    }}
                                >
                                    视频
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setInlinePlaying(false);
                                        setMediaModeByRow((prev) => ({ ...prev, [activeRow.id]: "frame" }));
                                    }}
                                    className="cursor-pointer rounded-[5px] px-2 py-0.5 transition"
                                    style={{
                                        backgroundColor: mode === "frame" ? "#fafafa" : "transparent",
                                        color: mode === "frame" ? "#0f0f13" : "rgba(255,255,255,0.75)",
                                    }}
                                >
                                    首帧
                                </button>
                            </div>
                        </div>
                    ) : null}

                    {/* 底部台词字幕实时叠加（仅暂停/首帧态展示，播放时不挡原生进度条） */}
                    {activeRow.dialogue?.trim() && !inlinePlaying ? (
                        <div className="pointer-events-none absolute inset-x-8 bottom-3 z-10 text-center">
                            <p className="text-[13.5px] font-medium text-white" style={{ textShadow: "0 1px 5px rgba(0,0,0,0.95)" }}>
                                {activeRow.dialogue}
                            </p>
                        </div>
                    ) : null}
                </div>

                {/* ── 中间：严格单行、与全局统一控件体系对齐的参数栏 ── */}
                <div className="flex h-8 shrink-0 items-center justify-between gap-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                        <Popover
                            trigger="click"
                            placement="bottomLeft"
                            open={sizeOpen}
                            onOpenChange={setSizeOpen}
                            content={renderMenuList(SHOT_SIZES, activeRow.shotSize, (v) => {
                                onUpdateRow(activeRow.id, { shotSize: v });
                                setSizeOpen(false);
                            })}
                        >
                            <button
                                type="button"
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[8px] border px-2.5 text-xs font-medium transition hover:opacity-90"
                                style={{ borderColor: borderSoft, backgroundColor: p.trackBg, color: p.text }}
                            >
                                <span>{activeRow.shotSize}</span>
                                <ChevronDown className="size-3 opacity-50" />
                            </button>
                        </Popover>

                        <Popover
                            trigger="click"
                            placement="bottomLeft"
                            open={moveOpen}
                            onOpenChange={setMoveOpen}
                            content={renderMenuList(CAMERA_MOVES, activeRow.cameraMove || "固定", (v) => {
                                onUpdateRow(activeRow.id, { cameraMove: v });
                                setMoveOpen(false);
                            })}
                        >
                            <button
                                type="button"
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[8px] border px-2.5 text-xs font-medium transition hover:opacity-90"
                                style={{ borderColor: borderSoft, backgroundColor: p.trackBg, color: p.text }}
                            >
                                <span>{activeRow.cameraMove || "固定"}</span>
                                <ChevronDown className="size-3 opacity-50" />
                            </button>
                        </Popover>

                        <SlidingTabs<string>
                            size="sm"
                            value={String(activeRow.durationSec || 5)}
                            onChange={(v) => onUpdateRow(activeRow.id, { durationSec: Number(v) })}
                            items={DURATIONS.map((d) => ({ key: String(d), label: `${d}s` }))}
                        />
                    </div>

                    {/* 右：单镜动作按钮（统一 h-7 rounded-[8px] 对齐全局紧凑按钮规范） */}
                    <div className="flex shrink-0 items-center gap-1">
                        {canGenImage ? (
                            <button
                                type="button"
                                disabled={isFrameBusy || !activeRow.prompt.trim()}
                                onClick={() => onRunSingleFrame(activeRow.id)}
                                className="h-7 cursor-pointer whitespace-nowrap rounded-[8px] border px-2.5 text-xs font-medium transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-35"
                                style={{ borderColor: borderSoft, backgroundColor: p.trackBg, color: p.text }}
                            >
                                {hasFrame ? "重绘首帧" : "生成首帧"}
                            </button>
                        ) : null}
                        {canGenVideo ? (
                            <button
                                type="button"
                                disabled={isVideoBusy || !hasFrame}
                                onClick={() => onRunSingleVideo(activeRow.id)}
                                className="h-7 cursor-pointer whitespace-nowrap rounded-[8px] border px-2.5 text-xs font-medium transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-35"
                                style={{ borderColor: borderSoft, backgroundColor: p.trackBg, color: p.text }}
                            >
                                {hasVideo ? "重生成视频" : "生成视频"}
                            </button>
                        ) : null}

                        <span className="mx-0.5 h-3.5 w-px" style={{ backgroundColor: borderSoft }} />

                        <Tooltip title="复制镜次">
                            <button
                                type="button"
                                aria-label="复制镜次"
                                onClick={() => onDuplicateRow(activeRow.id)}
                                className="grid size-7 cursor-pointer place-items-center rounded-[7px] transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                                style={{ color: p.muted }}
                            >
                                <Copy className="size-3.5" />
                            </button>
                        </Tooltip>

                        {hasContent ? (
                            <Popconfirm
                                title={`删除 ${activeRow.shotNumber}？`}
                                okText="删除"
                                cancelText="取消"
                                okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                                cancelButtonProps={{ autoInsertSpace: false }}
                                onConfirm={() => onRemoveRow(activeRow.id)}
                            >
                                <Tooltip title="删除镜次">
                                    <button
                                        type="button"
                                        aria-label="删除镜次"
                                        disabled={rows.length <= 1}
                                        className="grid size-7 cursor-pointer place-items-center rounded-[7px] transition hover:text-red-500 disabled:opacity-25"
                                        style={{ color: p.muted }}
                                    >
                                        <Trash2 className="size-3.5" />
                                    </button>
                                </Tooltip>
                            </Popconfirm>
                        ) : (
                            <Tooltip title="删除镜次">
                                <button
                                    type="button"
                                    aria-label="删除镜次"
                                    disabled={rows.length <= 1}
                                    onClick={() => onRemoveRow(activeRow.id)}
                                    className="grid size-7 cursor-pointer place-items-center rounded-[7px] transition hover:text-red-500 disabled:opacity-25"
                                    style={{ color: p.muted }}
                                >
                                    <Trash2 className="size-3.5" />
                                </button>
                            </Tooltip>
                        )}
                    </div>
                </div>

                {/* ── 下：一体化编剧卡片（画面描述 + 发丝分隔 + 台词 + 关联角色） ── */}
                <section
                    className="shrink-0 overflow-hidden rounded-[12px] border"
                    style={{ borderColor: borderSoft, backgroundColor: surfaceBg }}
                >
                    <div className="px-4 pb-2.5 pt-3">
                        <div className="mb-1 flex items-center justify-between">
                            <span className="text-[11px] font-medium tracking-wide" style={{ color: p.muted }}>
                                画面描述
                            </span>
                            <span className="font-mono text-[10.5px] tabular-nums" style={{ color: p.faint }}>
                                {activeRow.prompt.length} 字
                            </span>
                        </div>
                        <textarea
                            rows={3}
                            value={activeRow.prompt}
                            onChange={(e) => onUpdateRow(activeRow.id, { prompt: e.target.value })}
                            placeholder="描述景别、光线、主体动作与氛围…"
                            className="min-h-[68px] max-h-[160px] w-full resize-none bg-transparent text-[13.5px] leading-[1.75] outline-none placeholder:opacity-40"
                            style={{ color: p.text, fieldSizing: "content" } as React.CSSProperties}
                        />
                    </div>

                    <div className="mx-4 h-px" style={{ backgroundColor: borderSoft }} />

                    <div className="flex flex-col gap-2.5 px-4 py-2.5">
                        <div className="flex items-start gap-2.5">
                            <MessageSquareQuote className="mt-1 size-3.5 shrink-0 opacity-55" style={{ color: p.muted }} />
                            <input
                                type="text"
                                value={activeRow.dialogue || ""}
                                onChange={(e) => onUpdateRow(activeRow.id, { dialogue: e.target.value })}
                                placeholder="台词或旁白（生视频自动带入口型与参考音）"
                                className="min-w-0 flex-1 bg-transparent text-[13px] leading-relaxed outline-none placeholder:opacity-40"
                                style={{ color: p.text }}
                            />
                            {dialogueTooLong ? (
                                <Tooltip title={`台词约需 ${dialogueSec}s，点击自动调至 ${dialogueSec <= 10 ? 10 : 15}s`}>
                                    <button
                                        type="button"
                                        onClick={() => onUpdateRow(activeRow.id, { durationSec: dialogueSec <= 10 ? 10 : 15 })}
                                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-amber-500 transition hover:bg-amber-500/10"
                                    >
                                        <AlertTriangle className="size-3" />
                                        <span>≈{dialogueSec}s</span>
                                    </button>
                                </Tooltip>
                            ) : null}
                        </div>

                        {/* 关联角色/场景芯片（首字母圆徽章 + 轻添加弹窗） */}
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {boundCharIds.map((cid) => {
                                const ch = characterNodes.find((n) => n.id === cid);
                                if (!ch) return null;
                                const name = ch.title || ch.metadata?.characterProfile?.name || "未命名";
                                return (
                                    <span
                                        key={cid}
                                        className="inline-flex h-6 items-center gap-1.5 rounded-[7px] border pl-1 pr-2 text-[11.5px]"
                                        style={{ borderColor: borderSoft, backgroundColor: chipBg, color: p.text }}
                                    >
                                        <span
                                            className="grid size-4 place-items-center rounded-[4px] text-[9.5px] font-semibold"
                                            style={{ backgroundColor: surfaceBg, color: p.muted }}
                                        >
                                            {name.slice(0, 1)}
                                        </span>
                                        <span className="max-w-[120px] truncate">{name}</span>
                                        <button
                                            type="button"
                                            aria-label={`移除 ${name}`}
                                            onClick={() => toggleChar(cid)}
                                            className="cursor-pointer opacity-45 transition hover:opacity-100"
                                        >
                                            <X className="size-3" />
                                        </button>
                                    </span>
                                );
                            })}

                            <Popover
                                trigger="click"
                                placement="topLeft"
                                open={charPickerOpen}
                                onOpenChange={setCharPickerOpen}
                                content={
                                    <div className="w-[216px] space-y-1">
                                        {characterNodes.length === 0 ? (
                                            <div className="px-2 py-2 text-center text-xs" style={{ color: p.muted }}>
                                                暂无可关联角色或场景
                                            </div>
                                        ) : (
                                            characterNodes.map((ch) => {
                                                const profile = ch.metadata?.characterProfile;
                                                const name = ch.title || profile?.name || "未命名";
                                                const roleLabel = profile?.roleType === "scene" ? "场景" : profile?.roleType === "prop" ? "道具" : "角色";
                                                const avatarUrl = profile?.images?.find((i) => i.slot === "hero")?.url || profile?.images?.[0]?.url || ch.metadata?.content;
                                                const selected = boundCharIds.includes(ch.id);
                                                return (
                                                    <button
                                                        key={ch.id}
                                                        type="button"
                                                        onClick={() => toggleChar(ch.id)}
                                                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-left text-xs transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                                                        style={{ color: p.text }}
                                                    >
                                                        <span className="flex min-w-0 items-center gap-2">
                                                            <span
                                                                className="grid size-5 shrink-0 place-items-center overflow-hidden rounded-full text-[9.5px] font-semibold"
                                                                style={{ backgroundColor: surfaceBg, color: p.muted }}
                                                            >
                                                                {avatarUrl ? (
                                                                    <img src={thumbnailUrl(avatarUrl)} alt={name} className="size-full object-cover" />
                                                                ) : (
                                                                    name.slice(0, 1)
                                                                )}
                                                            </span>
                                                            <span className="truncate">{name}</span>
                                                            <span className="shrink-0 text-[10px] opacity-45">{roleLabel}</span>
                                                        </span>
                                                        {selected ? <Check className="size-3.5 shrink-0" /> : null}
                                                    </button>
                                                );
                                            })
                                        )}
                                    </div>
                                }
                            >
                                <button
                                    type="button"
                                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[7px] border border-dashed px-2.5 text-[11px] transition hover:opacity-90"
                                    style={{ borderColor: borderSoft, color: p.muted }}
                                >
                                    <Plus className="size-3" />
                                    <span>关联角色</span>
                                </button>
                            </Popover>

                            {showVoiceConflictToggle ? (
                                <Tooltip
                                    title={
                                        effectiveModeInfo.sendRefAudio
                                            ? "已自动切为参考模式以保留音色（点击改回锁首帧并跳过参考音）"
                                            : "已锁定首帧并跳过参考音（点击切回音色参考）"
                                    }
                                >
                                    <button
                                        type="button"
                                        onClick={() =>
                                            onUpdateRow(activeRow.id, {
                                                videoRefMode: effectiveModeInfo.sendRefAudio ? "fl" : "ref",
                                            })
                                        }
                                        className="ml-auto inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border px-2 text-[11px] font-medium transition hover:opacity-90"
                                        style={{
                                            borderColor: effectiveModeInfo.sendRefAudio
                                                ? isDark
                                                    ? "rgba(96,165,250,0.34)"
                                                    : "rgba(37,99,235,0.28)"
                                                : borderSoft,
                                            backgroundColor: effectiveModeInfo.sendRefAudio
                                                ? isDark
                                                    ? "rgba(59,130,246,0.14)"
                                                    : "rgba(59,130,246,0.08)"
                                                : chipBg,
                                            color: effectiveModeInfo.sendRefAudio
                                                ? isDark
                                                    ? "#93c5fd"
                                                    : "#1d4ed8"
                                                : p.muted,
                                        }}
                                    >
                                        {effectiveModeInfo.sendRefAudio ? (
                                            <Volume2 className="size-3" />
                                        ) : (
                                            <Lock className="size-3" />
                                        )}
                                        <span>{effectiveModeInfo.sendRefAudio ? "音色参考" : "锁首帧"}</span>
                                    </button>
                                </Tooltip>
                            ) : null}
                        </div>
                    </div>
                </section>
                </div>
            </main>
        </div>
    );
}
