import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Modal } from "antd";
import { Pause, Play, Repeat, Scissors, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { fetchTrimAsset, type MediaProbeResult } from "@/services/api/media-tasks";

import { SurfaceButton } from "@/components/ui/surface-controls";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

// 音视频裁剪弹窗：内嵌媒体预览 + 自绘时间轴（音频波形 / 视频胶片条做背景）。
// 交互口径与主流剪辑工具一致：拖轨道 = 快进预览，拖白色手柄 = 调切点，拖动中手柄上方浮时间码。
// 时间轴不用 antd Slider：v6 的 rail 布局按 12px 高度写死，叠图上要跟内联样式打架。

const MIN_RANGE_MS = 200;
const SEEK_THROTTLE_MS = 80;

type TrimEdge = "in" | "out";
type DragState = TrimEdge | "scrub" | null;

/** m:ss.ss 式时间码（两位小数 = 10ms 粒度，帧对齐步进 33ms 时足够读）。 */
function formatTimecode(ms: number) {
    const total = Math.max(0, Math.round(ms));
    const seconds = Math.floor(total / 1000);
    const hundredths = Math.floor((total % 1000) / 10);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${String(hundredths).padStart(2, "0")}`;
}

/** 接受 12.5（秒）或 1:02.5（分:秒），返回毫秒；格式不对返回 null。 */
function parseTimecode(text: string): number | null {
    const match = /^(\d{1,3})(?::([0-5]?\d))?(?:\.(\d{1,3}))?$/.exec(text.trim());
    if (!match) return null;
    const minutes = match[2] !== undefined ? Number(match[1]) : 0;
    const seconds = match[2] !== undefined ? Number(match[2]) : Number(match[1]);
    const fraction = match[3] ? Number(`0.${match[3]}`) : 0;
    return Math.round((minutes * 60 + seconds + fraction) * 1000);
}

export function CanvasNodeMediaTrimDialog({
    kind,
    nodeId,
    mediaUrl,
    open,
    onClose,
    onConfirm,
    probe,
}: {
    kind: "video" | "audio";
    nodeId: string;
    mediaUrl: string;
    open: boolean;
    onClose: () => void;
    onConfirm: (params: { startMs: number; endMs: number }) => void;
    probe: () => Promise<MediaProbeResult | null>;
}) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const isDark = colorTheme === "dark";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";
    const mediaRef = useRef<HTMLMediaElement | null>(null);
    const stripRef = useRef<HTMLDivElement | null>(null);
    const dragRef = useRef<DragState>(null);
    const activeEdgeRef = useRef<TrimEdge>("out");
    const lastSeekAtRef = useRef(0);
    const pendingSeekRef = useRef<number | null>(null);

    const [probeState, setProbeState] = useState<"loading" | "error" | "ready">("loading");
    const [durationMs, setDurationMs] = useState(0);
    const [frameStepMs, setFrameStepMs] = useState(40);
    const [range, setRange] = useState<[number, number]>([0, 0]);
    const [drag, setDrag] = useState<DragState>(null);
    const [assetUrl, setAssetUrl] = useState<string | null>(null);
    const [playing, setPlaying] = useState(false);
    const [currentTimeMs, setCurrentTimeMs] = useState(0);
    const [loop, setLoop] = useState(false);
    const [draftIn, setDraftIn] = useState<string | null>(null);
    const [draftOut, setDraftOut] = useState<string | null>(null);

    // 事件回调（window keydown / pointer）里要读最新值，用 ref 镜像而不是闭包 state。
    const stateRef = useRef({ durationMs: 0, frameStepMs: 40, range: [0, 0] as [number, number], loop: false });
    stateRef.current = { durationMs, frameStepMs, range, loop };

    useEffect(() => {
        if (!open) return;
        setProbeState("loading");
        setDurationMs(0);
        setFrameStepMs(40);
        setRange([0, 0]);
        setDrag(null);
        activeEdgeRef.current = "out";
        setAssetUrl(null);
        setPlaying(false);
        setCurrentTimeMs(0);
        setLoop(false);
        setDraftIn(null);
        setDraftOut(null);
        let cancelled = false;
        void probe()
            .then((result) => {
                if (cancelled) return;
                if (!result || !(result.durationMs > 0)) {
                    setProbeState("error");
                    return;
                }
                setFrameStepMs(result.fps && result.fps > 0 ? Math.max(1, Math.round(1000 / result.fps)) : 40);
                setDurationMs(result.durationMs);
                setRange([0, result.durationMs]);
                setProbeState("ready");
            })
            .catch(() => {
                if (!cancelled) setProbeState("error");
            });
        return () => {
            cancelled = true;
        };
    }, [open, probe]);

    // 波形 / 胶片条：就绪后异步拉，失败静默退回纯色时间轴（增强项，不弹错误）。
    useEffect(() => {
        if (!open || probeState !== "ready" || !nodeId) return;
        const assetKind = kind === "video" ? "filmstrip" : "waveform";
        let cancelled = false;
        let objectUrl: string | null = null;
        void fetchTrimAsset(nodeId, assetKind)
            .then((blob) => {
                if (cancelled) return;
                objectUrl = URL.createObjectURL(blob);
                setAssetUrl(objectUrl);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [open, probeState, nodeId, kind]);

    /** 拖动时的预览 seek：80ms 节流，拖完的最终位置总是会被补 seek。 */
    const seekPreview = (ms: number) => {
        const element = mediaRef.current;
        if (!element) return;
        setCurrentTimeMs(ms);
        const now = performance.now();
        if (now - lastSeekAtRef.current < SEEK_THROTTLE_MS) {
            pendingSeekRef.current = ms;
            return;
        }
        lastSeekAtRef.current = now;
        pendingSeekRef.current = null;
        try {
            element.currentTime = ms / 1000;
        } catch { /* 元素还没就绪 */ }
        window.setTimeout(() => {
            const pending = pendingSeekRef.current;
            if (pending === null) return;
            pendingSeekRef.current = null;
            lastSeekAtRef.current = performance.now();
            try {
                element.currentTime = pending / 1000;
            } catch { /* 同上 */ }
        }, SEEK_THROTTLE_MS);
    };

    const setEdge = useCallback((edge: TrimEdge, ms: number) => {
        const { range: current, durationMs: total, frameStepMs: step } = stateRef.current;
        // 端点吸附到整帧（fps 未知时 40ms），保底最短 200ms 区间。
        const snapped = Math.min(total, Math.max(0, Math.round(ms / step) * step));
        const value = edge === "in" ? Math.min(snapped, Math.max(0, current[1] - MIN_RANGE_MS)) : Math.max(snapped, Math.min(total, current[0] + MIN_RANGE_MS));
        activeEdgeRef.current = edge;
        setRange((prev) => (edge === "in" ? [value, prev[1]] : [prev[0], value]));
        seekPreview(value);
    }, []);

    const togglePlay = () => {
        const element = mediaRef.current;
        if (!element) return;
        if (element.paused) void element.play().catch(() => {});
        else element.pause();
    };

    const toggleLoop = () => {
        const next = !stateRef.current.loop;
        setLoop(next);
        if (next) {
            const element = mediaRef.current;
            if (element) {
                element.currentTime = stateRef.current.range[0] / 1000;
                void element.play().catch(() => {});
            }
        }
    };

    // 全局快捷键：空格播放/暂停，←/→ 微调当前端点 1 帧，Shift+←/→ 1 秒。
    // 焦点在媒体元素上时原生快捷键已经生效，跳过避免双重触发。
    useEffect(() => {
        if (!open || probeState !== "ready") return;
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            const tag = target?.tagName ?? "";
            if (tag === "INPUT" || tag === "TEXTAREA" || tag === "VIDEO" || tag === "AUDIO" || target?.isContentEditable) return;
            if (event.code === "Space") {
                event.preventDefault();
                togglePlay();
                return;
            }
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                const edge = activeEdgeRef.current;
                const { range: current, frameStepMs: step } = stateRef.current;
                const delta = (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 1000 : step);
                setEdge(edge, (edge === "in" ? current[0] : current[1]) + delta);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, probeState, setEdge]);

    const msFromPointer = (clientX: number) => {
        const element = stripRef.current;
        if (!element) return 0;
        const rect = element.getBoundingClientRect();
        if (!rect.width) return 0;
        const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        return fraction * stateRef.current.durationMs;
    };

    const handleStripPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        if (probeState !== "ready") return;
        dragRef.current = "scrub";
        setDrag("scrub");
        event.currentTarget.setPointerCapture(event.pointerId);
        seekPreview(msFromPointer(event.clientX));
    };

    const handleHandlePointerDown = (edge: TrimEdge) => (event: React.PointerEvent<HTMLDivElement>) => {
        if (probeState !== "ready") return;
        event.stopPropagation();
        dragRef.current = edge;
        setDrag(edge);
        stripRef.current?.setPointerCapture(event.pointerId);
        setEdge(edge, msFromPointer(event.clientX));
    };

    const handleStripPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
        const state = dragRef.current;
        if (!state) return;
        const ms = msFromPointer(event.clientX);
        if (state === "scrub") seekPreview(ms);
        else setEdge(state, ms);
    };

    const handleStripPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
        if (!dragRef.current) return;
        dragRef.current = null;
        setDrag(null);
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch { /* 已释放 */ }
    };

    /** 播放起点收口：当前播放头在保留区间外（或正压在 out 点）时，从 in 点开始播。 */
    const handlePlay = (event: React.SyntheticEvent<HTMLMediaElement>) => {
        setPlaying(true);
        const element = event.currentTarget;
        const [inMs, outMs] = stateRef.current.range;
        const ms = element.currentTime * 1000;
        if (ms < inMs - 20 || ms >= outMs - 20) element.currentTime = inMs / 1000;
    };

    /** 播放只在保留区间内：到 out 点循环模式回头、普通模式停下（原生控件触发的播放同样受控）。 */
    const handleTimeUpdate = (event: React.SyntheticEvent<HTMLMediaElement>) => {
        const element = event.currentTarget;
        const ms = element.currentTime * 1000;
        setCurrentTimeMs(ms);
        if (element.paused || ms < stateRef.current.range[1] - 20) return;
        if (stateRef.current.loop) {
            element.currentTime = stateRef.current.range[0] / 1000;
        } else {
            element.pause();
            element.currentTime = stateRef.current.range[1] / 1000;
        }
    };

    const commitDraft = (edge: TrimEdge, text: string | null) => {
        if (text === null) return;
        const parsed = parseTimecode(text);
        if (parsed !== null) setEdge(edge, parsed);
        if (edge === "in") setDraftIn(null);
        else setDraftOut(null);
    };

    const renderTimecodeInput = (edge: TrimEdge) => {
        const draft = edge === "in" ? draftIn : draftOut;
        const setDraft = edge === "in" ? setDraftIn : setDraftOut;
        const label = t(edge === "in" ? "canvas.editors.trimIn" : "canvas.editors.trimOut");
        const dividerColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)";
        return (
            <label className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium" style={{ color: theme.node.faint }}>
                    {label}
                </span>
                <input
                    type="text"
                    inputMode="decimal"
                    aria-label={label}
                    placeholder="0:12.50"
                    value={draft ?? formatTimecode(edge === "in" ? range[0] : range[1])}
                    onChange={(event) => setDraft(event.target.value)}
                    onBlur={() => commitDraft(edge, draft)}
                    onKeyDown={(event) => {
                        if (event.key === "Enter") commitDraft(edge, draft);
                    }}
                    disabled={probeState !== "ready"}
                    className="w-[74px] rounded-[7px] px-2 py-1 text-center font-mono text-xs tabular-nums outline-none transition-colors disabled:opacity-40"
                    style={{
                        background: isDark ? "rgba(255,255,255,0.055)" : "rgba(0,0,0,0.04)",
                        border: `1px solid ${dividerColor}`,
                        color: theme.node.text,
                    }}
                />
            </label>
        );
    };

    const ready = probeState === "ready" && range[1] - range[0] >= MIN_RANGE_MS;
    const inPct = durationMs > 0 ? (range[0] / durationMs) * 100 : 0;
    const outPct = durationMs > 0 ? (range[1] / durationMs) * 100 : 100;
    const playPct = durationMs > 0 ? Math.min(100, (currentTimeMs / durationMs) * 100) : 0;

    return (
        <Modal
            title={null}
            open={open}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={kind === "video" ? 660 : 540}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{ container: { padding: 0, overflow: "hidden", borderRadius: 16 }, body: { padding: "16px 20px" } }}
        >
            <div className="flex flex-col gap-3.5" data-canvas-no-zoom>
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span className="flex size-7 items-center justify-center rounded-lg" style={{ background: subtleBtnBg, color: theme.node.text }}>
                            <Scissors className="size-3.5" />
                        </span>
                        <span className="text-[15px] font-semibold tracking-tight" style={{ color: theme.node.text }}>
                            {t(kind === "video" ? "canvas.editors.trimVideoTitle" : "canvas.editors.trimAudioTitle")}
                        </span>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t("common.close")}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                        style={{ color: theme.node.muted }}
                    >
                        <X className="size-4" />
                    </button>
                </div>
                {probeState === "error" ? (
                    <p className="py-4 text-sm text-[#ef4444]">{t("canvas.editors.trimProbeFailed")}</p>
                ) : probeState === "loading" ? (
                    <div className="flex h-40 items-center justify-center rounded-xl text-sm opacity-55" style={{ background: isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.025)" }}>
                        {t("canvas.editors.trimProbing")}
                    </div>
                ) : (
                    <>
                        {kind === "video" && mediaUrl ? (
                            <div
                                className="group relative cursor-pointer overflow-hidden bg-black"
                                onClick={togglePlay}
                            >
                                <video
                                    ref={mediaRef as React.RefObject<HTMLVideoElement>}
                                    src={mediaUrl}
                                    playsInline
                                    preload="auto"
                                    className="block max-h-[42vh] w-full object-contain"
                                    onPlay={handlePlay}
                                    onPause={() => setPlaying(false)}
                                    onTimeUpdate={handleTimeUpdate}
                                />
                                {!playing ? (
                                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15 transition-opacity">
                                        <span
                                            className="flex size-12 items-center justify-center rounded-full text-white shadow-lg"
                                            style={{
                                                background: "rgba(18,18,20,0.62)",
                                                border: "1px solid rgba(255,255,255,0.22)",
                                                backdropFilter: "blur(10px)",
                                            }}
                                        >
                                            <Play className="ml-0.5 size-5 fill-current" />
                                        </span>
                                    </div>
                                ) : null}
                            </div>
                        ) : null}
                        {kind === "audio" && mediaUrl ? (
                            <audio
                                ref={mediaRef as React.RefObject<HTMLAudioElement>}
                                src={mediaUrl}
                                preload="auto"
                                className="hidden"
                                onPlay={handlePlay}
                                onPause={() => setPlaying(false)}
                                onTimeUpdate={handleTimeUpdate}
                            />
                        ) : null}

                        <div className="relative">
                            <div
                                ref={stripRef}
                                className={`relative w-full touch-none select-none overflow-hidden rounded-[10px] ${kind === "video" ? "h-14" : "h-16"} ${probeState === "ready" ? "cursor-pointer" : "pointer-events-none opacity-40"}`}
                                style={{
                                    background: isDark ? "#0d0d0f" : "#1c1c1f",
                                    boxShadow: isDark ? "inset 0 0 0 1px rgba(255,255,255,0.08)" : "inset 0 0 0 1px rgba(0,0,0,0.12)",
                                }}
                                onPointerDown={handleStripPointerDown}
                                onPointerMove={handleStripPointerMove}
                                onPointerUp={handleStripPointerUp}
                                onPointerCancel={handleStripPointerUp}
                            >
                                {assetUrl ? <img src={assetUrl} alt="" draggable={false} className="pointer-events-none absolute inset-0 h-full w-full object-fill opacity-90" /> : null}
                                {/* 区间外压暗；选中区用清晰高亮框标出；播放头为细白线 + 顶部小圆点。 */}
                                <div className="pointer-events-none absolute inset-y-0 left-0 bg-black/68" style={{ width: `${inPct}%` }} />
                                <div className="pointer-events-none absolute inset-y-0 right-0 bg-black/68" style={{ width: `${100 - outPct}%` }} />
                                <div
                                    className="pointer-events-none absolute inset-y-0 border-y-2 border-white/95"
                                    style={{ left: `${inPct}%`, width: `${Math.max(0, outPct - inPct)}%` }}
                                />
                                <div
                                    className="pointer-events-none absolute inset-y-0 z-20 w-[1.5px] bg-white shadow-[0_0_6px_rgba(0,0,0,0.75)]"
                                    style={{ left: `${playPct}%` }}
                                />
                                {(["in", "out"] as const).map((edge) => {
                                    const pct = edge === "in" ? inPct : outPct;
                                    const isLeft = edge === "in";
                                    return (
                                        <div
                                            key={edge}
                                            role="slider"
                                            aria-label={t(edge === "in" ? "canvas.editors.trimIn" : "canvas.editors.trimOut")}
                                            aria-valuemin={0}
                                            aria-valuemax={durationMs}
                                            aria-valuenow={edge === "in" ? range[0] : range[1]}
                                            className="absolute inset-y-0 z-30 flex w-4 -translate-x-1/2 cursor-ew-resize items-center justify-center"
                                            style={{ left: `${pct}%` }}
                                            onPointerDown={handleHandlePointerDown(edge)}
                                        >
                                            <span
                                                className={`flex h-full w-[10px] items-center justify-center transition-colors ${isLeft ? "rounded-l-[6px]" : "rounded-r-[6px]"} ${drag === edge ? "bg-white" : "bg-white/95"}`}
                                                style={{ boxShadow: "0 1px 6px rgba(0,0,0,0.45)" }}
                                            >
                                                <span className="h-5 w-[2px] rounded-full bg-neutral-900/55" />
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                            {drag && drag !== "scrub" ? (
                                <div
                                    className="pointer-events-none absolute -top-8 z-40 -translate-x-1/2 rounded-md bg-neutral-900 px-2 py-0.5 font-mono text-[11px] leading-4 tabular-nums text-white shadow-lg"
                                    style={{ left: `clamp(32px, ${(drag === "in" ? inPct : outPct).toFixed(2)}%, calc(100% - 32px))` }}
                                >
                                    {formatTimecode(drag === "in" ? range[0] : range[1])}
                                </div>
                            ) : null}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-center gap-1.5">
                                <button
                                    type="button"
                                    onClick={togglePlay}
                                    disabled={!mediaUrl}
                                    aria-label={t("canvas.editors.trimPlayPause")}
                                    className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-opacity hover:opacity-85 disabled:opacity-40"
                                    style={{ background: isDark ? "#f5f5f5" : "#171717", color: isDark ? "#171717" : "#fafafa" }}
                                >
                                    {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
                                </button>
                                <button
                                    type="button"
                                    onClick={toggleLoop}
                                    disabled={!mediaUrl}
                                    aria-label={t("canvas.editors.trimLoop")}
                                    className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:opacity-40"
                                    style={{
                                        color: loop ? (isDark ? "#f5f5f5" : "#171717") : theme.node.muted,
                                        background: loop ? (isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.09)") : "transparent",
                                    }}
                                >
                                    <Repeat className="size-3.5" />
                                </button>
                                <span className="ml-1 font-mono text-xs tabular-nums" style={{ color: theme.node.muted }}>
                                    {formatTimecode(currentTimeMs)} <span className="opacity-35">/</span> {formatTimecode(durationMs)}
                                </span>
                            </div>
                            <div className="flex items-center gap-2.5">
                                {renderTimecodeInput("in")}
                                {renderTimecodeInput("out")}
                            </div>
                        </div>
                    </>
                )}
                <div className="flex items-center justify-between gap-3 border-t pt-3.5" style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}>
                    <span className="whitespace-nowrap font-mono text-xs tabular-nums" style={{ color: theme.node.muted }}>
                        {formatTimecode(range[1] - range[0])}
                    </span>
                    <div className="flex items-center gap-2">
                        <SurfaceButton size="sm" variant="secondary" onClick={onClose}>
                            {t("common.cancel", { defaultValue: "取消" })}
                        </SurfaceButton>
                        <Button
                            type="primary"
                            icon={<Scissors className="size-3.5" />}
                            disabled={!ready}
                            onClick={() => onConfirm({ startMs: range[0], endMs: range[1] })}
                        >
                            {t("canvas.editors.trimConfirm")}
                        </Button>
                    </div>
                </div>
            </div>
        </Modal>
    );
}
