import type { Motion, SubtitleStyle, Transition } from "@/components/canvas/film-workbench-model";

export type BrowserExportShot = {
    thumb: string;
    seconds: number;
    motion: Motion;
    transition: Transition;
    subtitle: string;
};

export type BrowserMp4ExportOptions = {
    shots: BrowserExportShot[];
    ratio: "16:9" | "9:16" | "1:1";
    subtitleStyle?: SubtitleStyle;
    fps?: number;
    onProgress?: (percent: number, phase: string) => void;
};

const XFADE_SECONDS = 0.45;

export function supportsBrowserMp4Export(): boolean {
    return typeof window !== "undefined" && typeof (window as unknown as { VideoEncoder?: unknown }).VideoEncoder === "function";
}

function ratioDimensions(ratio: "16:9" | "9:16" | "1:1"): { width: number; height: number } {
    if (ratio === "9:16") return { width: 720, height: 1280 };
    if (ratio === "1:1") return { width: 960, height: 960 };
    return { width: 1280, height: 720 };
}

async function loadImage(url: string): Promise<HTMLImageElement> {
    const img = new Image();
    img.crossOrigin = "anonymous";
    await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("镜头图片加载失败"));
        img.src = url;
    });
    return img;
}

/** 按 Ken Burns 运镜绘制 cover 缩放图片到目标画布。 */
function drawShotFrame(
    ctx: CanvasRenderingContext2D,
    img: HTMLImageElement,
    width: number,
    height: number,
    motion: Motion,
    progress: number,
) {
    const p = Math.max(0, Math.min(1, progress));
    const iw = img.naturalWidth || width;
    const ih = img.naturalHeight || height;
    const coverScale = Math.max(width / iw, height / ih);

    let zoom = 1.04;
    let panX = 0;
    let panY = 0;
    if (motion === "in") {
        zoom = 1 + 0.1 * p;
    } else if (motion === "out") {
        zoom = 1.1 - 0.1 * p;
    } else if (motion === "left") {
        zoom = 1.1;
        panX = (0.5 - p) * width * 0.06;
    } else if (motion === "right") {
        zoom = 1.1;
        panX = (p - 0.5) * width * 0.06;
    }

    const dw = iw * coverScale * zoom;
    const dh = ih * coverScale * zoom;
    const dx = (width - dw) / 2 + panX;
    const dy = (height - dh) / 2 + panY;
    ctx.drawImage(img, dx, dy, dw, dh);
}

/** 绘制浏览器原生字体字幕（无服务端 Windows/Linux 字体依赖）。 */
function drawSubtitle(ctx: CanvasRenderingContext2D, text: string, width: number, height: number, style?: SubtitleStyle) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const fontSize = Math.max(18, Math.round((style?.size || 34) * (height / 720)));
    const strokeW = Math.max(2, Math.round((style?.stroke || 5) * (height / 720)));
    const color = style?.color || "#ffffff";
    const lines = clean.split("\n").filter(Boolean);
    const lineHeight = fontSize * 1.32;
    const totalH = lines.length * lineHeight;
    let baseY = height - height * 0.09 - totalH + fontSize * 0.85;
    if (style?.position === "top") baseY = height * 0.08 + fontSize;
    else if (style?.position === "center") baseY = (height - totalH) / 2 + fontSize * 0.85;

    ctx.save();
    ctx.font = `600 ${fontSize}px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.lineJoin = "round";

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const y = baseY + i * lineHeight;
        const tw = ctx.measureText(line).width;
        ctx.fillStyle = "rgba(0,0,0,0.4)";
        ctx.fillRect((width - tw) / 2 - 12, y - fontSize * 0.88, tw + 24, lineHeight * 0.96);
        ctx.lineWidth = strokeW;
        ctx.strokeStyle = "rgba(0,0,0,0.85)";
        ctx.strokeText(line, width / 2, y);
        ctx.fillStyle = color;
        ctx.fillText(line, width / 2, y);
    }
    ctx.restore();
}

/**
 * 在浏览器内使用 mediabunny + WebCodecs 将成片时间线直接编码为 MP4 Blob。
 */
export async function exportTimelineToMp4InBrowser(options: BrowserMp4ExportOptions): Promise<{ blob: Blob; durationSec: number; width: number; height: number }> {
    if (!supportsBrowserMp4Export()) {
        throw new Error("当前浏览器不支持 WebCodecs 视频编码，请改用服务端导出");
    }
    const shots = options.shots.filter((s) => s.thumb);
    if (!shots.length) throw new Error("没有可导出的镜头");

    const { width, height } = ratioDimensions(options.ratio);
    const fps = Math.max(15, Math.min(60, Math.round(options.fps || 30)));
    options.onProgress?.(4, "加载素材");

    const images = await Promise.all(shots.map((s) => loadImage(s.thumb)));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建离屏画布");

    const scratch = document.createElement("canvas");
    scratch.width = width;
    scratch.height = height;
    const sctx = scratch.getContext("2d");
    if (!sctx) throw new Error("无法创建转场画布");

    const { BufferTarget, CanvasSource, Mp4OutputFormat, Output, QUALITY_HIGH } = await import("mediabunny");
    const target = new BufferTarget();
    const output = new Output({
        format: new Mp4OutputFormat({ fastStart: "in-memory" }),
        target,
    });
    const videoSource = new CanvasSource(canvas, {
        codec: "avc",
        bitrate: QUALITY_HIGH,
    });
    output.addVideoTrack(videoSource, { frameRate: fps });
    await output.start();

    // 预计算每段在时间线上的起止窗口
    const windows: Array<{ start: number; end: number; dur: number; shot: BrowserExportShot; img: HTMLImageElement }> = [];
    let cursor = 0;
    for (let i = 0; i < shots.length; i += 1) {
        const dur = Math.max(1, Number(shots[i].seconds) || 3);
        const overlap = i > 0 && shots[i - 1].transition !== "none" ? Math.min(XFADE_SECONDS, dur * 0.4, (shots[i - 1].seconds || 3) * 0.4) : 0;
        const start = Math.max(0, cursor - overlap);
        windows.push({ start, end: start + dur, dur, shot: shots[i], img: images[i] });
        cursor = start + dur;
    }

    const totalSec = Math.max(0.5, cursor);
    const totalFrames = Math.max(1, Math.ceil(totalSec * fps));
    const frameDur = 1 / fps;

    for (let f = 0; f < totalFrames; f += 1) {
        const t = f * frameDur;
        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, width, height);

        const active = windows.filter((w) => t >= w.start && t <= w.end);
        if (active.length === 1) {
            const cur = active[0];
            const p = (t - cur.start) / Math.max(0.01, cur.dur);
            drawShotFrame(ctx, cur.img, width, height, cur.shot.motion, p);
            drawSubtitle(ctx, cur.shot.subtitle, width, height, options.subtitleStyle);
        } else if (active.length >= 2) {
            const prev = active[active.length - 2];
            const curr = active[active.length - 1];
            const transDur = Math.max(0.05, prev.end - curr.start);
            const tp = Math.max(0, Math.min(1, (t - curr.start) / transDur));
            const kind = prev.shot.transition;

            drawShotFrame(ctx, prev.img, width, height, prev.shot.motion, (t - prev.start) / Math.max(0.01, prev.dur));
            sctx.clearRect(0, 0, width, height);
            drawShotFrame(sctx, curr.img, width, height, curr.shot.motion, (t - curr.start) / Math.max(0.01, curr.dur));

            if (kind === "slide") {
                ctx.drawImage(scratch, width * (1 - tp), 0);
            } else if (kind === "wipe") {
                const cw = width * tp;
                ctx.drawImage(scratch, 0, 0, cw, height, 0, 0, cw, height);
            } else {
                ctx.save();
                ctx.globalAlpha = tp;
                ctx.drawImage(scratch, 0, 0);
                ctx.restore();
            }
            drawSubtitle(ctx, tp >= 0.5 ? curr.shot.subtitle : prev.shot.subtitle, width, height, options.subtitleStyle);
        }

        await videoSource.add(t, frameDur, { keyFrame: f % (fps * 2) === 0 });
        if (f % 6 === 0 || f === totalFrames - 1) {
            options.onProgress?.(Math.round(8 + (f / totalFrames) * 88), "编码视频");
        }
    }

    videoSource.close();
    await output.finalize();
    const buf = target.buffer;
    if (!buf) throw new Error("MP4 输出缓冲区为空");
    options.onProgress?.(100, "完成");
    return {
        blob: new Blob([buf], { type: "video/mp4" }),
        durationSec: totalSec,
        width,
        height,
    };
}
