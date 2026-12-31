import { useEffect, useMemo, useRef, useState } from "react";
import { Popover, Tooltip } from "antd";
import {
    Film,
    Gauge,
    Maximize2,
    Music2,
    Plus,
    Redo2,
    Scissors,
    Subtitles,
    Trash2,
    Undo2,
    Upload,
    Volume2,
    VolumeX,
    X,
} from "lucide-react";

import type { ShortFilmAudioItem } from "@/components/canvas/canvas-short-film-dialog";
import { SettingsOptionTile, useSettingsPalette } from "@/components/settings-panel-primitives";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import type { ShortFilmTransition } from "@/services/api/media-tasks";
import type { CanvasNodeData } from "@/types/canvas";

export type TimelineClip = {
    rowId: string;
    shotNumber: string;
    kind: "video" | "image";
    mediaNodeId?: string;
    videoUrl?: string;
    frameUrl?: string;
    storageKey?: string;
    /** 源素材总时长（视频实测时长，图片为可拉伸上限 15s） */
    sourceDurationSec: number;
    /** 入点（秒，相对于源素材） */
    trimStart: number;
    /** 出点（秒，相对于源素材） */
    trimEnd: number;
    /** 播放倍速（仅视频生效：0.5..2.0，默认 1） */
    speed?: number;
    subtitle: string;
    transitionAfter: ShortFilmTransition;
    cropX: number;
    cropY: number;
    mute: boolean;
    enabled: boolean;
};

export const MIN_CLIP_DUR = 0.3;
export const MAX_IMAGE_DUR = 15;
export const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function clipSpeed(c: Pick<TimelineClip, "kind" | "speed">): number {
    if (c.kind !== "video") return 1;
    const s = Number(c.speed);
    if (!Number.isFinite(s) || s <= 0) return 1;
    return Math.min(2, Math.max(0.5, s));
}

export function clipDuration(c: Pick<TimelineClip, "kind" | "trimStart" | "trimEnd" | "speed">): number {
    return Math.max(MIN_CLIP_DUR, (c.trimEnd - c.trimStart) / clipSpeed(c));
}

const TRANSITION_OPTIONS: Array<{ value: ShortFilmTransition; label: string }> = [
    { value: "none", label: "硬切" },
    { value: "fade", label: "淡入" },
    { value: "slide", label: "滑入" },
    { value: "wipe", label: "擦除" },
];

/** 剪映 / DaVinci 同款标准矢量转场小图标（杜绝粗糙 Unicode 字符） */
function TransitionGlyph({ type, className = "size-2.5" }: { type: ShortFilmTransition; className?: string }) {
    if (type === "fade") {
        // 经典交叉淡入淡出领结（bowtie）图标
        return (
            <svg viewBox="0 0 16 16" className={className} fill="currentColor" aria-hidden="true">
                <path d="M2 3.5L8 8L2 12.5V3.5Z" />
                <path d="M14 3.5L8 8L14 12.5V3.5Z" opacity="0.6" />
                <rect x="7.4" y="2.5" width="1.2" height="11" rx="0.6" opacity="0.35" />
            </svg>
        );
    }
    if (type === "slide") {
        // 平滑推拉双箭头图标
        return (
            <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 4L9.5 8L5 12" />
                <path d="M9 4L13.5 8L9 12" opacity="0.55" />
            </svg>
        );
    }
    if (type === "wipe") {
        // 分屏擦除图标
        return (
            <svg viewBox="0 0 16 16" className={className} fill="currentColor" aria-hidden="true">
                <rect x="2" y="3" width="5.2" height="10" rx="1" />
                <rect x="8.8" y="3" width="5.2" height="10" rx="1" opacity="0.35" />
            </svg>
        );
    }
    // 硬切悬停添加态：极简垂直切线 + 加号感
    return (
        <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="M8 3.5V12.5" opacity="0.45" />
            <path d="M4.5 8H11.5" />
        </svg>
    );
}

const waveformCache = new Map<string, number[]>();

/**
 * Web Audio API 解码音频峰值并缓存；支持 sliceStart/sliceEnd（0..1）绘制裁剪/分割后的片段波形。
 */
export function AudioWaveform({
    url,
    active,
    isDark,
    sliceStart = 0,
    sliceEnd = 1,
    tone = "emerald",
}: {
    url?: string;
    active: boolean;
    isDark: boolean;
    sliceStart?: number;
    sliceEnd?: number;
    tone?: "emerald" | "neutral";
}) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [peaks, setPeaks] = useState<number[] | null>(() => (url ? waveformCache.get(url) || null : null));

    useEffect(() => {
        if (!url || !active) return;
        const cached = waveformCache.get(url);
        if (cached) {
            setPeaks(cached);
            return;
        }
        let cancelled = false;
        void (async () => {
            try {
                const resp = await fetch(url, { credentials: "include" });
                if (!resp.ok) return;
                const buf = await resp.arrayBuffer();
                const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
                if (!AudioCtx) return;
                const ctx = new AudioCtx();
                try {
                    const decoded = await ctx.decodeAudioData(buf);
                    const ch = decoded.getChannelData(0);
                    const buckets = 160;
                    const step = Math.max(1, Math.floor(ch.length / buckets));
                    const out: number[] = [];
                    let maxPeak = 0.01;
                    for (let i = 0; i < buckets; i += 1) {
                        let peak = 0;
                        const s = i * step;
                        const e = Math.min(ch.length, s + step);
                        for (let j = s; j < e; j += 1) {
                            const v = Math.abs(ch[j]);
                            if (v > peak) peak = v;
                        }
                        if (peak > maxPeak) maxPeak = peak;
                        out.push(peak);
                    }
                    const norm = out.map((v) => Math.max(0.08, v / maxPeak));
                    waveformCache.set(url, norm);
                    if (!cancelled) setPeaks(norm);
                } finally {
                    void ctx.close().catch(() => {});
                }
            } catch {
                if (!cancelled) setPeaks([]);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [url, active]);

    useEffect(() => {
        const cvs = canvasRef.current;
        if (!cvs) return;
        const draw = () => {
            const rect = cvs.getBoundingClientRect();
            const w = Math.max(1, Math.floor(rect.width));
            const h = Math.max(1, Math.floor(rect.height));
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            if (cvs.width !== w * dpr || cvs.height !== h * dpr) {
                cvs.width = w * dpr;
                cvs.height = h * dpr;
            }
            const ctx = cvs.getContext("2d");
            if (!ctx) return;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);
            const mid = h / 2;

            if (!active || !peaks || peaks.length === 0) {
                ctx.fillStyle = isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.08)";
                ctx.fillRect(6, mid - 0.5, Math.max(0, w - 12), 1);
                return;
            }

            const s0 = Math.max(0, Math.min(0.98, sliceStart));
            const s1 = Math.max(s0 + 0.01, Math.min(1, sliceEnd));
            const i0 = Math.floor(s0 * peaks.length);
            const i1 = Math.max(i0 + 1, Math.ceil(s1 * peaks.length));
            const slice = peaks.slice(i0, i1);

            const barW = 2;
            const gap = 1.5;
            const count = Math.max(4, Math.floor((w - 8) / (barW + gap)));
            ctx.fillStyle =
                tone === "emerald"
                    ? isDark
                        ? "rgba(52,211,153,0.72)"
                        : "rgba(5,150,105,0.68)"
                    : isDark
                      ? "rgba(212,212,216,0.52)"
                      : "rgba(63,63,70,0.48)";
            for (let i = 0; i < count; i += 1) {
                const pIdx = Math.min(slice.length - 1, Math.floor((i / count) * slice.length));
                const amp = slice[pIdx];
                const barH = Math.max(2, amp * (h - 8));
                const x = 4 + i * (barW + gap);
                ctx.fillRect(x, mid - barH / 2, barW, barH);
            }
        };
        draw();
        const ro = new ResizeObserver(draw);
        ro.observe(cvs);
        return () => ro.disconnect();
    }, [peaks, active, isDark, sliceStart, sliceEnd, tone]);

    return <canvas ref={canvasRef} className="pointer-events-none block size-full" />;
}

function formatRulerTime(sec: number): string {
    const s = Math.max(0, Math.round(sec * 10) / 10);
    return Number.isInteger(s) ? `${s}s` : `${s.toFixed(1)}s`;
}

function formatShortTime(sec: number): string {
    const safe = Math.max(0, sec);
    const m = Math.floor(safe / 60);
    const s = Math.floor(safe % 60);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function StudioTimeline({
    clips,
    selectedRowId,
    displayPlayTime,
    displayTotal,
    displayStarts,
    keepAudio,
    canSplit,
    canDelete,
    canUndo,
    canRedo,
    zoom,
    onZoomChange,
    onScrub,
    onSelectClip,
    onSplit,
    onDelete,
    onUndo,
    onRedo,
    onSpeedChange,
    onToggleMuteClip,
    onReorderClip,
    onTransitionChange,
    onTrimPreview,
    onTrimCommit,
    extraCanvasVideos,
    onAddCanvasVideo,
    audioNodes,
    musicNodeId,
    musicTitle,
    musicUrl,
    musicUploading,
    onSelectMusic,
    onUploadMusic,
    onClearMusic,
}: {
    clips: TimelineClip[];
    selectedRowId: string;
    displayPlayTime: number;
    displayTotal: number;
    displayStarts: number[];
    keepAudio: boolean;
    canSplit: boolean;
    canDelete: boolean;
    canUndo: boolean;
    canRedo: boolean;
    zoom: number;
    onZoomChange: (next: number) => void;
    onScrub: (ratio01: number) => void;
    onSelectClip: (rowId: string, focusTab?: "clip" | "music") => void;
    onSplit: () => void;
    onDelete: () => void;
    onUndo: () => void;
    onRedo: () => void;
    onSpeedChange: (rowId: string, speed: number) => void;
    onToggleMuteClip: (rowId: string) => void;
    onReorderClip: (rowId: string, insertIndex: number) => void;
    onTransitionChange: (rowId: string, t: ShortFilmTransition) => void;
    onTrimPreview: (rowId: string, nextTrimStart: number, nextTrimEnd: number) => void;
    onTrimCommit: (rowId: string, nextTrimStart: number, nextTrimEnd: number) => void;
    extraCanvasVideos: CanvasNodeData[];
    onAddCanvasVideo: (node: CanvasNodeData) => void;
    audioNodes: ShortFilmAudioItem[];
    musicNodeId: string;
    musicTitle?: string;
    musicUrl?: string;
    musicUploading?: boolean;
    onSelectMusic: (item: ShortFilmAudioItem) => void;
    onUploadMusic: (file: File) => void;
    onClearMusic: () => void;
}) {
    const p = useSettingsPalette();
    const isDark = p.isDark;
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const trackCanvasRef = useRef<HTMLDivElement | null>(null);
    const musicFileRef = useRef<HTMLInputElement | null>(null);

    const [addMenuOpen, setAddMenuOpen] = useState(false);
    const [musicMenuOpen, setMusicMenuOpen] = useState(false);
    const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
    const [trimState, setTrimState] = useState<{ rowId: string; label: string } | null>(null);
    const [dragState, setDragState] = useState<{ rowId: string; insertIndex: number } | null>(null);
    const didDragRef = useRef(false);

    const selectedClip = clips.find((c) => c.rowId === selectedRowId);
    const activeSpeed = selectedClip ? clipSpeed(selectedClip) : 1;
    const panelBg = isDark ? "rgba(255,255,255,0.032)" : "#f6f7f9";
    const softCellBg = isDark ? "rgba(255,255,255,0.038)" : "rgba(0,0,0,0.032)";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.075)" : "rgba(0,0,0,0.055)";
    const borderSoft = isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.07)";

    const tickStep = useMemo(() => {
        const effSecPerScreen = displayTotal / (zoom / 100);
        if (effSecPerScreen <= 6) return 1;
        if (effSecPerScreen <= 15) return 2;
        if (effSecPerScreen <= 35) return 5;
        return 10;
    }, [displayTotal, zoom]);

    const ticks = useMemo(() => {
        const out: number[] = [];
        for (let t = 0; t <= displayTotal + 0.001; t += tickStep) {
            out.push(Math.min(displayTotal, t));
        }
        // 避免末尾补刻度和倒数第二个刻度距离过近造成数字叠字（如 20s 与 22.5s）
        const last = out[out.length - 1] ?? 0;
        if (last < displayTotal - tickStep * 0.65) out.push(displayTotal);
        return out;
    }, [displayTotal, tickStep]);

    const startScrub = (e: React.PointerEvent<HTMLDivElement>) => {
        const el = trackCanvasRef.current;
        if (!el) return;
        const calc = (clientX: number) => {
            const rect = el.getBoundingClientRect();
            return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        };
        onScrub(calc(e.clientX));
        const move = (ev: PointerEvent) => onScrub(calc(ev.clientX));
        const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };

    const startTrimDrag = (e: React.PointerEvent<HTMLDivElement>, clip: TimelineClip, side: "left" | "right") => {
        e.preventDefault();
        e.stopPropagation();
        const canvas = trackCanvasRef.current;
        if (!canvas) return;
        const canvasW = Math.max(1, canvas.getBoundingClientRect().width);
        const startX = e.clientX;
        const originStart = clip.trimStart;
        const originEnd = clip.trimEnd;
        const spd = clipSpeed(clip);
        const secPerPx = (displayTotal / canvasW) * spd;
        let lastStart = originStart;
        let lastEnd = originEnd;

        onSelectClip(clip.rowId, "clip");
        setTrimState({ rowId: clip.rowId, label: `${((originEnd - originStart) / spd).toFixed(1)}s` });

        const move = (ev: PointerEvent) => {
            const deltaSec = (ev.clientX - startX) * secPerPx;
            if (side === "left") {
                if (clip.kind === "image") return;
                const next = Math.max(0, Math.min(originEnd - MIN_CLIP_DUR * spd, originStart + deltaSec));
                lastStart = next;
                lastEnd = originEnd;
            } else {
                const maxEnd = clip.kind === "image" ? MAX_IMAGE_DUR : clip.sourceDurationSec;
                const next = Math.max(originStart + MIN_CLIP_DUR * spd, Math.min(maxEnd, originEnd + deltaSec));
                lastStart = originStart;
                lastEnd = next;
            }
            setTrimState({ rowId: clip.rowId, label: `${((lastEnd - lastStart) / spd).toFixed(1)}s` });
            onTrimPreview(clip.rowId, lastStart, lastEnd);
        };

        const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            setTrimState(null);
            if (Math.abs(lastStart - originStart) > 0.01 || Math.abs(lastEnd - originEnd) > 0.01) {
                onTrimCommit(clip.rowId, lastStart, lastEnd);
            }
        };

        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };

    // 指针拖拽片段调序（阈值 6px，单击仍正常选中；拖过缝隙吸附插入竖线）
    const startClipReorder = (e: React.PointerEvent<HTMLDivElement>, clip: TimelineClip, sourceIdx: number) => {
        if (e.button !== 0 || clips.length <= 1) return;
        const canvas = trackCanvasRef.current;
        if (!canvas) return;
        const startX = e.clientX;
        let active = false;
        didDragRef.current = false;
        let latestInsert = sourceIdx;

        const computeInsertIdx = (clientX: number) => {
            const rect = canvas.getBoundingClientRect();
            const relSec = Math.max(0, Math.min(displayTotal, ((clientX - rect.left) / Math.max(1, rect.width)) * displayTotal));
            let best = 0;
            for (let i = 0; i < clips.length; i += 1) {
                const mid = (displayStarts[i] || 0) + clipDuration(clips[i]) / 2;
                if (relSec > mid) best = i + 1;
            }
            return best;
        };

        const move = (ev: PointerEvent) => {
            if (!active && Math.abs(ev.clientX - startX) < 6) return;
            active = true;
            didDragRef.current = true;
            latestInsert = computeInsertIdx(ev.clientX);
            setDragState({ rowId: clip.rowId, insertIndex: latestInsert });
        };

        const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            setDragState(null);
            if (active && latestInsert !== sourceIdx && latestInsert !== sourceIdx + 1) {
                onReorderClip(clip.rowId, latestInsert);
            }
        };

        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };

    // 保留 Ctrl/⌘ + 滚轮缩放，界面上不堆缩放滑块
    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 25 : -25;
        onZoomChange(Math.max(100, Math.min(400, zoom + delta)));
    };

    const toolBtnCls =
        "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-[11.5px] font-medium transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-30 dark:hover:bg-white/[0.07]";
    const iconBtnCls =
        "grid size-7 cursor-pointer place-items-center rounded-[7px] transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-25 dark:hover:bg-white/[0.07]";

    const playheadPct = Math.max(0, Math.min(100, (displayPlayTime / Math.max(0.1, displayTotal)) * 100));

    return (
        <div
            className="shrink-0 overflow-hidden rounded-[12px] border"
            style={{ backgroundColor: panelBg, borderColor: borderSoft }}
        >
            <input
                ref={musicFileRef}
                type="file"
                accept="audio/*"
                className="hidden"
                onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) onUploadMusic(file);
                }}
            />

            {/* ── 精简工具栏（发丝线分隔，左侧常用编辑动作 + 变速，右侧仅留「适应」） ── */}
            <div
                className="flex h-10 items-center justify-between gap-2 border-b px-3"
                style={{ borderColor: borderSoft }}
            >
                <div className="flex items-center gap-0.5">
                    <Tooltip title="分割 (S)">
                        <button type="button" disabled={!canSplit} onClick={onSplit} className={toolBtnCls} style={{ color: p.text }}>
                            <Scissors className="size-3.5 opacity-80" />
                            <span>分割</span>
                        </button>
                    </Tooltip>

                    <Tooltip title="删除 (Del)">
                        <button type="button" disabled={!canDelete} onClick={onDelete} className={toolBtnCls} style={{ color: p.text }}>
                            <Trash2 className="size-3.5 opacity-80" />
                            <span>删除</span>
                        </button>
                    </Tooltip>

                    <span className="mx-1.5 h-3.5 w-px" style={{ backgroundColor: borderSoft }} />

                    <Tooltip title="撤销 (Ctrl+Z)">
                        <button type="button" aria-label="撤销" disabled={!canUndo} onClick={onUndo} className={iconBtnCls} style={{ color: p.text }}>
                            <Undo2 className="size-3.5 opacity-80" />
                        </button>
                    </Tooltip>

                    <Tooltip title="重做 (Ctrl+Shift+Z)">
                        <button type="button" aria-label="重做" disabled={!canRedo} onClick={onRedo} className={iconBtnCls} style={{ color: p.text }}>
                            <Redo2 className="size-3.5 opacity-80" />
                        </button>
                    </Tooltip>

                    <span className="mx-1.5 h-3.5 w-px" style={{ backgroundColor: borderSoft }} />

                    {/* 变速（仅视频片段可用） */}
                    <Popover
                        trigger="click"
                        placement="topLeft"
                        open={speedMenuOpen}
                        onOpenChange={(v) => {
                            if (selectedClip?.kind === "video") setSpeedMenuOpen(v);
                        }}
                        content={
                            <div className="grid w-[168px] grid-cols-3 gap-1" data-canvas-no-zoom>
                                {SPEED_OPTIONS.map((sp) => (
                                    <SettingsOptionTile
                                        key={sp}
                                        selected={Math.abs(activeSpeed - sp) < 0.01}
                                        onClick={() => {
                                            if (selectedClip) onSpeedChange(selectedClip.rowId, sp);
                                            setSpeedMenuOpen(false);
                                        }}
                                        className="!h-7 !px-0 font-mono !text-[11px]"
                                    >
                                        {sp}×
                                    </SettingsOptionTile>
                                ))}
                            </div>
                        }
                    >
                        <Tooltip title={speedMenuOpen ? undefined : selectedClip?.kind === "video" ? "变速" : "仅视频片段支持变速"}>
                            <button
                                type="button"
                                disabled={!selectedClip || selectedClip.kind !== "video"}
                                className={toolBtnCls}
                                style={{
                                    color: Math.abs(activeSpeed - 1) > 0.01 ? p.text : p.muted,
                                    backgroundColor: Math.abs(activeSpeed - 1) > 0.01 ? subtleBtnBg : "transparent",
                                }}
                            >
                                <Gauge className="size-3.5 opacity-85" />
                                <span className={Math.abs(activeSpeed - 1) > 0.01 ? "font-mono text-[11px]" : ""}>
                                    {Math.abs(activeSpeed - 1) > 0.01 ? `${activeSpeed}×` : "变速"}
                                </span>
                            </button>
                        </Tooltip>
                    </Popover>

                    {selectedClip?.kind === "video" ? (
                        <Tooltip title={selectedClip.mute ? "恢复原声" : "静音此段"}>
                            <button
                                type="button"
                                aria-label={selectedClip.mute ? "恢复原声" : "静音此段"}
                                onClick={() => onToggleMuteClip(selectedClip.rowId)}
                                className={iconBtnCls}
                                style={{ color: selectedClip.mute ? p.faint : p.text }}
                            >
                                {selectedClip.mute ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5 opacity-80" />}
                            </button>
                        </Tooltip>
                    ) : null}

                    {extraCanvasVideos.length > 0 ? (
                        <Popover
                            trigger="click"
                            placement="topLeft"
                            open={addMenuOpen}
                            onOpenChange={setAddMenuOpen}
                            content={
                                <div className="w-[210px] space-y-1" data-canvas-no-zoom>
                                    {extraCanvasVideos.map((v) => (
                                        <button
                                            key={v.id}
                                            type="button"
                                            onClick={() => {
                                                onAddCanvasVideo(v);
                                                setAddMenuOpen(false);
                                            }}
                                            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-black/5 dark:hover:bg-white/10"
                                            style={{ color: p.text }}
                                        >
                                            <Film className="size-3.5 shrink-0 opacity-60" />
                                            <span className="truncate">{v.title || "视频节点"}</span>
                                        </button>
                                    ))}
                                </div>
                            }
                        >
                            <button type="button" className={`${toolBtnCls} ml-1`} style={{ backgroundColor: subtleBtnBg, color: p.muted }}>
                                <Plus className="size-3" />
                                <span>追加</span>
                            </button>
                        </Popover>
                    ) : null}
                </div>

                {/* 右侧：仅保留一个极简「适应」按钮 */}
                <Tooltip title="适应画布">
                    <button
                        type="button"
                        onClick={() => onZoomChange(100)}
                        className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 text-[11.5px] font-medium transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                        style={{
                            color: zoom !== 100 ? p.text : p.muted,
                            backgroundColor: zoom !== 100 ? subtleBtnBg : "transparent",
                        }}
                    >
                        <Maximize2 className="size-3 opacity-80" />
                        <span>适应</span>
                    </button>
                </Tooltip>
            </div>

            {/* ── 四轨主区域 ── */}
            <div className="flex gap-2.5 px-3 py-2.5">
                <div className="flex w-11 shrink-0 flex-col gap-1.5">
                    <span className="flex h-4 items-center font-mono text-[9.5px] tabular-nums" style={{ color: p.faint }}>
                        {formatShortTime(displayPlayTime)}
                    </span>
                    <span className="flex h-[62px] items-center gap-1 text-[10.5px] font-medium" style={{ color: p.muted }}>
                        <Film className="size-3 opacity-65" />
                        画面
                    </span>
                    <span className="flex h-6 items-center gap-1 text-[10.5px] font-medium" style={{ color: p.muted }}>
                        <Subtitles className="size-3 opacity-65" />
                        字幕
                    </span>
                    <span className="flex h-[32px] items-center gap-1 text-[10.5px] font-medium" style={{ color: p.muted }}>
                        <Volume2 className="size-3 opacity-65" />
                        原声
                    </span>
                    <span className="flex h-[28px] items-center gap-1 text-[10.5px] font-medium" style={{ color: p.muted }}>
                        <Music2 className="size-3 opacity-65" />
                        配乐
                    </span>
                </div>

                <div ref={viewportRef} onWheel={handleWheel} className="thin-scrollbar relative min-w-0 flex-1 overflow-x-auto">
                    <div ref={trackCanvasRef} className="relative flex flex-col gap-1.5" style={{ width: `${zoom}%`, minWidth: "100%" }}>
                        {/* 刻度尺 */}
                        <div
                            onPointerDown={startScrub}
                            className="relative h-4 w-full cursor-pointer select-none border-b"
                            style={{ borderColor: borderSoft }}
                        >
                            {ticks.map((sec, i) => {
                                const pct = (sec / Math.max(0.1, displayTotal)) * 100;
                                const isFirst = i === 0;
                                const isLast = i === ticks.length - 1;
                                return (
                                    <span key={`${sec}-${i}`} className="pointer-events-none absolute top-0 bottom-0" style={{ left: `${pct}%` }}>
                                        <span className="block h-1.5 w-px" style={{ backgroundColor: borderSoft }} />
                                        <span
                                            className={`block whitespace-nowrap font-mono text-[9px] leading-none ${
                                                isFirst ? "" : isLast ? "-translate-x-full" : "-translate-x-1/2"
                                            }`}
                                            style={{ color: p.faint }}
                                        >
                                            {formatRulerTime(sec)}
                                        </span>
                                    </span>
                                );
                            })}
                        </div>

                        {/* 轨 1：画面轨（无缝隙紧贴排列 + 剪映同款矢量 SVG 转场标） */}
                        <div className="relative h-[62px] w-full overflow-hidden rounded-[7px]">
                            {clips.map((clip, idx) => {
                                const dur = clipDuration(clip);
                                const start = displayStarts[idx] || 0;
                                const leftPct = (start / Math.max(0.1, displayTotal)) * 100;
                                const widthPct = (dur / Math.max(0.1, displayTotal)) * 100;
                                const isSelected = selectedRowId === clip.rowId;
                                const isTrimming = trimState?.rowId === clip.rowId;
                                const isFirst = idx === 0;
                                const isLast = idx === clips.length - 1;
                                const spd = clipSpeed(clip);
                                const transObj = TRANSITION_OPTIONS.find((t) => t.value === clip.transitionAfter) || TRANSITION_OPTIONS[1];
                                const trimmed = clip.kind === "video" && (clip.trimStart > 0.05 || clip.trimEnd < clip.sourceDurationSec - 0.05);

                                return (
                                    <div key={clip.rowId}>
                                        <div
                                            onPointerDown={(e) => startClipReorder(e, clip, idx)}
                                            onClick={() => {
                                                if (didDragRef.current) {
                                                    didDragRef.current = false;
                                                    return;
                                                }
                                                onSelectClip(clip.rowId, "clip");
                                            }}
                                            className={`group absolute inset-y-0 overflow-hidden transition-opacity ${
                                                dragState?.rowId === clip.rowId ? "cursor-grabbing opacity-45" : clips.length > 1 ? "cursor-grab" : "cursor-pointer"
                                            }`}
                                            style={{
                                                left: `${leftPct}%`,
                                                width: `${widthPct}%`,
                                                borderRadius: isFirst && isLast ? 7 : isFirst ? "7px 0 0 7px" : isLast ? "0 7px 7px 0" : 0,
                                                borderRight: isLast ? "none" : `1px solid ${isDark ? "rgba(0,0,0,0.65)" : "rgba(255,255,255,0.85)"}`,
                                                zIndex: isSelected ? 5 : 1,
                                                backgroundColor: "#121216",
                                            }}
                                        >
                                            {clip.frameUrl ? (
                                                <img
                                                    src={thumbnailUrl(clip.frameUrl, clip.storageKey)}
                                                    alt={clip.shotNumber}
                                                    draggable={false}
                                                    className="pointer-events-none size-full object-cover"
                                                    style={{ objectPosition: `${clip.cropX * 100}% ${clip.cropY * 100}%` }}
                                                />
                                            ) : clip.videoUrl ? (
                                                <video
                                                    src={clip.videoUrl}
                                                    muted
                                                    playsInline
                                                    className="pointer-events-none size-full object-cover"
                                                    style={{ objectPosition: `${clip.cropX * 100}% ${clip.cropY * 100}%` }}
                                                />
                                            ) : null}

                                            {/* 选中态置顶高亮环（绝不被 img/video 盖住，且不占空间不显白墙）；未选段轻压暗凸显焦点 */}
                                            {isSelected ? (
                                                <div
                                                    className="pointer-events-none absolute inset-0 z-[15]"
                                                    style={{
                                                        borderRadius: isFirst && isLast ? 7 : isFirst ? "7px 0 0 7px" : isLast ? "0 7px 7px 0" : 0,
                                                        boxShadow: isDark
                                                            ? "inset 0 0 0 2px rgba(250,250,250,0.95), inset 0 0 0 3px rgba(0,0,0,0.45)"
                                                            : "inset 0 0 0 2px #18181b, inset 0 0 0 3px rgba(255,255,255,0.55)",
                                                    }}
                                                />
                                            ) : (
                                                <div className="pointer-events-none absolute inset-0 z-[2] bg-black/[0.16] transition-opacity group-hover:bg-black/[0.04]" />
                                            )}

                                            {/* 柔和暗角渐变，保证角标清晰而不喧宾夺主 */}
                                            <div className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-black/55 to-transparent" />

                                            <div className="pointer-events-none absolute left-2 top-1 flex items-center gap-1">
                                                <span className="font-mono text-[9.5px] font-semibold text-white/95 drop-shadow-sm">
                                                    {clip.shotNumber}
                                                </span>
                                                {Math.abs(spd - 1) > 0.01 ? (
                                                    <span className="rounded bg-white/20 px-1 font-mono text-[8.5px] font-medium text-white backdrop-blur-sm">
                                                        {spd}×
                                                    </span>
                                                ) : null}
                                            </div>

                                            <span
                                                className="pointer-events-none absolute right-2 top-1 rounded px-1 py-px text-[8.5px] font-medium text-white/95 backdrop-blur-sm"
                                                style={{
                                                    backgroundColor:
                                                        clip.kind === "video" ? "rgba(16,185,129,0.55)" : "rgba(24,24,27,0.55)",
                                                }}
                                            >
                                                {clip.kind === "video" ? "视频" : "图"}
                                            </span>

                                            {isTrimming ? (
                                                <span
                                                    className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white shadow"
                                                    style={{ backgroundColor: "rgba(12,12,16,0.88)" }}
                                                >
                                                    {trimState.label}
                                                </span>
                                            ) : (
                                                <span
                                                    className="pointer-events-none absolute bottom-1 right-1.5 rounded px-1 font-mono text-[8.5px] text-white/95 opacity-0 backdrop-blur-md transition group-hover:opacity-100"
                                                    style={{ backgroundColor: "rgba(12,12,16,0.65)" }}
                                                >
                                                    {trimmed ? `${dur.toFixed(1)}s*` : `${dur.toFixed(1)}s`}
                                                </span>
                                            )}

                                            {/* 左侧入点把手（仅视频：默认透明无白边，悬停该边缘或拖动时显形） */}
                                            {clip.kind === "video" ? (
                                                <div
                                                    onPointerDown={(e) => startTrimDrag(e, clip, "left")}
                                                    title="拖动裁剪入点"
                                                    className={`group/h absolute inset-y-0 left-0 z-10 flex w-[7px] cursor-ew-resize items-center justify-center transition-colors ${
                                                        isTrimming
                                                            ? "bg-white/25"
                                                            : "bg-transparent hover:bg-white/28"
                                                    }`}
                                                >
                                                    <span
                                                        className={`h-4 w-[2px] rounded-full transition-opacity ${
                                                            isTrimming ? "opacity-100" : "opacity-0 group-hover/h:opacity-100"
                                                        }`}
                                                        style={{ backgroundColor: "#fafafa", boxShadow: "0 0 3px rgba(0,0,0,0.6)" }}
                                                    />
                                                </div>
                                            ) : null}

                                            {/* 右侧出点/时长把手（默认透明无白边，悬停该边缘或拖动时显形） */}
                                            <div
                                                onPointerDown={(e) => startTrimDrag(e, clip, "right")}
                                                title={clip.kind === "video" ? "拖动裁剪出点" : "拖动调整停留时长"}
                                                className={`group/h absolute inset-y-0 right-0 z-10 flex w-[7px] cursor-ew-resize items-center justify-center transition-colors ${
                                                    isTrimming
                                                        ? "bg-white/25"
                                                        : "bg-transparent hover:bg-white/28"
                                                }`}
                                            >
                                                <span
                                                    className={`h-4 w-[2px] rounded-full transition-opacity ${
                                                        isTrimming ? "opacity-100" : "opacity-0 group-hover/h:opacity-100"
                                                    }`}
                                                    style={{ backgroundColor: "#fafafa", boxShadow: "0 0 3px rgba(0,0,0,0.6)" }}
                                                />
                                            </div>
                                        </div>

                                        {/* 贴缝转场标：剪映逻辑 — 有转场显示精致矢量图标方标，硬切默认隐藏仅悬停可点添加 */}
                                        {idx < clips.length - 1 ? (
                                            <Popover
                                                trigger="click"
                                                placement="top"
                                                content={
                                                    <div className="grid w-[168px] grid-cols-2 gap-1" data-canvas-no-zoom>
                                                        {TRANSITION_OPTIONS.map((t) => (
                                                            <SettingsOptionTile
                                                                key={t.value}
                                                                selected={clip.transitionAfter === t.value}
                                                                onClick={() => onTransitionChange(clip.rowId, t.value)}
                                                                className="!h-7 !gap-1.5 !text-[11px]"
                                                            >
                                                                <TransitionGlyph type={t.value} className="size-3 shrink-0" />
                                                                <span>{t.label}</span>
                                                            </SettingsOptionTile>
                                                        ))}
                                                    </div>
                                                }
                                            >
                                                <Tooltip title={clip.transitionAfter === "none" ? "添加转场" : `转场：${transObj.label}`}>
                                                    <button
                                                        type="button"
                                                        aria-label={`转场：${transObj.label}`}
                                                        className={`absolute top-1/2 z-20 grid size-[18px] -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-[5px] border transition ${
                                                            clip.transitionAfter === "none"
                                                                ? "opacity-0 hover:opacity-100"
                                                                : "opacity-100 hover:scale-110"
                                                        }`}
                                                        style={{
                                                            left: `${leftPct + widthPct}%`,
                                                            backgroundColor:
                                                                clip.transitionAfter === "none"
                                                                    ? isDark
                                                                        ? "rgba(24,24,29,0.88)"
                                                                        : "rgba(255,255,255,0.92)"
                                                                    : isDark
                                                                      ? "#f4f4f5"
                                                                      : "#18181b",
                                                            borderColor:
                                                                clip.transitionAfter === "none"
                                                                    ? isDark
                                                                        ? "rgba(255,255,255,0.22)"
                                                                        : "rgba(0,0,0,0.18)"
                                                                    : isDark
                                                                      ? "rgba(18,18,22,0.8)"
                                                                      : "rgba(255,255,255,0.9)",
                                                            color:
                                                                clip.transitionAfter === "none"
                                                                    ? isDark
                                                                        ? "#e4e4e7"
                                                                        : "#27272a"
                                                                    : isDark
                                                                      ? "#111115"
                                                                      : "#ffffff",
                                                            boxShadow: "0 1px 4px rgba(0,0,0,0.35)",
                                                        }}
                                                    >
                                                        <TransitionGlyph type={clip.transitionAfter} className="size-3" />
                                                    </button>
                                                </Tooltip>
                                            </Popover>
                                        ) : null}
                                    </div>
                                );
                            })}

                            {/* 拖拽排序插入竖线指示器 */}
                            {dragState ? (
                                <span
                                    className="pointer-events-none absolute inset-y-0 z-40 w-[2.5px] -translate-x-1/2 rounded-full"
                                    style={{
                                        left: `${
                                            dragState.insertIndex >= clips.length
                                                ? 100
                                                : ((displayStarts[dragState.insertIndex] || 0) / Math.max(0.1, displayTotal)) * 100
                                        }%`,
                                        backgroundColor: isDark ? "#fafafa" : "#18181b",
                                        boxShadow: isDark ? "0 0 8px rgba(255,255,255,0.65)" : "0 0 6px rgba(0,0,0,0.45)",
                                    }}
                                />
                            ) : null}
                        </div>

                        {/* 轨 2：无缝对齐字幕条 */}
                        <div className="relative h-6 w-full overflow-hidden rounded-[6px]">
                            {clips.map((c, idx) => {
                                const dur = clipDuration(c);
                                const leftPct = ((displayStarts[idx] || 0) / Math.max(0.1, displayTotal)) * 100;
                                const widthPct = (dur / Math.max(0.1, displayTotal)) * 100;
                                const active = selectedRowId === c.rowId;
                                const isLast = idx === clips.length - 1;
                                return (
                                    <button
                                        key={c.rowId}
                                        type="button"
                                        onClick={() => onSelectClip(c.rowId, "clip")}
                                        title={c.subtitle || "点击添加本段字幕"}
                                        className="absolute inset-y-0 cursor-pointer truncate px-2 text-left text-[10px] transition hover:opacity-90"
                                        style={{
                                            left: `${leftPct}%`,
                                            width: `${widthPct}%`,
                                            borderRight: isLast ? "none" : `1px solid ${isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.07)"}`,
                                            boxShadow: active
                                                ? `inset 0 0 0 1px ${isDark ? "rgba(250,250,250,0.45)" : "rgba(24,24,27,0.42)"}`
                                                : "none",
                                            backgroundColor: c.subtitle
                                                ? active
                                                    ? isDark
                                                        ? "rgba(255,255,255,0.15)"
                                                        : "rgba(0,0,0,0.1)"
                                                    : isDark
                                                      ? "rgba(255,255,255,0.07)"
                                                      : "rgba(0,0,0,0.055)"
                                                : softCellBg,
                                            color: c.subtitle ? p.text : p.faint,
                                        }}
                                    >
                                        {c.subtitle || "无字幕"}
                                    </button>
                                );
                            })}
                        </div>

                        {/* 轨 3：无缝对齐真实切片波形 */}
                        <div className="relative h-[32px] w-full overflow-hidden rounded-[6px]">
                            {clips.map((c, idx) => {
                                const dur = clipDuration(c);
                                const leftPct = ((displayStarts[idx] || 0) / Math.max(0.1, displayTotal)) * 100;
                                const widthPct = (dur / Math.max(0.1, displayTotal)) * 100;
                                const hasAudio = c.kind === "video" && keepAudio && !c.mute;
                                const srcDur = Math.max(0.1, c.sourceDurationSec);
                                const isLast = idx === clips.length - 1;
                                return (
                                    <button
                                        key={c.rowId}
                                        type="button"
                                        onClick={() => {
                                            onSelectClip(c.rowId, "clip");
                                            if (c.kind === "video") onToggleMuteClip(c.rowId);
                                        }}
                                        title={c.kind === "video" ? (c.mute ? "点击恢复本段原声" : "点击静音本段") : "图片段无原声"}
                                        className="absolute inset-y-0 cursor-pointer overflow-hidden transition hover:opacity-95"
                                        style={{
                                            left: `${leftPct}%`,
                                            width: `${widthPct}%`,
                                            borderRight: isLast ? "none" : `1px solid ${isDark ? "rgba(0,0,0,0.5)" : "rgba(255,255,255,0.8)"}`,
                                            boxShadow: hasAudio
                                                ? `inset 0 0 0 1px ${isDark ? "rgba(16,185,129,0.28)" : "rgba(5,150,105,0.24)"}`
                                                : "none",
                                            backgroundColor: hasAudio
                                                ? isDark
                                                    ? "rgba(16,185,129,0.1)"
                                                    : "rgba(16,185,129,0.07)"
                                                : softCellBg,
                                        }}
                                    >
                                        <AudioWaveform
                                            url={c.videoUrl}
                                            active={hasAudio}
                                            isDark={isDark}
                                            sliceStart={c.kind === "video" ? c.trimStart / srcDur : 0}
                                            sliceEnd={c.kind === "video" ? c.trimEnd / srcDur : 1}
                                            tone="emerald"
                                        />
                                        <span
                                            className="pointer-events-none absolute left-1.5 top-0.5 font-mono text-[8.5px]"
                                            style={{ color: hasAudio ? (isDark ? "#6ee7b7" : "#047857") : p.faint }}
                                        >
                                            {hasAudio ? c.shotNumber : `${c.shotNumber} 静音`}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>

                        {/* 轨 4：独立配乐轨 */}
                        <div className="relative h-[28px] w-full">
                            <Popover
                                trigger="click"
                                placement="topLeft"
                                open={musicMenuOpen}
                                onOpenChange={setMusicMenuOpen}
                                content={
                                    <div className="w-[220px] space-y-1.5" data-canvas-no-zoom>
                                        <button
                                            type="button"
                                            disabled={musicUploading}
                                            onClick={() => {
                                                setMusicMenuOpen(false);
                                                musicFileRef.current?.click();
                                            }}
                                            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                                            style={{ color: p.text }}
                                        >
                                            <Upload className="size-3.5 opacity-75" />
                                            <span>{musicUploading ? "上传中…" : "上传本地音频"}</span>
                                        </button>
                                        {audioNodes.length > 0 ? (
                                            <div className="border-t pt-1" style={{ borderColor: p.divider }}>
                                                {audioNodes.map((a) => (
                                                    <button
                                                        key={a.id}
                                                        type="button"
                                                        onClick={() => {
                                                            onSelectMusic(a);
                                                            setMusicMenuOpen(false);
                                                        }}
                                                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-black/5 dark:hover:bg-white/10"
                                                        style={{
                                                            color: musicNodeId === a.id ? p.text : p.muted,
                                                            backgroundColor: musicNodeId === a.id ? subtleBtnBg : "transparent",
                                                        }}
                                                    >
                                                        <Music2 className="size-3 shrink-0 opacity-70" />
                                                        <span className="truncate">{a.title}</span>
                                                    </button>
                                                ))}
                                            </div>
                                        ) : null}
                                        {musicNodeId ? (
                                            <div className="border-t pt-1" style={{ borderColor: p.divider }}>
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        onClearMusic();
                                                        setMusicMenuOpen(false);
                                                    }}
                                                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-[#dc2626] transition hover:bg-red-500/10"
                                                >
                                                    <X className="size-3.5" />
                                                    <span>移除配乐</span>
                                                </button>
                                            </div>
                                        ) : null}
                                    </div>
                                }
                            >
                                <div
                                    role="button"
                                    tabIndex={0}
                                    className="relative flex h-full cursor-pointer items-center overflow-hidden rounded-[6px] transition hover:opacity-90"
                                    style={{
                                        width: "100%",
                                        border: musicNodeId ? `1px solid ${borderSoft}` : `1px dashed ${borderSoft}`,
                                        backgroundColor: musicNodeId ? (isDark ? "rgba(255,255,255,0.055)" : "rgba(0,0,0,0.045)") : "transparent",
                                    }}
                                >
                                    {musicNodeId ? (
                                        <>
                                            <AudioWaveform url={musicUrl} active isDark={isDark} tone="neutral" />
                                            <span
                                                className="pointer-events-none absolute left-2 top-0.5 flex items-center gap-1 rounded px-1 text-[9px] font-medium"
                                                style={{
                                                    color: p.text,
                                                    backgroundColor: isDark ? "rgba(20,20,24,0.72)" : "rgba(255,255,255,0.82)",
                                                }}
                                            >
                                                <Music2 className="size-2.5 opacity-75" />
                                                <span className="max-w-[160px] truncate">{musicTitle || "背景配乐"}</span>
                                            </span>
                                        </>
                                    ) : (
                                        <span className="mx-auto inline-flex items-center gap-1 text-[10.5px]" style={{ color: p.faint }}>
                                            <Plus className="size-3" />
                                            <span>{musicUploading ? "正在上传音频…" : "添加配乐"}</span>
                                        </span>
                                    )}
                                </div>
                            </Popover>
                        </div>

                        {/* 统一红色播放头 */}
                        {clips.length > 0 ? (
                            <span
                                className="pointer-events-none absolute top-0 bottom-0 z-30 w-[1.5px]"
                                style={{
                                    left: `${playheadPct}%`,
                                    backgroundColor: "#ef4444",
                                }}
                            >
                                <span className="absolute -left-[4px] top-0 h-2 w-[9px] rounded-b-[2px] bg-[#ef4444]" />
                            </span>
                        ) : null}
                    </div>
                </div>
            </div>
        </div>
    );
}
