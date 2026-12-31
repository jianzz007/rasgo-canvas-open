import { useEffect, useRef, useState } from "react";
import { Button, Modal, Slider } from "antd";
import { Camera, Pause, Play, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SurfaceButton } from "@/components/ui/surface-controls";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

/** 视频截帧弹窗：加载节点里的视频，拖滑杆选时刻（含首帧/尾帧快捷键），截成 PNG 交给上层落图片节点。 */
export function CanvasNodeFrameCaptureDialog({
    videoUrl,
    open,
    onClose,
    onConfirm,
}: {
    videoUrl: string;
    open: boolean;
    onClose: () => void;
    onConfirm: (blob: Blob, label: string, timeSeconds: number) => void;
}) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const isDark = colorTheme === "dark";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [duration, setDuration] = useState(0);
    const [time, setTime] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [capturing, setCapturing] = useState(false);

    useEffect(() => {
        if (open) {
            setDuration(0);
            setTime(0);
            setPlaying(false);
            setCapturing(false);
        }
    }, [videoUrl, open]);

    const togglePlay = () => {
        const video = videoRef.current;
        if (!video) return;
        if (video.paused) void video.play().catch(() => {});
        else video.pause();
    };

    const seekTo = (seconds: number) => {
        const video = videoRef.current;
        if (!video) return;
        video.currentTime = seconds;
        setTime(seconds);
    };

    const handleLoadedMetadata = () => {
        const video = videoRef.current;
        if (!video || !Number.isFinite(video.duration)) return;
        setDuration(video.duration);
        setTime(0.04);
        video.currentTime = 0.04;
    };

    /** 截帧前先等 seek 真正完成 —— 直接读正在播放/尚未跳转的帧会截到上一时刻的画面。 */
    const seekAndWait = (video: HTMLVideoElement, seconds: number) =>
        new Promise<void>((resolve, reject) => {
            const onSeeked = () => {
                cleanup();
                resolve();
            };
            const onError = () => {
                cleanup();
                reject(new Error(t("canvas.editors.frameCaptureSeekFailed")));
            };
            const cleanup = () => {
                video.removeEventListener("seeked", onSeeked);
                video.removeEventListener("error", onError);
            };
            video.addEventListener("seeked", onSeeked);
            video.addEventListener("error", onError);
            video.currentTime = seconds;
        });

    const capture = async () => {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas || !video.videoWidth) return;
        setCapturing(true);
        try {
            await seekAndWait(video, time);
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const context = canvas.getContext("2d");
            if (!context) throw new Error(t("canvas.editors.frameCaptureSeekFailed"));
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
            if (!blob) throw new Error(t("canvas.editors.frameCaptureSeekFailed"));
            const atEnd = duration > 0 && time >= duration - 0.2;
            const label = time <= 0.2 ? t("canvas.editors.frameCaptureFirst") : atEnd ? t("canvas.editors.frameCaptureLast") : t("canvas.editors.frameCaptureAt", { time: time.toFixed(1) });
            onConfirm(blob, label, time);
        } finally {
            setCapturing(false);
        }
    };

    return (
        <Modal
            title={null}
            open={open && Boolean(videoUrl)}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={660}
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
                            <Camera className="size-3.5" />
                        </span>
                        <span className="text-[15px] font-semibold tracking-tight" style={{ color: theme.node.text }}>
                            {t("canvas.editors.frameCaptureTitle")}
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
                <div className="relative cursor-pointer overflow-hidden bg-black" onClick={togglePlay}>
                    <video
                        ref={videoRef}
                        src={videoUrl}
                        playsInline
                        className="block max-h-[46vh] w-full object-contain"
                        onLoadedMetadata={handleLoadedMetadata}
                        onPlay={() => setPlaying(true)}
                        onPause={() => setPlaying(false)}
                        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
                        preload="auto"
                        crossOrigin="anonymous"
                    />
                    {!playing && duration > 0 ? (
                        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15">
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
                <div className="flex items-center gap-2.5">
                    <button
                        type="button"
                        onClick={togglePlay}
                        disabled={!duration}
                        className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-opacity hover:opacity-85 disabled:opacity-40"
                        style={{ background: isDark ? "#f5f5f5" : "#171717", color: isDark ? "#171717" : "#fafafa" }}
                    >
                        {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
                    </button>
                    <SurfaceButton size="sm" className="!h-7 !px-2.5 text-xs" disabled={!duration} onClick={() => seekTo(0.04)}>
                        {t("canvas.editors.frameCaptureFirst")}
                    </SurfaceButton>
                    <Slider
                        className="!mx-1 flex-1"
                        min={0}
                        max={Math.max(duration, 0.1)}
                        step={0.05}
                        value={time}
                        tooltip={{ formatter: (value) => `${(value ?? 0).toFixed(2)}s` }}
                        onChange={(value) => seekTo(value)}
                        disabled={!duration}
                    />
                    <SurfaceButton size="sm" className="!h-7 !px-2.5 text-xs" disabled={!duration} onClick={() => seekTo(Math.max(0.04, duration - 0.04))}>
                        {t("canvas.editors.frameCaptureLast")}
                    </SurfaceButton>
                </div>
                <div className="flex items-center justify-between gap-3 border-t pt-3.5" style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}>
                    <span className="font-mono text-xs tabular-nums" style={{ color: theme.node.muted }}>
                        {time.toFixed(2)}s <span className="opacity-35">/</span> {duration ? `${duration.toFixed(1)}s` : "--"}
                    </span>
                    <div className="flex items-center gap-2">
                        <SurfaceButton size="sm" variant="secondary" onClick={onClose}>
                            {t("common.cancel", { defaultValue: "取消" })}
                        </SurfaceButton>
                        <Button
                            type="primary"
                            icon={<Camera className="size-3.5" />}
                            loading={capturing}
                            disabled={!duration}
                            onClick={() => void capture()}
                        >
                            截帧
                        </Button>
                    </div>
                </div>
                <canvas ref={canvasRef} className="hidden" />
            </div>
        </Modal>
    );
}
