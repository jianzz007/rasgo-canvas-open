import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Modal, Slider, Switch, Tooltip } from "antd";
import { nanoid } from "nanoid";
import {
    ChevronLeft,
    ChevronRight,
    Film,
    LoaderCircle,
    Maximize2,
    Minimize2,
    Move,
    Music2,
    Pause,
    Play,
    Repeat,
    RotateCcw,
    SkipBack,
    SkipForward,
    Subtitles,
    Volume2,
    VolumeX,
    X,
} from "lucide-react";

import type { ShortFilmAudioItem } from "@/components/canvas/canvas-short-film-dialog";
import { clipDuration, clipSpeed, MAX_IMAGE_DUR, MIN_CLIP_DUR, StudioTimeline, type TimelineClip } from "@/components/canvas/studio-timeline";
import { SettingsAspectTile, SettingsOptionTile, SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import {
    awaitMediaTask,
    submitFilmExportTask,
    type FilmExportShot,
    type ServerPersistedMedia,
    type ShortFilmRatio,
    type ShortFilmTransition,
} from "@/services/api/media-tasks";
import { apiPutRaw } from "@/services/api/request";
import type { CanvasNodeData } from "@/types/canvas";

type InspectorTab = "global" | "clip";
type SubtitleSize = 24 | 32 | 40;
type SubtitlePos = "top" | "center" | "bottom";

const TRANSITION_OPTIONS: Array<{ value: ShortFilmTransition; label: string }> = [
    { value: "none", label: "硬切" },
    { value: "fade", label: "淡入" },
    { value: "slide", label: "滑入" },
    { value: "wipe", label: "擦除" },
];

const RATIO_OPTIONS: Array<{ value: ShortFilmRatio; label: string; w: number; h: number }> = [
    { value: "16:9", label: "16:9", w: 16, h: 9 },
    { value: "9:16", label: "9:16", w: 9, h: 16 },
    { value: "1:1", label: "1:1", w: 1, h: 1 },
];

const RATIO_VALUE: Record<ShortFilmRatio, number> = {
    "16:9": 16 / 9,
    "9:16": 9 / 16,
    "1:1": 1,
};

const MAX_HISTORY = 40;

function formatTime(sec: number): string {
    const safe = Math.max(0, sec);
    const m = Math.floor(safe / 60);
    const s = Math.floor(safe % 60);
    const d = Math.floor((safe - Math.floor(safe)) * 10);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${d}`;
}

/** 与后端 shortFilm.js 同口径：按总行数均分 + 优先就近标点断行，杜绝孤字与长行溢出 */
function wrapSubtitleBalanced(text: string, ratio: ShortFilmRatio): string {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return "";
    const maxPerLine = ratio === "9:16" ? 12 : ratio === "1:1" ? 18 : 22;
    if (clean.length <= maxPerLine) return clean;
    const totalLines = Math.max(2, Math.ceil(clean.length / maxPerLine));
    const lines: string[] = [];
    let rest = clean;
    for (let li = 0; li < totalLines - 1 && rest.length > maxPerLine; li += 1) {
        const remainingLines = totalLines - li;
        const ideal = Math.min(maxPerLine, Math.ceil(rest.length / remainingLines));
        let split = -1;
        for (let d = 0; d <= 3; d += 1) {
            if (ideal + d <= maxPerLine && ideal + d < rest.length && /[，。！？、；：,.!?;:]/.test(rest[ideal + d - 1])) {
                split = ideal + d;
                break;
            }
            if (ideal - d >= 4 && /[，。！？、；：,.!?;:]/.test(rest[ideal - d - 1])) {
                split = ideal - d;
                break;
            }
        }
        if (split <= 0) split = ideal;
        while (split < rest.length && /[，。！？、；：,.!?;:]/.test(rest[split])) split += 1;
        lines.push(rest.slice(0, split).trim());
        rest = rest.slice(split).trim();
    }
    if (rest) lines.push(rest);
    return lines.join("\n");
}

function extractFsNodeId(url: string | undefined, fallbackId?: string): string {
    if (url) {
        const m = /\/api\/fs\/raw\/([^?\s]+)/.exec(url);
        if (m) return decodeURIComponent(m[1]);
    }
    return fallbackId || "";
}

function clamp01(v: number): number {
    return Math.max(0, Math.min(1, v));
}

function cloneClips(list: TimelineClip[]): TimelineClip[] {
    return list.map((c) => ({ ...c }));
}

export function StoryboardComposeDialog({
    open,
    inline = false,
    headerExtra,
    storyboardNode,
    allNodes,
    audioNodes,
    projectId,
    onClose,
    onComposed,
}: {
    open: boolean;
    /** true 时直接作为页面主视图内嵌渲染，不再包裹 Modal 弹窗 */
    inline?: boolean;
    /** inline 模式下渲染在顶栏右侧的附加操作（如「导出记录 N」） */
    headerExtra?: React.ReactNode;
    storyboardNode: CanvasNodeData | null;
    allNodes: CanvasNodeData[];
    audioNodes: ShortFilmAudioItem[];
    projectId: string;
    onClose: () => void;
    onComposed: (media: ServerPersistedMedia, title: string) => void;
}) {
    const { message } = App.useApp();
    const p = useSettingsPalette();
    const isDark = p.isDark;

    const [inspectorTab, setInspectorTab] = useState<InspectorTab>("global");
    const [clips, setClips] = useState<TimelineClip[]>([]);
    const [past, setPast] = useState<TimelineClip[][]>([]);
    const [future, setFuture] = useState<TimelineClip[][]>([]);
    const [timelineZoom, setTimelineZoom] = useState(100);

    const [globalTransition, setGlobalTransition] = useState<ShortFilmTransition>("fade");
    const [ratio, setRatio] = useState<ShortFilmRatio>("16:9");
    const [burnSubtitles, setBurnSubtitles] = useState(true);
    const [subtitleSize, setSubtitleSize] = useState<SubtitleSize>(32);
    const [subtitlePos, setSubtitlePos] = useState<SubtitlePos>("bottom");
    const [keepAudio, setKeepAudio] = useState(true);
    const [videoVolume, setVideoVolume] = useState(1);

    // 独立配乐轨状态（支持画布音频节点 + 本地上传落库）
    const [musicNodeId, setMusicNodeId] = useState("");
    const [musicTitle, setMusicTitle] = useState("");
    const [musicUrl, setMusicUrl] = useState("");
    const [musicVolume, setMusicVolume] = useState(0.25);
    const [musicUploading, setMusicUploading] = useState(false);

    const [title, setTitle] = useState("");
    const [activeIdx, setActiveIdx] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [muted, setMuted] = useState(false);
    const [loopPlayback, setLoopPlayback] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [clipElapsed, setClipElapsed] = useState(0);

    // 舞台拖拽取景（cropX/cropY）状态
    const [draggingCrop, setDraggingCrop] = useState(false);
    const [naturalAspect, setNaturalAspect] = useState<number>(16 / 9);
    const monitorCardRef = useRef<HTMLDivElement | null>(null);
    const stageViewportRef = useRef<HTMLDivElement | null>(null);
    const stageBoxRef = useRef<HTMLDivElement | null>(null);
    const [stageAvail, setStageAvail] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
    const cropDragRef = useRef<{
        pointerId: number;
        startX: number;
        startY: number;
        originX: number;
        originY: number;
        rowId: string;
    } | null>(null);

    const [exporting, setExporting] = useState(false);
    const [exportNote, setExportNote] = useState("");

    // 实时预览转场过渡层（与后端 ffmpeg xfade 0.5s 同口径：淡入 / 滑入 / 擦除）
    const [transPreview, setTransPreview] = useState<{
        id: number;
        type: ShortFilmTransition;
        url: string;
        kind: "video" | "image";
        cropX: number;
        cropY: number;
        phase: "start" | "end";
    } | null>(null);
    const prevClipRef = useRef<{ idx: number; clip: TimelineClip } | null>(null);
    const transTimerRef = useRef<number | null>(null);
    const transSeqRef = useRef(0);

    const videoRef = useRef<HTMLVideoElement | null>(null);
    const bgmRef = useRef<HTMLAudioElement | null>(null);
    const imgTimerRef = useRef<number | null>(null);
    const exportAbortRef = useRef<AbortController | null>(null);
    const clipsRef = useRef<TimelineClip[]>([]);
    clipsRef.current = clips;

    // 初始化工程片段
    useEffect(() => {
        if (!open || !storyboardNode) return;
        const rows = storyboardNode.metadata?.storyboardRows || [];
        const built: TimelineClip[] = [];
        for (const r of rows) {
            if (!r.videoUrl && !r.frameUrl) continue;
            const vidNode = r.videoNodeId ? allNodes.find((n) => n.id === r.videoNodeId) : undefined;
            const imgNode = r.frameNodeId ? allNodes.find((n) => n.id === r.frameNodeId) : undefined;
            const isVideo = Boolean(r.videoUrl);
            const rawUrl = isVideo ? r.videoUrl : r.frameUrl;
            const fallbackStorage = isVideo ? r.videoStorageKey || vidNode?.metadata?.storageKey : imgNode?.metadata?.storageKey;
            const dur = isVideo ? Math.max(1, Number(r.durationSec) || 5) : 3;
            built.push({
                rowId: r.id,
                shotNumber: r.shotNumber,
                kind: isVideo ? "video" : "image",
                mediaNodeId: extractFsNodeId(rawUrl, fallbackStorage || (isVideo ? r.videoNodeId : r.frameNodeId)),
                videoUrl: r.videoUrl,
                frameUrl: r.frameUrl,
                storageKey: fallbackStorage,
                sourceDurationSec: isVideo ? dur : MAX_IMAGE_DUR,
                trimStart: 0,
                trimEnd: dur,
                subtitle: (r.dialogue || "").trim(),
                transitionAfter: "fade",
                cropX: 0.5,
                cropY: 0.5,
                mute: false,
                enabled: true,
            });
        }
        setClips(built);
        setPast([]);
        setFuture([]);
        setTimelineZoom(100);
        setTitle(storyboardNode.metadata?.storyboardScene ? `${storyboardNode.metadata.storyboardScene} · 成片` : "分镜成片");
        setInspectorTab("global");
        setActiveIdx(0);
        setClipElapsed(0);
        setPlaying(false);
        setExporting(false);
        setExportNote("");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, storyboardNode?.id, inline ? storyboardNode?.metadata?.storyboardRows?.length : 0]);

    useEffect(
        () => () => {
            // 切换步骤/页面时不自动 abort 正在跑的合成导出任务（仅用户点取消/关闭弹窗时 abort）
            if (imgTimerRef.current) window.clearInterval(imgTimerRef.current);
            if (transTimerRef.current) window.clearTimeout(transTimerRef.current);
        },
        [],
    );

    useEffect(() => {
        const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement && document.fullscreenElement === monitorCardRef.current));
        document.addEventListener("fullscreenchange", onFs);
        return () => document.removeEventListener("fullscreenchange", onFs);
    }, []);

    // 实测暗场舞台可用像素，严格按 targetAspect 等比 fit，杜绝 2K 超宽屏把 16:9 压扁切掉头顶
    useEffect(() => {
        const el = stageViewportRef.current;
        if (!el || !open) return;
        const measure = () => {
            const style = window.getComputedStyle(el);
            const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
            const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
            setStageAvail({
                w: Math.max(0, el.clientWidth - padX),
                h: Math.max(0, el.clientHeight - padY),
            });
        };
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, [open, inline]);

    const activeClips = useMemo(() => clips.filter((c) => c.enabled), [clips]);
    const videoCount = activeClips.filter((c) => c.kind === "video").length;
    const imageCount = activeClips.filter((c) => c.kind === "image").length;

    // 真实导出时长（含 xfade 转场重叠）
    const exportWindows = useMemo(() => {
        const list: Array<{ start: number; end: number; dur: number }> = [];
        let acc = 0;
        for (let i = 0; i < activeClips.length; i += 1) {
            const d = clipDuration(activeClips[i]);
            const start = acc;
            const end = start + d;
            list.push({ start, end, dur: d });
            const seam = i < activeClips.length - 1 ? activeClips[i].transitionAfter : "none";
            const nextD = i < activeClips.length - 1 ? clipDuration(activeClips[i + 1]) : d;
            const overlap = seam === "none" ? 0 : Math.min(0.5, d * 0.45, nextD * 0.45);
            acc = Math.max(0, end - overlap);
        }
        return { list, total: Math.max(0.5, list.length ? list[list.length - 1].end : 0) };
    }, [activeClips]);

    // 时间线展示时长（首尾相接零重叠，四轨与播放头严格同轴）
    const displayTimeline = useMemo(() => {
        const starts: number[] = [];
        let acc = 0;
        for (let i = 0; i < activeClips.length; i += 1) {
            starts.push(acc);
            acc += clipDuration(activeClips[i]);
        }
        return { starts, total: Math.max(0.5, acc) };
    }, [activeClips]);

    const safeIdx = activeClips.length ? Math.min(activeIdx, activeClips.length - 1) : 0;
    const currentClip = activeClips[safeIdx];
    const currentClipDur = currentClip ? clipDuration(currentClip) : 0;
    const displayPlayTime = Math.min(displayTimeline.total, (displayTimeline.starts[safeIdx] || 0) + clipElapsed);

    // 触发 0.5s 实时转场预览动画（播放切段或向后点击均生效）
    const triggerTransitionPreview = useCallback((fromClip: TimelineClip, type: ShortFilmTransition) => {
        if (type === "none") return;
        const url = fromClip.frameUrl || fromClip.videoUrl;
        if (!url) return;
        if (transTimerRef.current) window.clearTimeout(transTimerRef.current);
        const id = ++transSeqRef.current;
        setTransPreview({
            id,
            type,
            url,
            kind: fromClip.frameUrl ? "image" : "video",
            cropX: fromClip.cropX,
            cropY: fromClip.cropY,
            phase: "start",
        });
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
                setTransPreview((cur) => (cur && cur.id === id ? { ...cur, phase: "end" } : cur));
            });
        });
        transTimerRef.current = window.setTimeout(() => {
            setTransPreview((cur) => (cur && cur.id === id ? null : cur));
        }, 520);
    }, []);

    useEffect(() => {
        if (!currentClip) {
            prevClipRef.current = null;
            return;
        }
        const prev = prevClipRef.current;
        if (prev && prev.clip.rowId !== currentClip.rowId && safeIdx === prev.idx + 1) {
            triggerTransitionPreview(prev.clip, prev.clip.transitionAfter);
        }
        prevClipRef.current = { idx: safeIdx, clip: currentClip };
    }, [safeIdx, currentClip, triggerTransitionPreview]);

    const extraCanvasVideos = useMemo(() => {
        const usedIds = new Set(clips.map((c) => c.mediaNodeId));
        return allNodes.filter((n) => {
            if (n.type !== "video" || !n.metadata?.content) return false;
            const fsId = extractFsNodeId(n.metadata.content, n.metadata.storageKey || n.id);
            return Boolean(fsId && !usedIds.has(fsId));
        });
    }, [allNodes, clips]);

    // 历史快照提交
    const commitClips = useCallback((updater: (prev: TimelineClip[]) => TimelineClip[]) => {
        setClips((prev) => {
            const next = updater(prev);
            setPast((h) => [...h.slice(-(MAX_HISTORY - 1)), cloneClips(prev)]);
            setFuture([]);
            return next;
        });
    }, []);

    const handleUndo = useCallback(() => {
        setPast((h) => {
            if (!h.length) return h;
            const prevState = h[h.length - 1];
            setFuture((f) => [cloneClips(clipsRef.current), ...f.slice(0, MAX_HISTORY - 1)]);
            setClips(prevState);
            setPlaying(false);
            return h.slice(0, -1);
        });
    }, []);

    const handleRedo = useCallback(() => {
        setFuture((f) => {
            if (!f.length) return f;
            const nextState = f[0];
            setPast((h) => [...h.slice(-(MAX_HISTORY - 1)), cloneClips(clipsRef.current)]);
            setClips(nextState);
            setPlaying(false);
            return f.slice(1);
        });
    }, []);

    // 图片段播放计时
    useEffect(() => {
        if (imgTimerRef.current) {
            window.clearInterval(imgTimerRef.current);
            imgTimerRef.current = null;
        }
        if (!playing || !currentClip || currentClip.kind === "video") return;
        const startAt = Date.now() - clipElapsed * 1000;
        const dur = clipDuration(currentClip);
        imgTimerRef.current = window.setInterval(() => {
            const elapsed = (Date.now() - startAt) / 1000;
            if (elapsed >= dur) {
                if (safeIdx < activeClips.length - 1) {
                    setActiveIdx((i) => i + 1);
                    setClipElapsed(0);
                } else if (loopPlayback) {
                    setActiveIdx(0);
                    setClipElapsed(0);
                } else {
                    setPlaying(false);
                    setClipElapsed(0);
                    setActiveIdx(0);
                }
            } else {
                setClipElapsed(elapsed);
            }
        }, 60);
        return () => {
            if (imgTimerRef.current) {
                window.clearInterval(imgTimerRef.current);
                imgTimerRef.current = null;
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, loopPlayback, currentClip?.rowId, currentClip?.kind, currentClip?.trimStart, currentClip?.trimEnd, safeIdx, activeClips.length]);

    // 视频段同步播放 / 倍速 / 音量 / 入点定位（同源分割片段无缝续播，绝不闪烁重置）
    useEffect(() => {
        const el = videoRef.current;
        if (!el || !currentClip || currentClip.kind !== "video") return;
        const spd = clipSpeed(currentClip);
        el.muted = muted || !keepAudio || currentClip.mute;
        el.volume = Math.max(0, Math.min(1, videoVolume));
        el.playbackRate = spd;
        const targetAbs = currentClip.trimStart + clipElapsed * spd;
        // 若正在播放且解码头已经贴近入点（如刚刚从上一半分割段无缝跨入），不再重复 seek，杜绝卡顿
        const alreadyContiguous = playing && el.currentTime >= currentClip.trimStart - 0.12 && el.currentTime <= currentClip.trimEnd;
        if (!alreadyContiguous && Math.abs(el.currentTime - targetAbs) > 0.25) {
            try {
                el.currentTime = Math.max(currentClip.trimStart, Math.min(currentClip.trimEnd - 0.04, targetAbs));
            } catch {
                /* ignore seek error before metadata */
            }
        }
        if (playing) {
            if (el.paused) void el.play().catch(() => {});
        } else {
            el.pause();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, currentClip?.rowId, currentClip?.kind, currentClip?.mute, currentClip?.speed, muted, keepAudio, videoVolume]);

    // 60Hz 逐帧切段检测（替代粗糙的 250ms onTimeUpdate，让分割视频无缝接续播放）
    useEffect(() => {
        if (!playing || !currentClip || currentClip.kind !== "video") return;
        let rafId = 0;
        const tick = () => {
            const v = videoRef.current;
            if (v && !v.paused && !v.ended) {
                const spd = clipSpeed(currentClip);
                const t = v.currentTime;
                if (t >= currentClip.trimEnd - 0.02) {
                    const nextClip = activeClips[safeIdx + 1];
                    if (nextClip) {
                        const isContiguousSameSrc =
                            nextClip.kind === "video" &&
                            nextClip.videoUrl === currentClip.videoUrl &&
                            Math.abs(nextClip.trimStart - currentClip.trimEnd) < 0.06;
                        if (isContiguousSameSrc) {
                            v.playbackRate = clipSpeed(nextClip);
                            v.muted = muted || !keepAudio || nextClip.mute;
                        } else if (nextClip.kind === "video" && nextClip.videoUrl === currentClip.videoUrl) {
                            try {
                                v.currentTime = nextClip.trimStart;
                                v.playbackRate = clipSpeed(nextClip);
                            } catch {
                                /* ignore */
                            }
                        }
                        setActiveIdx(safeIdx + 1);
                        setClipElapsed(0);
                        return;
                    }
                    if (loopPlayback) {
                        const first = activeClips[0];
                        if (first && first.kind === "video" && first.videoUrl === currentClip.videoUrl) {
                            try {
                                v.currentTime = first.trimStart;
                                v.playbackRate = clipSpeed(first);
                            } catch {
                                /* ignore */
                            }
                        }
                        setActiveIdx(0);
                        setClipElapsed(0);
                        return;
                    }
                    v.pause();
                    setPlaying(false);
                    setActiveIdx(0);
                    setClipElapsed(0);
                    return;
                }
                setClipElapsed(Math.max(0, (t - currentClip.trimStart) / spd));
            }
            rafId = window.requestAnimationFrame(tick);
        };
        rafId = window.requestAnimationFrame(tick);
        return () => window.cancelAnimationFrame(rafId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, loopPlayback, currentClip?.rowId, currentClip?.videoUrl, currentClip?.trimStart, currentClip?.trimEnd, currentClip?.speed, safeIdx, activeClips, muted, keepAudio]);

    // 背景配乐预览同步
    useEffect(() => {
        const el = bgmRef.current;
        if (!el || !musicUrl) return;
        el.muted = muted;
        el.volume = Math.max(0, Math.min(1, musicVolume));
        if (playing) {
            if (Math.abs(el.currentTime - displayPlayTime) > 0.5) {
                try {
                    el.currentTime = el.duration ? displayPlayTime % el.duration : displayPlayTime;
                } catch {
                    /* ignore */
                }
            }
            void el.play().catch(() => {});
        } else {
            el.pause();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, muted, musicVolume, musicUrl]);

    const updateClip = useCallback((rowId: string, patch: Partial<TimelineClip>) => {
        setClips((prev) => prev.map((c) => (c.rowId === rowId ? { ...c, ...patch } : c)));
    }, []);

    const canSplit = Boolean(currentClip && clipElapsed >= MIN_CLIP_DUR && currentClipDur - clipElapsed >= MIN_CLIP_DUR);
    const canDelete = activeClips.length > 1 && Boolean(currentClip);

    // 在播放头处分割片段（保留唯一字幕在左半段，避免重复叠加）
    const handleSplit = useCallback(() => {
        if (!currentClip || !canSplit) return;
        setPlaying(false);
        const splitLocal = clipElapsed;
        const splitAbs = currentClip.trimStart + splitLocal * clipSpeed(currentClip);
        commitClips((prev) => {
            const idx = prev.findIndex((c) => c.rowId === currentClip.rowId);
            if (idx < 0) return prev;
            const orig = prev[idx];
            if (orig.kind === "video") {
                const left: TimelineClip = { ...orig, trimEnd: splitAbs, transitionAfter: "none" };
                const right: TimelineClip = {
                    ...orig,
                    rowId: `${orig.rowId}-s-${nanoid(4)}`,
                    trimStart: splitAbs,
                    subtitle: "",
                    transitionAfter: orig.transitionAfter,
                };
                const next = [...prev];
                next.splice(idx, 1, left, right);
                return next;
            }
            const leftDur = Math.max(MIN_CLIP_DUR, splitLocal);
            const rightDur = Math.max(MIN_CLIP_DUR, clipDuration(orig) - leftDur);
            const left: TimelineClip = { ...orig, trimStart: 0, trimEnd: leftDur, transitionAfter: "none" };
            const right: TimelineClip = {
                ...orig,
                rowId: `${orig.rowId}-s-${nanoid(4)}`,
                trimStart: 0,
                trimEnd: rightDur,
                subtitle: "",
                transitionAfter: orig.transitionAfter,
            };
            const next = [...prev];
            next.splice(idx, 1, left, right);
            return next;
        });
        setActiveIdx((i) => i + 1);
        setClipElapsed(0);
    }, [currentClip, canSplit, clipElapsed, commitClips]);

    const handleDelete = useCallback(() => {
        if (!currentClip || activeClips.length <= 1) return;
        setPlaying(false);
        commitClips((prev) => prev.filter((c) => c.rowId !== currentClip.rowId));
        setActiveIdx((i) => Math.max(0, Math.min(i, activeClips.length - 2)));
        setClipElapsed(0);
    }, [currentClip, activeClips.length, commitClips]);

    const handleReorderClip = useCallback(
        (rowId: string, insertIndex: number) => {
            commitClips((prev) => {
                const srcIdx = prev.findIndex((c) => c.rowId === rowId);
                if (srcIdx < 0) return prev;
                const next = [...prev];
                const [item] = next.splice(srcIdx, 1);
                const adjusted = insertIndex > srcIdx ? insertIndex - 1 : insertIndex;
                const clamped = Math.max(0, Math.min(next.length, adjusted));
                next.splice(clamped, 0, item);
                setActiveIdx(clamped);
                return next;
            });
            setClipElapsed(0);
            setPlaying(false);
        },
        [commitClips],
    );

    // 实时预览裁剪 & 松手提交一次撤销快照
    const trimOriginSnapshotRef = useRef<TimelineClip[] | null>(null);
    const handleTrimPreview = useCallback(
        (rowId: string, nextStart: number, nextEnd: number) => {
            if (!trimOriginSnapshotRef.current) {
                trimOriginSnapshotRef.current = cloneClips(clipsRef.current);
            }
            setPlaying(false);
            setClips((prev) =>
                prev.map((c) => (c.rowId === rowId ? { ...c, trimStart: nextStart, trimEnd: nextEnd } : c)),
            );
            const target = clipsRef.current.find((c) => c.rowId === rowId);
            if (target?.kind === "video" && videoRef.current) {
                const local = Math.max(0, Math.min(nextEnd - nextStart - 0.04, clipElapsed));
                setClipElapsed(local);
                try {
                    videoRef.current.currentTime = nextStart + local;
                } catch {
                    /* ignore */
                }
            }
        },
        [clipElapsed],
    );

    const handleTrimCommit = useCallback((rowId: string, nextStart: number, nextEnd: number) => {
        const snap = trimOriginSnapshotRef.current;
        trimOriginSnapshotRef.current = null;
        if (snap) {
            setPast((h) => [...h.slice(-(MAX_HISTORY - 1)), snap]);
            setFuture([]);
        }
        setClips((prev) =>
            prev.map((c) => (c.rowId === rowId ? { ...c, trimStart: nextStart, trimEnd: nextEnd } : c)),
        );
    }, []);

    const handleStepFrame = useCallback(
        (deltaSec: number) => {
            if (!activeClips.length) return;
            setPlaying(false);
            const nextGlobal = Math.max(0, Math.min(displayTimeline.total, displayPlayTime + deltaSec));
            let found = 0;
            for (let i = 0; i < displayTimeline.starts.length; i += 1) {
                if (nextGlobal >= displayTimeline.starts[i]) found = i;
            }
            const target = activeClips[found];
            const localT = Math.max(0, Math.min(clipDuration(target) - 0.04, nextGlobal - displayTimeline.starts[found]));
            setActiveIdx(found);
            setClipElapsed(localT);
            if (found === safeIdx && target.kind === "video" && videoRef.current) {
                try {
                    videoRef.current.currentTime = target.trimStart + localT * clipSpeed(target);
                } catch {
                    /* ignore */
                }
            }
        },
        [activeClips, displayPlayTime, displayTimeline, safeIdx],
    );

    const handleMarkIn = useCallback(() => {
        if (!currentClip || currentClip.kind !== "video") return;
        const spd = clipSpeed(currentClip);
        const nextStart = Math.max(0, Math.min(currentClip.trimEnd - MIN_CLIP_DUR * spd, currentClip.trimStart + clipElapsed * spd));
        if (Math.abs(nextStart - currentClip.trimStart) < 0.02) return;
        commitClips((prev) => prev.map((c) => (c.rowId === currentClip.rowId ? { ...c, trimStart: nextStart } : c)));
        setClipElapsed(0);
    }, [currentClip, clipElapsed, commitClips]);

    const handleMarkOut = useCallback(() => {
        if (!currentClip || currentClip.kind !== "video") return;
        const spd = clipSpeed(currentClip);
        const nextEnd = Math.min(currentClip.sourceDurationSec, Math.max(currentClip.trimStart + MIN_CLIP_DUR * spd, currentClip.trimStart + clipElapsed * spd));
        if (Math.abs(nextEnd - currentClip.trimEnd) < 0.02) return;
        commitClips((prev) => prev.map((c) => (c.rowId === currentClip.rowId ? { ...c, trimEnd: nextEnd } : c)));
        setClipElapsed(Math.max(0, (nextEnd - currentClip.trimStart) / spd - 0.04));
    }, [currentClip, clipElapsed, commitClips]);

    const handleToggleFullscreen = useCallback(() => {
        const el = monitorCardRef.current;
        if (!el) return;
        if (document.fullscreenElement === el) {
            void document.exitFullscreen().catch(() => {});
        } else {
            void el.requestFullscreen?.().catch(() => {});
        }
    }, []);

    // 轻剪映快捷键（输入焦点在文本框时不触发）
    useEffect(() => {
        if (!open) return;
        const onKeyDown = (e: KeyboardEvent) => {
            const el = e.target as HTMLElement | null;
            const tag = el?.tagName?.toLowerCase();
            if (tag === "input" || tag === "textarea" || el?.isContentEditable) return;

            if (e.code === "Space") {
                e.preventDefault();
                if (activeClips.length) setPlaying((v) => !v);
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
                e.preventDefault();
                if (e.shiftKey) handleRedo();
                else handleUndo();
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
                e.preventDefault();
                handleRedo();
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
                e.preventDefault();
                handleSplit();
            } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "s") {
                e.preventDefault();
                handleSplit();
            } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "i") {
                e.preventDefault();
                handleMarkIn();
            } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "o") {
                e.preventDefault();
                handleMarkOut();
            } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "ArrowLeft") {
                e.preventDefault();
                handleStepFrame(-0.1);
            } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "ArrowRight") {
                e.preventDefault();
                handleStepFrame(0.1);
            } else if (e.key === "Delete" || e.key === "Backspace") {
                e.preventDefault();
                handleDelete();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, activeClips.length, handleUndo, handleRedo, handleSplit, handleDelete, handleMarkIn, handleMarkOut, handleStepFrame]);

    const scrubDisplayTo = (ratio01: number) => {
        if (!activeClips.length) return;
        const t = Math.max(0, Math.min(displayTimeline.total, ratio01 * displayTimeline.total));
        let found = 0;
        for (let i = 0; i < displayTimeline.starts.length; i += 1) {
            if (t >= displayTimeline.starts[i]) found = i;
        }
        const targetClip = activeClips[found];
        const localT = Math.max(0, Math.min(clipDuration(targetClip) - 0.04, t - displayTimeline.starts[found]));
        setActiveIdx(found);
        setClipElapsed(localT);
        if (found === safeIdx && targetClip.kind === "video" && videoRef.current) {
            try {
                videoRef.current.currentTime = targetClip.trimStart + localT;
            } catch {
                /* ignore */
            }
        }
    };

    const addCanvasVideo = (n: CanvasNodeData) => {
        const url = n.metadata?.content;
        if (!url) return;
        const fsId = extractFsNodeId(url, n.metadata?.storageKey || n.id);
        const dur = n.metadata?.durationMs ? Math.max(1, n.metadata.durationMs / 1000) : Number(n.metadata?.seconds) || 5;
        commitClips((prev) => [
            ...prev,
            {
                rowId: `extra-${n.id}-${nanoid(4)}`,
                shotNumber: n.title?.slice(0, 8) || `V${prev.length + 1}`,
                kind: "video",
                mediaNodeId: fsId,
                videoUrl: url,
                storageKey: n.metadata?.storageKey,
                sourceDurationSec: dur,
                trimStart: 0,
                trimEnd: dur,
                subtitle: "",
                transitionAfter: globalTransition,
                cropX: 0.5,
                cropY: 0.5,
                mute: false,
                enabled: true,
            },
        ]);
    };

    const handleUploadMusic = async (file: File) => {
        if (file.size > 40 * 1024 * 1024) {
            message.warning("音频文件不能超过 40MB");
            return;
        }
        setMusicUploading(true);
        try {
            const newId = `bgm-${nanoid(10)}`;
            await apiPutRaw(`/api/fs/raw/${encodeURIComponent(newId)}`, file, file.type || "audio/mpeg", file.name);
            setMusicNodeId(newId);
            setMusicTitle(file.name.replace(/\.[^.]+$/, ""));
            setMusicUrl(`/api/fs/raw/${encodeURIComponent(newId)}`);
            message.success("已添加背景配乐");
        } catch (err) {
            message.error(err instanceof Error ? err.message : "上传配乐失败");
        } finally {
            setMusicUploading(false);
        }
    };

    const handleSelectMusic = (a: ShortFilmAudioItem) => {
        setMusicNodeId(a.id);
        setMusicTitle(a.title);
        setMusicUrl(a.url || `/api/fs/raw/${encodeURIComponent(a.id)}`);
    };

    const handleClearMusic = () => {
        setMusicNodeId("");
        setMusicTitle("");
        setMusicUrl("");
    };

    // 舞台拖拽取景
    const targetAspect = RATIO_VALUE[ratio];
    const fittedStageStyle: React.CSSProperties = useMemo(() => {
        if (stageAvail.w > 0 && stageAvail.h > 0) {
            const fitW = stageAvail.w / stageAvail.h > targetAspect ? stageAvail.h * targetAspect : stageAvail.w;
            const fitH = fitW / targetAspect;
            return {
                width: `${Math.floor(fitW)}px`,
                height: `${Math.floor(fitH)}px`,
                borderRadius: 0,
                backgroundColor: "#050507",
                touchAction: "none",
            };
        }
        return {
            aspectRatio: `${targetAspect}`,
            height: "100%",
            maxWidth: "100%",
            maxHeight: "100%",
            borderRadius: 0,
            backgroundColor: "#050507",
            touchAction: "none",
        };
    }, [stageAvail.w, stageAvail.h, targetAspect]);
    const canPanX = naturalAspect > targetAspect * 1.02;
    const canPanY = naturalAspect < targetAspect * 0.98;
    const canPan = Boolean(currentClip && (canPanX || canPanY));

    const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!currentClip || !canPan) return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        cropDragRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originX: currentClip.cropX,
            originY: currentClip.cropY,
            rowId: currentClip.rowId,
        };
        setDraggingCrop(true);
    };

    const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const drag = cropDragRef.current;
        const box = stageBoxRef.current;
        if (!drag || !box || drag.pointerId !== e.pointerId) return;
        const rect = box.getBoundingClientRect();
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        const patch: Partial<TimelineClip> = {};
        if (canPanX) {
            const overflowW = Math.max(24, rect.height * naturalAspect - rect.width);
            patch.cropX = clamp01(drag.originX - dx / overflowW);
        }
        if (canPanY) {
            const overflowH = Math.max(24, rect.width / naturalAspect - rect.height);
            patch.cropY = clamp01(drag.originY - dy / overflowH);
        }
        updateClip(drag.rowId, patch);
    };

    const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
        if (cropDragRef.current?.pointerId !== e.pointerId) return;
        try {
            e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
            /* ignore */
        }
        cropDragRef.current = null;
        setDraggingCrop(false);
    };

    const handleExport = async () => {
        if (!activeClips.length) {
            message.warning("请至少保留一个片段");
            return;
        }
        const items: FilmExportShot[] = activeClips.map((c, idx) => ({
            nodeId: c.mediaNodeId || "",
            kind: c.kind,
            seconds: clipDuration(c),
            trimStart: c.kind === "video" ? c.trimStart : undefined,
            trimEnd: c.kind === "video" ? c.trimEnd : undefined,
            speed: c.kind === "video" ? clipSpeed(c) : undefined,
            motion: "in",
            transition: idx < activeClips.length - 1 ? c.transitionAfter : "none",
            subtitle: burnSubtitles ? c.subtitle : "",
            cropX: c.cropX,
            cropY: c.cropY,
            mute: c.mute,
        }));
        if (items.some((i) => !i.nodeId)) {
            message.error("存在未落盘的素材节点，无法合成");
            return;
        }
        exportAbortRef.current?.abort();
        const controller = new AbortController();
        exportAbortRef.current = controller;
        setExporting(true);
        setExportNote("提交合成任务…");
        try {
            const { taskId } = await submitFilmExportTask(
                {
                    images: items,
                    canvasProjectId: projectId,
                    ratio,
                    transition: globalTransition,
                    subtitleStyle: { size: subtitleSize, stroke: 4, color: "#ffffff", position: subtitlePos },
                    musicNodeId: musicNodeId || undefined,
                    keepAudio,
                    videoVolume,
                    musicVolume,
                    title: title.trim() || "分镜成片",
                },
                controller.signal,
            );
            setExportNote("合成视频与音轨…");
            const result = await awaitMediaTask<{ serverMedia?: ServerPersistedMedia }>(taskId, { signal: controller.signal });
            if (result.serverMedia) {
                onComposed(result.serverMedia, title.trim() || "分镜成片");
                message.success("已合成短片");
                if (!inline) onClose();
            } else {
                message.error("合成完成但未返回视频文件");
            }
        } catch (err) {
            if (controller.signal.aborted) {
                message.info("已取消合成");
                return;
            }
            message.error(err instanceof Error ? err.message : "合成失败");
        } finally {
            if (exportAbortRef.current === controller) {
                exportAbortRef.current = null;
                setExporting(false);
                setExportNote("");
            }
        }
    };

    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#eceef2";
    const wrappedSub = burnSubtitles && currentClip?.subtitle ? wrapSubtitleBalanced(currentClip.subtitle, ratio) : "";
    const subPosStyle: React.CSSProperties =
        subtitlePos === "top"
            ? { top: "7%" }
            : subtitlePos === "center"
              ? { top: "50%", transform: "translateY(-50%)" }
              : { bottom: "7%" };
    const subFontPx = Math.max(9, Math.round(subtitleSize * (ratio === "9:16" ? 0.28 : ratio === "1:1" ? 0.34 : 0.4)));
    const isReframed = currentClip && (Math.abs(currentClip.cropX - 0.5) > 0.01 || Math.abs(currentClip.cropY - 0.5) > 0.01);

    const innerBody = (
        <div className="flex h-full min-h-0 flex-col gap-3" data-canvas-no-zoom style={{ color: p.text }}>
            {musicUrl ? <audio ref={bgmRef} src={musicUrl} loop preload="auto" className="hidden" /> : null}

            {/* 顶栏（右侧整合导出记录 + 合成成片，释放底部空间） */}
            <div className="flex shrink-0 items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: subtleBtnBg, color: p.text }}>
                        <Film className="size-4" />
                    </span>
                    <span className="text-[15px] font-semibold">合成短片</span>
                    <span
                        className="rounded-md px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums"
                        style={{ backgroundColor: panelBg, color: p.muted }}
                    >
                        {videoCount > 0 ? `${videoCount} 视频` : ""}
                        {videoCount > 0 && imageCount > 0 ? " · " : ""}
                        {imageCount > 0 ? `${imageCount} 图片` : ""}
                        {activeClips.length > 0 ? ` · ${exportWindows.total.toFixed(1)}s · ${ratio}` : ""}
                    </span>
                    {exporting ? (
                        <span className="inline-flex items-center gap-1.5 text-[11.5px]" style={{ color: p.muted }}>
                            <LoaderCircle className="size-3 animate-spin" />
                            {exportNote || "合成中…"}
                        </span>
                    ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2.5">
                    {inline && headerExtra ? headerExtra : null}
                    <Button
                        type="primary"
                        size="small"
                        autoInsertSpace={false}
                        loading={exporting}
                        disabled={!activeClips.length}
                        onClick={() => void handleExport()}
                        className="!h-7 !px-3.5 !text-xs !font-medium"
                    >
                        合成成片
                    </Button>
                    {!inline ? (
                        <>
                            <span className="h-4 w-px" style={{ backgroundColor: p.divider }} />
                            <button
                                type="button"
                                aria-label="关闭"
                                onClick={() => {
                                    if (exporting) exportAbortRef.current?.abort();
                                    setPlaying(false);
                                    onClose();
                                }}
                                className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                                style={{ color: p.muted }}
                            >
                                <X className="size-4" />
                            </button>
                        </>
                    ) : null}
                </div>
            </div>

            {/* 主体双栏（2K 下右侧锁定专业栏宽 340–360px，把宽幅全让给左侧监看器） */}
            <div className={`grid min-h-0 gap-4 overflow-hidden md:grid-cols-[1fr_340px] xl:grid-cols-[1fr_360px] ${inline ? "flex-1" : "md:h-[min(420px,calc(100vh-300px))]"}`}>
                {/* 左：影院级一体监看器（真比例画布 + 细长进度条 + 对称三段播控栏） */}
                <div
                    ref={monitorCardRef}
                    className="group/monitor flex min-h-0 flex-col overflow-hidden"
                    style={{
                        borderRadius: 12,
                        backgroundColor: "#0a0a0d",
                        border: `1px solid ${isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.12)"}`,
                    }}
                >
                    {/* 上：纯净暗场监看舞台 */}
                    <div
                        ref={stageViewportRef}
                        className="relative flex min-h-[200px] flex-1 items-center justify-center overflow-hidden px-4 pb-3 pt-7"
                        style={{
                            backgroundImage: "radial-gradient(circle at 50% 48%, rgba(255,255,255,0.03) 0%, transparent 72%)",
                        }}
                    >
                        {/* 左上角暗场规格参数（浮在画布外，不挡画面） */}
                        <div className="pointer-events-none absolute left-3 top-2 flex items-center gap-2 font-mono text-[10px] tracking-tight text-white/40">
                            <span>{ratio === "9:16" ? "720×1280" : ratio === "1:1" ? "960×960" : "1280×720"}</span>
                            <span className="opacity-50">·</span>
                            <span>{ratio}</span>
                        </div>

                        {/* 右上角轻量镜头指示（默认极克制，悬停/已偏移时显示） */}
                        {currentClip ? (
                            <div className="absolute right-3 top-2 z-10 flex items-center gap-1.5">
                                {isReframed ? (
                                    <button
                                        type="button"
                                        onClick={() => updateClip(currentClip.rowId, { cropX: 0.5, cropY: 0.5 })}
                                        className="inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1.5 text-[10px] font-medium text-white/85 transition hover:text-white"
                                        style={{ backgroundColor: "rgba(255,255,255,0.12)" }}
                                    >
                                        <RotateCcw className="size-2.5" />
                                        <span>居中</span>
                                    </button>
                                ) : canPan ? (
                                    <span className="pointer-events-none inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] text-white/45 opacity-0 transition group-hover/monitor:opacity-100">
                                        <Move className="size-2.5" />
                                        <span>拖动取景</span>
                                    </span>
                                ) : null}
                                <span className="pointer-events-none rounded px-1.5 py-0.5 font-mono text-[10px] text-white/45">
                                    {currentClip.shotNumber}
                                </span>
                            </div>
                        ) : null}

                        <div
                            ref={stageBoxRef}
                            onPointerDown={handleStagePointerDown}
                            onPointerMove={handleStagePointerMove}
                            onPointerUp={handleStagePointerUp}
                            onPointerCancel={handleStagePointerUp}
                            onDoubleClick={() => currentClip && updateClip(currentClip.rowId, { cropX: 0.5, cropY: 0.5 })}
                            className={`relative shrink-0 overflow-hidden shadow-[0_12px_40px_rgba(0,0,0,0.55)] ${
                                canPan ? (draggingCrop ? "cursor-grabbing" : "cursor-grab") : "cursor-default"
                            }`}
                            style={fittedStageStyle}
                        >
                            {currentClip ? (
                                currentClip.kind === "video" && currentClip.videoUrl ? (
                                    <video
                                        key={currentClip.videoUrl}
                                        ref={videoRef}
                                        src={currentClip.videoUrl}
                                        playsInline
                                        draggable={false}
                                        muted={muted || !keepAudio || currentClip.mute}
                                        onLoadedMetadata={(e) => {
                                            const v = e.currentTarget;
                                            if (v.videoWidth && v.videoHeight) setNaturalAspect(v.videoWidth / v.videoHeight);
                                            if (Number.isFinite(v.duration) && v.duration > 0.3) {
                                                setClips((prev) =>
                                                    prev.map((c) => {
                                                        if (c.videoUrl !== currentClip.videoUrl) return c;
                                                        const wasFull = c.trimEnd >= c.sourceDurationSec - 0.08;
                                                        return {
                                                            ...c,
                                                            sourceDurationSec: v.duration,
                                                            trimEnd: wasFull ? v.duration : Math.min(v.duration, c.trimEnd),
                                                        };
                                                    }),
                                                );
                                            }
                                            try {
                                                v.playbackRate = clipSpeed(currentClip);
                                                v.currentTime = Math.max(
                                                    currentClip.trimStart,
                                                    Math.min(currentClip.trimEnd - 0.04, currentClip.trimStart + clipElapsed * clipSpeed(currentClip)),
                                                );
                                            } catch {
                                                /* ignore */
                                            }
                                        }}
                                        onEnded={() => {
                                            if (safeIdx < activeClips.length - 1) {
                                                setActiveIdx(safeIdx + 1);
                                                setClipElapsed(0);
                                            } else if (loopPlayback) {
                                                setActiveIdx(0);
                                                setClipElapsed(0);
                                            } else {
                                                setPlaying(false);
                                                setActiveIdx(0);
                                                setClipElapsed(0);
                                            }
                                        }}
                                        className="pointer-events-none size-full select-none object-cover"
                                        style={{ objectPosition: `${currentClip.cropX * 100}% ${currentClip.cropY * 100}%` }}
                                    />
                                ) : currentClip.frameUrl ? (
                                    <img
                                        src={thumbnailUrl(currentClip.frameUrl)}
                                        alt={currentClip.shotNumber}
                                        draggable={false}
                                        onLoad={(e) => {
                                            const im = e.currentTarget;
                                            if (im.naturalWidth && im.naturalHeight) setNaturalAspect(im.naturalWidth / im.naturalHeight);
                                        }}
                                        className="pointer-events-none size-full select-none object-cover"
                                        style={{ objectPosition: `${currentClip.cropX * 100}% ${currentClip.cropY * 100}%` }}
                                    />
                                ) : null
                            ) : (
                                <div className="flex size-full items-center justify-center text-xs text-white/35">暂无镜头</div>
                            )}

                            {draggingCrop ? (
                                <div className="pointer-events-none absolute inset-0">
                                    <div className="absolute inset-y-0 left-1/3 w-px bg-white/35" />
                                    <div className="absolute inset-y-0 left-2/3 w-px bg-white/35" />
                                    <div className="absolute inset-x-0 top-1/3 h-px bg-white/35" />
                                    <div className="absolute inset-x-0 top-2/3 h-px bg-white/35" />
                                </div>
                            ) : null}

                            {/* 实时转场过渡层（fade / slide / wipe，500ms） */}
                            {transPreview ? (
                                <div
                                    key={transPreview.id}
                                    className="pointer-events-none absolute inset-0 z-[15] overflow-hidden"
                                    style={{
                                        transition: "opacity 500ms ease-out, transform 500ms ease-out, clip-path 500ms ease-out",
                                        opacity: transPreview.type === "fade" ? (transPreview.phase === "end" ? 0 : 1) : 1,
                                        transform: transPreview.type === "slide" ? (transPreview.phase === "end" ? "translateX(-100%)" : "translateX(0)") : "none",
                                        clipPath: transPreview.type === "wipe" ? (transPreview.phase === "end" ? "inset(0 0 0 100%)" : "inset(0 0 0 0)") : undefined,
                                    }}
                                >
                                    {transPreview.kind === "image" ? (
                                        <img
                                            src={thumbnailUrl(transPreview.url)}
                                            alt=""
                                            draggable={false}
                                            className="size-full object-cover"
                                            style={{ objectPosition: `${transPreview.cropX * 100}% ${transPreview.cropY * 100}%` }}
                                        />
                                    ) : (
                                        <video
                                            src={transPreview.url}
                                            muted
                                            playsInline
                                            className="size-full object-cover"
                                            style={{ objectPosition: `${transPreview.cropX * 100}% ${transPreview.cropY * 100}%` }}
                                        />
                                    )}
                                </div>
                            ) : null}

                            {wrappedSub ? (
                                <div
                                    className="pointer-events-none absolute inset-x-[4%] text-center font-semibold leading-[1.35] text-white"
                                    style={{
                                        ...subPosStyle,
                                        fontSize: `${subFontPx}px`,
                                        whiteSpace: "pre-line",
                                        textShadow: "0 1px 4px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.95)",
                                    }}
                                >
                                    {wrappedSub}
                                </div>
                            ) : null}
                        </div>
                    </div>

                    {/* 中：通栏细长进度条（带圆点滑块与镜头刻度） */}
                    <div
                        role="slider"
                        aria-label="播放进度"
                        aria-valuemin={0}
                        aria-valuemax={Math.round(displayTimeline.total)}
                        aria-valuenow={Math.round(displayPlayTime)}
                        onPointerDown={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            scrubDisplayTo((e.clientX - rect.left) / Math.max(1, rect.width));
                            const move = (ev: PointerEvent) => scrubDisplayTo((ev.clientX - rect.left) / Math.max(1, rect.width));
                            const up = () => {
                                window.removeEventListener("pointermove", move);
                                window.removeEventListener("pointerup", up);
                            };
                            window.addEventListener("pointermove", move);
                            window.addEventListener("pointerup", up);
                        }}
                        className="group/scrub relative flex h-4 shrink-0 cursor-pointer items-center px-3"
                        style={{
                            backgroundColor: isDark ? "#121216" : "#f5f6f8",
                            borderTop: `1px solid ${isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.07)"}`,
                        }}
                    >
                        <div
                            className="relative h-[2.5px] w-full rounded-full transition-[height] group-hover/scrub:h-[3.5px]"
                            style={{ backgroundColor: isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)" }}
                        >
                            <div
                                className="h-full rounded-full"
                                style={{
                                    width: `${Math.max(0, Math.min(100, (displayPlayTime / Math.max(0.1, displayTimeline.total)) * 100))}%`,
                                    backgroundColor: isDark ? "#fafafa" : "#18181b",
                                }}
                            />
                            {displayTimeline.starts.slice(1).map((st, i) => (
                                <span
                                    key={i}
                                    className="pointer-events-none absolute inset-y-0 w-px"
                                    style={{
                                        left: `${(st / Math.max(0.1, displayTimeline.total)) * 100}%`,
                                        backgroundColor: isDark ? "#121216" : "#f5f6f8",
                                    }}
                                />
                            ))}
                            <span
                                className="pointer-events-none absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full transition-transform group-hover/scrub:scale-125"
                                style={{
                                    left: `${Math.max(0, Math.min(100, (displayPlayTime / Math.max(0.1, displayTimeline.total)) * 100))}%`,
                                    backgroundColor: isDark ? "#fafafa" : "#18181b",
                                    boxShadow: isDark ? "0 0 0 2px rgba(18,18,22,0.9)" : "0 0 0 2px rgba(245,246,248,0.95)",
                                }}
                            />
                        </div>
                    </div>

                    {/* 下：经典三段式对称播控栏（完整适配深浅色，主播放键显式配色防白底白字） */}
                    <div
                        className="grid h-[48px] shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 px-3.5"
                        style={{
                            backgroundColor: isDark ? "#121216" : "#f5f6f8",
                            color: isDark ? "#e4e4e7" : "#27272a",
                        }}
                    >
                        {/* 左：等宽时间码 */}
                        <div className="flex min-w-0 items-baseline gap-1 font-mono tabular-nums">
                            <span className="text-[12.5px] font-medium" style={{ color: isDark ? "#fafafa" : "#18181b" }}>
                                {formatTime(displayPlayTime)}
                            </span>
                            <span className="text-[10.5px]" style={{ color: isDark ? "rgba(255,255,255,0.32)" : "rgba(0,0,0,0.28)" }}>
                                /
                            </span>
                            <span className="text-[11px]" style={{ color: isDark ? "rgba(255,255,255,0.46)" : "rgba(0,0,0,0.48)" }}>
                                {formatTime(displayTimeline.total)}
                            </span>
                        </div>

                        {/* 中：对称播控簇（[ |◀ ‹ ▶ › ▶| ]） */}
                        <div className="flex items-center gap-1">
                            <Tooltip title="设为入点 (I)">
                                <button
                                    type="button"
                                    aria-label="设为入点"
                                    disabled={!currentClip || currentClip.kind !== "video"}
                                    onClick={handleMarkIn}
                                    className="grid size-6 cursor-pointer place-items-center rounded-md font-mono text-[13px] transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-25 dark:hover:bg-white/10"
                                    style={{ color: isDark ? "rgba(255,255,255,0.58)" : "rgba(0,0,0,0.55)" }}
                                >
                                    [
                                </button>
                            </Tooltip>
                            <Tooltip title="上一段">
                                <button
                                    type="button"
                                    aria-label="上一段"
                                    disabled={safeIdx <= 0}
                                    onClick={() => {
                                        setActiveIdx(Math.max(0, safeIdx - 1));
                                        setClipElapsed(0);
                                    }}
                                    className="grid size-7 cursor-pointer place-items-center rounded-md transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-25 dark:hover:bg-white/10"
                                    style={{ color: isDark ? "rgba(255,255,255,0.72)" : "rgba(0,0,0,0.68)" }}
                                >
                                    <SkipBack className="size-3.5" />
                                </button>
                            </Tooltip>
                            <Tooltip title="后退 0.1s (←)">
                                <button
                                    type="button"
                                    aria-label="后退 0.1s"
                                    disabled={!activeClips.length}
                                    onClick={() => handleStepFrame(-0.1)}
                                    className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/[0.06] disabled:opacity-25 dark:hover:bg-white/10"
                                    style={{ color: isDark ? "rgba(255,255,255,0.65)" : "rgba(0,0,0,0.6)" }}
                                >
                                    <ChevronLeft className="size-4" />
                                </button>
                            </Tooltip>
                            <button
                                type="button"
                                aria-label={playing ? "暂停" : "播放"}
                                disabled={!activeClips.length}
                                onClick={() => setPlaying((v) => !v)}
                                className="mx-1 grid size-9 cursor-pointer place-items-center rounded-full shadow-sm transition hover:scale-[1.04] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-35"
                                style={{
                                    backgroundColor: isDark ? "#fafafa" : "#18181b",
                                    color: isDark ? "#0e0e12" : "#ffffff",
                                }}
                            >
                                {playing ? (
                                    <Pause
                                        className="size-4"
                                        stroke="none"
                                        fill={isDark ? "#0e0e12" : "#ffffff"}
                                    />
                                ) : (
                                    <Play
                                        className="ml-0.5 size-4"
                                        stroke="none"
                                        fill={isDark ? "#0e0e12" : "#ffffff"}
                                    />
                                )}
                            </button>
                            <Tooltip title="前进 0.1s (→)">
                                <button
                                    type="button"
                                    aria-label="前进 0.1s"
                                    disabled={!activeClips.length}
                                    onClick={() => handleStepFrame(0.1)}
                                    className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/[0.06] disabled:opacity-25 dark:hover:bg-white/10"
                                    style={{ color: isDark ? "rgba(255,255,255,0.65)" : "rgba(0,0,0,0.6)" }}
                                >
                                    <ChevronRight className="size-4" />
                                </button>
                            </Tooltip>
                            <Tooltip title="下一段">
                                <button
                                    type="button"
                                    aria-label="下一段"
                                    disabled={safeIdx >= activeClips.length - 1}
                                    onClick={() => {
                                        setActiveIdx(Math.min(activeClips.length - 1, safeIdx + 1));
                                        setClipElapsed(0);
                                    }}
                                    className="grid size-7 cursor-pointer place-items-center rounded-md transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-25 dark:hover:bg-white/10"
                                    style={{ color: isDark ? "rgba(255,255,255,0.72)" : "rgba(0,0,0,0.68)" }}
                                >
                                    <SkipForward className="size-3.5" />
                                </button>
                            </Tooltip>
                            <Tooltip title="设为出点 (O)">
                                <button
                                    type="button"
                                    aria-label="设为出点"
                                    disabled={!currentClip || currentClip.kind !== "video"}
                                    onClick={handleMarkOut}
                                    className="grid size-6 cursor-pointer place-items-center rounded-md font-mono text-[13px] transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-25 dark:hover:bg-white/10"
                                    style={{ color: isDark ? "rgba(255,255,255,0.58)" : "rgba(0,0,0,0.55)" }}
                                >
                                    ]
                                </button>
                            </Tooltip>
                        </div>

                        {/* 右：循环 / 静音 / 全屏 */}
                        <div className="flex items-center justify-end gap-0.5">
                            <Tooltip title={loopPlayback ? "关闭循环" : "循环播放"}>
                                <button
                                    type="button"
                                    aria-label="循环播放"
                                    onClick={() => setLoopPlayback((v) => !v)}
                                    className="grid size-7 cursor-pointer place-items-center rounded-md transition hover:bg-black/[0.06] dark:hover:bg-white/10"
                                    style={{
                                        color: loopPlayback
                                            ? isDark
                                                ? "#fafafa"
                                                : "#18181b"
                                            : isDark
                                              ? "rgba(255,255,255,0.45)"
                                              : "rgba(0,0,0,0.42)",
                                    }}
                                >
                                    <Repeat className="size-3.5" />
                                </button>
                            </Tooltip>
                            <Tooltip title={muted || !keepAudio ? "取消静音" : "静音"}>
                                <button
                                    type="button"
                                    aria-label="静音切换"
                                    onClick={() => setMuted((v) => !v)}
                                    className="grid size-7 cursor-pointer place-items-center rounded-md transition hover:bg-black/[0.06] dark:hover:bg-white/10"
                                    style={{
                                        color:
                                            muted || !keepAudio
                                                ? isDark
                                                    ? "rgba(255,255,255,0.34)"
                                                    : "rgba(0,0,0,0.3)"
                                                : isDark
                                                  ? "rgba(255,255,255,0.74)"
                                                  : "rgba(0,0,0,0.7)",
                                    }}
                                >
                                    {muted || !keepAudio ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                                </button>
                            </Tooltip>
                            <Tooltip title={isFullscreen ? "退出全屏" : "全屏预览"}>
                                <button
                                    type="button"
                                    aria-label="全屏预览"
                                    onClick={handleToggleFullscreen}
                                    className="grid size-7 cursor-pointer place-items-center rounded-md transition hover:bg-black/[0.06] dark:hover:bg-white/10"
                                    style={{ color: isDark ? "rgba(255,255,255,0.65)" : "rgba(0,0,0,0.6)" }}
                                >
                                    {isFullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                                </button>
                            </Tooltip>
                        </div>
                    </div>
                </div>

                {/* 右：极简双页签属性栏（全局 | 当前片段） */}
                <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
                    <SettingsSegmented<InspectorTab>
                        value={inspectorTab}
                        onChange={setInspectorTab}
                        items={[
                            { key: "global", label: "全局设置" },
                            { key: "clip", label: currentClip ? `当前 ${currentClip.shotNumber}` : "当前片段" },
                        ]}
                    />

                    <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5 pb-1">
                        {inspectorTab === "global" ? (
                            <>
                                <SettingsSection title="成片名称">
                                    <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="分镜成片" />
                                </SettingsSection>

                                <SettingsSection title="画幅">
                                    <div className="grid grid-cols-3 gap-[5px]">
                                        {RATIO_OPTIONS.map((opt) => (
                                            <SettingsAspectTile
                                                key={opt.value}
                                                selected={ratio === opt.value}
                                                label={opt.label}
                                                ratioWidth={opt.w}
                                                ratioHeight={opt.h}
                                                compact
                                                onClick={() => setRatio(opt.value)}
                                            />
                                        ))}
                                    </div>
                                </SettingsSection>

                                <SettingsSection title="默认转场">
                                    <div className="grid grid-cols-4 gap-[5px]">
                                        {TRANSITION_OPTIONS.map((opt) => (
                                            <SettingsOptionTile
                                                key={opt.value}
                                                selected={globalTransition === opt.value}
                                                onClick={() => {
                                                    setGlobalTransition(opt.value);
                                                    commitClips((prev) => prev.map((c) => ({ ...c, transitionAfter: opt.value })));
                                                }}
                                                className="!h-8 !px-0 !text-[11.5px]"
                                            >
                                                {opt.label}
                                            </SettingsOptionTile>
                                        ))}
                                    </div>
                                </SettingsSection>

                                <div className="space-y-2 rounded-[12px] p-3" style={{ backgroundColor: panelBg }}>
                                    <div className="flex items-center justify-between text-xs">
                                        <span className="inline-flex items-center gap-1.5" style={{ color: p.text }}>
                                            <Subtitles className="size-3.5 opacity-70" />
                                            <span>台词字幕</span>
                                        </span>
                                        <Switch size="small" checked={burnSubtitles} onChange={setBurnSubtitles} />
                                    </div>
                                    {burnSubtitles ? (
                                        <div className="grid grid-cols-2 gap-2 pt-0.5">
                                            <SlidingTabs
                                                size="sm"
                                                fullWidth
                                                value={String(subtitleSize)}
                                                onChange={(v) => setSubtitleSize(Number(v) as SubtitleSize)}
                                                items={[
                                                    { key: "24", label: "小" },
                                                    { key: "32", label: "中" },
                                                    { key: "40", label: "大" },
                                                ]}
                                            />
                                            <SlidingTabs
                                                size="sm"
                                                fullWidth
                                                value={subtitlePos}
                                                onChange={(v) => setSubtitlePos(v as SubtitlePos)}
                                                items={[
                                                    { key: "top", label: "上" },
                                                    { key: "center", label: "中" },
                                                    { key: "bottom", label: "下" },
                                                ]}
                                            />
                                        </div>
                                    ) : null}
                                </div>

                                <div className="space-y-2.5 rounded-[12px] p-3" style={{ backgroundColor: panelBg }}>
                                    <div className="flex items-center justify-between text-xs">
                                        <span className="inline-flex items-center gap-1.5" style={{ color: p.text }}>
                                            <Volume2 className="size-3.5 opacity-70" />
                                            <span>视频原声</span>
                                        </span>
                                        <Switch size="small" checked={keepAudio} onChange={setKeepAudio} />
                                    </div>
                                    {keepAudio ? (
                                        <div className="flex items-center gap-2">
                                            <Slider
                                                min={0}
                                                max={100}
                                                value={Math.round(videoVolume * 100)}
                                                onChange={(v) => setVideoVolume(v / 100)}
                                                className="!my-0 flex-1"
                                            />
                                            <span className="w-8 text-right font-mono text-[10.5px] tabular-nums" style={{ color: p.muted }}>
                                                {Math.round(videoVolume * 100)}%
                                            </span>
                                        </div>
                                    ) : null}

                                    {musicNodeId ? (
                                        <div className="space-y-1.5 border-t pt-2" style={{ borderColor: p.divider }}>
                                            <div className="flex items-center justify-between text-xs">
                                                <span className="inline-flex min-w-0 items-center gap-1.5" style={{ color: p.text }}>
                                                    <Music2 className="size-3.5 shrink-0 opacity-70" />
                                                    <span className="truncate">{musicTitle || "配乐音量"}</span>
                                                </span>
                                                <button
                                                    type="button"
                                                    onClick={handleClearMusic}
                                                    className="cursor-pointer text-[11px] opacity-60 hover:opacity-100"
                                                    style={{ color: p.muted }}
                                                >
                                                    移除
                                                </button>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <Slider
                                                    min={0}
                                                    max={100}
                                                    value={Math.round(musicVolume * 100)}
                                                    onChange={(v) => setMusicVolume(v / 100)}
                                                    className="!my-0 flex-1"
                                                />
                                                <span className="w-8 text-right font-mono text-[10.5px] tabular-nums" style={{ color: p.muted }}>
                                                    {Math.round(musicVolume * 100)}%
                                                </span>
                                            </div>
                                        </div>
                                    ) : null}
                                </div>
                            </>
                        ) : currentClip ? (
                            <>
                                <SettingsSection title="本段字幕">
                                    <Input.TextArea
                                        rows={3}
                                        value={currentClip.subtitle}
                                        onChange={(e) => updateClip(currentClip.rowId, { subtitle: e.target.value })}
                                        placeholder="输入字幕（留空不显示）"
                                        style={{ resize: "none" }}
                                    />
                                </SettingsSection>

                                <div className="space-y-2 rounded-[12px] p-3" style={{ backgroundColor: panelBg }}>
                                    <div className="flex items-center justify-between text-xs">
                                        <span style={{ color: p.text }}>入出点区间</span>
                                        <span className="font-mono text-[10.5px] tabular-nums" style={{ color: p.muted }}>
                                            {currentClip.kind === "video"
                                                ? `${currentClip.trimStart.toFixed(1)}s – ${currentClip.trimEnd.toFixed(1)}s（${currentClipDur.toFixed(1)}s）`
                                                : `${currentClipDur.toFixed(1)}s`}
                                        </span>
                                    </div>
                                    {currentClip.kind === "image" ? (
                                        <Slider
                                            min={0.5}
                                            max={MAX_IMAGE_DUR}
                                            step={0.5}
                                            value={currentClipDur}
                                            onChange={(v) => updateClip(currentClip.rowId, { trimStart: 0, trimEnd: v })}
                                            className="!my-1"
                                        />
                                    ) : (
                                        <div className="flex items-center gap-1.5">
                                            <Button
                                                size="small"
                                                autoInsertSpace={false}
                                                disabled={currentClip.trimStart < 0.05 && currentClip.trimEnd >= currentClip.sourceDurationSec - 0.05}
                                                onClick={() =>
                                                    commitClips((prev) =>
                                                        prev.map((c) =>
                                                            c.rowId === currentClip.rowId
                                                                ? { ...c, trimStart: 0, trimEnd: c.sourceDurationSec }
                                                                : c,
                                                        ),
                                                    )
                                                }
                                            >
                                                恢复完整长度
                                            </Button>
                                        </div>
                                    )}
                                </div>

                                <div className="space-y-2 rounded-[12px] p-3" style={{ backgroundColor: panelBg }}>
                                    <div className="flex items-center justify-between text-xs">
                                        <span style={{ color: p.text }}>构图位置</span>
                                        <span className="font-mono text-[10.5px] tabular-nums" style={{ color: p.muted }}>
                                            X {Math.round(currentClip.cropX * 100)}% · Y {Math.round(currentClip.cropY * 100)}%
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                        <Button
                                            size="small"
                                            autoInsertSpace={false}
                                            onClick={() => updateClip(currentClip.rowId, { cropX: 0.5, cropY: 0.5 })}
                                        >
                                            居中复位
                                        </Button>
                                        <Button
                                            size="small"
                                            autoInsertSpace={false}
                                            onClick={() => {
                                                commitClips((prev) =>
                                                    prev.map((c) => ({ ...c, cropX: currentClip.cropX, cropY: currentClip.cropY })),
                                                );
                                                message.success("已应用构图到全部片段");
                                            }}
                                        >
                                            应用到全部
                                        </Button>
                                    </div>
                                </div>

                                {currentClip.kind === "video" ? (
                                    <div className="flex items-center justify-between rounded-[12px] p-3 text-xs" style={{ backgroundColor: panelBg }}>
                                        <span style={{ color: p.text }}>静音此片段</span>
                                        <Switch
                                            size="small"
                                            checked={currentClip.mute}
                                            onChange={(checked) =>
                                                commitClips((prev) =>
                                                    prev.map((c) => (c.rowId === currentClip.rowId ? { ...c, mute: checked } : c)),
                                                )
                                            }
                                        />
                                    </div>
                                ) : null}
                            </>
                        ) : null}
                    </div>
                </div>
            </div>

            {/* ── 轻剪映四轨时间线 ── */}
            <StudioTimeline
                clips={activeClips}
                selectedRowId={currentClip?.rowId || ""}
                displayPlayTime={displayPlayTime}
                displayTotal={displayTimeline.total}
                displayStarts={displayTimeline.starts}
                keepAudio={keepAudio}
                canSplit={canSplit}
                canDelete={canDelete}
                canUndo={past.length > 0}
                canRedo={future.length > 0}
                zoom={timelineZoom}
                onZoomChange={setTimelineZoom}
                onScrub={scrubDisplayTo}
                onSelectClip={(rowId, focusTab) => {
                    const idx = activeClips.findIndex((c) => c.rowId === rowId);
                    if (idx >= 0) {
                        setActiveIdx(idx);
                        setClipElapsed(0);
                    }
                    if (focusTab === "clip") setInspectorTab("clip");
                }}
                onSplit={handleSplit}
                onDelete={handleDelete}
                onUndo={handleUndo}
                onRedo={handleRedo}
                onSpeedChange={(rowId, speed) =>
                    commitClips((prev) => prev.map((c) => (c.rowId === rowId ? { ...c, speed } : c)))
                }
                onToggleMuteClip={(rowId) =>
                    commitClips((prev) => prev.map((c) => (c.rowId === rowId ? { ...c, mute: !c.mute } : c)))
                }
                onReorderClip={handleReorderClip}
                onTransitionChange={(rowId, t) => {
                    commitClips((prev) => prev.map((c) => (c.rowId === rowId ? { ...c, transitionAfter: t } : c)));
                    const idx = activeClips.findIndex((c) => c.rowId === rowId);
                    if (t !== "none" && idx >= 0 && idx < activeClips.length - 1) {
                        setPlaying(false);
                        setActiveIdx(idx + 1);
                        setClipElapsed(0);
                        triggerTransitionPreview(activeClips[idx], t);
                    }
                }}
                onTrimPreview={handleTrimPreview}
                onTrimCommit={handleTrimCommit}
                extraCanvasVideos={extraCanvasVideos}
                onAddCanvasVideo={addCanvasVideo}
                audioNodes={audioNodes}
                musicNodeId={musicNodeId}
                musicTitle={musicTitle}
                musicUrl={musicUrl}
                musicUploading={musicUploading}
                onSelectMusic={handleSelectMusic}
                onUploadMusic={(file) => void handleUploadMusic(file)}
                onClearMusic={handleClearMusic}
            />
        </div>
    );

    if (inline) {
        if (!open) return null;
        return innerBody;
    }

    return (
        <Modal
            title={null}
            open={open}
            onCancel={() => {
                if (exporting) exportAbortRef.current?.abort();
                setPlaying(false);
                onClose();
            }}
            closable={false}
            footer={null}
            width={1060}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{
                container: { padding: 0, overflow: "hidden", borderRadius: 16, maxWidth: "94vw" },
                body: { padding: "16px 18px" },
            }}
        >
            {innerBody}
        </Modal>
    );
}
