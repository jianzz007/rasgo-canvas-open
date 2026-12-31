export type ImageCropRect = {
    x: number;
    y: number;
    width: number;
    height: number;
};

export type ImageAngleTransform = {
    horizontalAngle: number;
    pitchAngle: number;
    cameraDistance: number;
    wideAngle: boolean;
};

export type ImageUpscaleAlgorithm = "nearest" | "bilinear" | "high";

export const MAX_UPSCALE_LONG_EDGE = 4096;

export type ImageUpscaleParams = {
    targetLongEdge: number;
    algorithm: ImageUpscaleAlgorithm;
};

export type ImageSplitParams = {
    rows: number;
    columns: number;
    horizontalLines?: number[];
    verticalLines?: number[];
};

export type ImageSplitPiece = {
    row: number;
    column: number;
    dataUrl: string;
};

/**
 * 派生图（裁剪 / 切分 / 超分 / 多角度）的输出编码参数：**继承原图格式**，不再一律 PNG。
 *
 * 为什么不能固定 PNG：用户拿走的交付物格式应该跟原图一致 —— 一张 4K JPEG 裁一刀变 PNG
 * 体积会翻好几倍，而一张要透明的图转成 JPEG 又会把透明区涂黑。
 *
 * 原图格式优先取调用方传进来的 mimeType（画布节点的 content 是 `/api/fs/raw/<id>` 这种
 * 无后缀 URL，看 URL 永远猜不出格式），其次才是 data URL 前缀，都没有时按 PNG 兜底。
 */
export type ImageEncodeOptions = {
    mimeType?: string;
};

function resolveEncodeMime(source: string, mimeType?: string) {
    const declared = mimeType?.match(/^image\/([a-z0-9.+-]+)/i)?.[1]?.toLowerCase();
    const sniffed = source.match(/^data:image\/([a-z0-9.+-]+)/i)?.[1]?.toLowerCase();
    const kind = declared || sniffed;
    if (kind === "jpeg" || kind === "jpg") return { mimeType: "image/jpeg", quality: 0.95 };
    if (kind === "webp") return { mimeType: "image/webp", quality: 0.95 };
    return { mimeType: "image/png", quality: undefined };
}

/**
 * 按目标格式编码 canvas。浏览器不支持该编码时会静默回退成 PNG 的 data URL，
 * 所以按返回值的真实前缀回报 mimeType —— 否则调用方会把 PNG 字节当成 JPEG 存下去。
 */
function encodeCanvas(canvas: HTMLCanvasElement, source: string, options?: ImageEncodeOptions, forceAlpha?: boolean) {
    const { mimeType, quality } = resolveEncodeMime(source, options?.mimeType);
    // JPEG 没有透明通道：多角度变换会先用 clearRect 铺出透明边距，转 JPEG 会变成黑边，
    // 所以这类"自己造出透明区"的变换强制走 PNG。
    const out = canvas.toDataURL(forceAlpha ? "image/png" : mimeType, quality);
    return { dataUrl: out, mimeType: out.slice(5, out.indexOf(";")) || "image/png" };
}

export async function cropDataUrl(dataUrl: string, crop?: ImageCropRect, options?: ImageEncodeOptions) {
    const image = await loadImage(dataUrl);
    if (crop) {
        return drawCrop(image, Math.floor(crop.x * image.width), Math.floor(crop.y * image.height), Math.ceil(crop.width * image.width), Math.ceil(crop.height * image.height), options);
    }
    const size = Math.min(image.width, image.height);
    const sx = Math.max(0, Math.floor((image.width - size) / 2));
    const sy = Math.max(0, Math.floor((image.height - size) / 2));
    return drawCrop(image, sx, sy, size, size, options);
}

export async function splitDataUrl(dataUrl: string, params: ImageSplitParams, options?: ImageEncodeOptions): Promise<ImageSplitPiece[]> {
    const image = await loadImage(dataUrl);
    const xCuts = buildSplitCuts(params.verticalLines, image.width, Math.max(1, Math.floor(params.columns)));
    const yCuts = buildSplitCuts(params.horizontalLines, image.height, Math.max(1, Math.floor(params.rows)));
    const pieces: ImageSplitPiece[] = [];

    for (let row = 0; row < yCuts.length - 1; row += 1) {
        const sy = yCuts[row];
        const sh = yCuts[row + 1] - sy;
        for (let column = 0; column < xCuts.length - 1; column += 1) {
            const sx = xCuts[column];
            const sw = xCuts[column + 1] - sx;
            pieces.push({ row, column, dataUrl: drawCrop(image, sx, sy, sw, sh, options) });
        }
    }

    return pieces;
}

function buildSplitCuts(lines: number[] | undefined, size: number, count: number) {
    if (!lines?.length) return Array.from({ length: count + 1 }, (_, index) => Math.floor((index * size) / count));
    return [0, ...lines.map((line) => Math.round(line * size)).filter((line) => line > 0 && line < size).sort((a, b) => a - b), size];
}

export async function transformAngleDataUrl(dataUrl: string, params: ImageAngleTransform, options?: ImageEncodeOptions) {
    const image = await loadImage(dataUrl);
    const canvas = document.createElement("canvas");
    const padding = Math.round(Math.max(image.width, image.height) * 0.18);
    canvas.width = image.width + padding * 2;
    canvas.height = image.height + padding * 2;
    const context = canvas.getContext("2d");
    if (!context) return dataUrl;
    context.clearRect(0, 0, canvas.width, canvas.height);

    const horizontal = params.horizontalAngle / 60;
    const pitch = params.pitchAngle / 45;
    const distanceScale = 1.12 - params.cameraDistance * 0.035;
    const wideScale = params.wideAngle ? 0.88 : 1;
    const scale = Math.max(0.64, Math.min(1.1, distanceScale * wideScale));
    const width = image.width * scale * (1 - Math.abs(horizontal) * 0.28);
    const height = image.height * scale * (1 - Math.abs(pitch) * 0.18);
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const skewX = horizontal * image.width * 0.18;
    const skewY = pitch * image.height * 0.12;
    const x = cx - width / 2 + horizontal * padding * 0.5;
    const y = cy - height / 2 + pitch * padding * 0.45;

    context.save();
    context.setTransform(1, pitch * 0.08, horizontal * -0.1, 1, 0, 0);
    context.drawImage(image, x + skewX, y + skewY, width, height);
    context.restore();

    if (params.wideAngle) {
        const gradient = context.createRadialGradient(cx, cy, Math.min(canvas.width, canvas.height) * 0.2, cx, cy, Math.max(canvas.width, canvas.height) * 0.62);
        gradient.addColorStop(0, "rgba(255,255,255,0)");
        gradient.addColorStop(1, "rgba(0,0,0,0.18)");
        context.fillStyle = gradient;
        context.fillRect(0, 0, canvas.width, canvas.height);
    }

    // 透视变换会留出透明边距，必须 PNG（forceAlpha），否则 JPEG 会把边距涂黑。
    return encodeCanvas(canvas, dataUrl, options, true).dataUrl;
}

export async function upscaleDataUrl(dataUrl: string, params: ImageUpscaleParams, options?: ImageEncodeOptions) {
    const image = await loadImage(dataUrl);
    const { width, height } = resolveUpscaleSize(image.width, image.height, params.targetLongEdge);
    // 逐级放大时中间结果是 canvas（没有 src），格式一律以最原始的 dataUrl 为准。
    return params.algorithm === "high" ? drawStepUpscale(image, width, height, dataUrl, options) : drawResize(image, image.width, image.height, width, height, params.algorithm, dataUrl, options);
}

export function resolveUpscaleSize(width: number, height: number, targetLongEdge: number) {
    const longEdge = Math.max(1, width, height);
    const target = Math.min(MAX_UPSCALE_LONG_EDGE, Math.max(1, Math.round(targetLongEdge)));
    const scale = target / longEdge;
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function drawCrop(image: HTMLImageElement, sx: number, sy: number, sw: number, sh: number, options?: ImageEncodeOptions) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, sw);
    canvas.height = Math.max(1, sh);
    const context = canvas.getContext("2d");
    if (!context) return image.src;
    context.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    return encodeCanvas(canvas, image.src, options).dataUrl;
}

function drawStepUpscale(image: HTMLImageElement, width: number, height: number, origin: string, options?: ImageEncodeOptions) {
    let source: CanvasImageSource = image;
    let sourceWidth = image.width;
    let sourceHeight = image.height;

    while (sourceWidth * 2 < width && sourceHeight * 2 < height) {
        const nextWidth = sourceWidth * 2;
        const nextHeight = sourceHeight * 2;
        const next = drawResizeCanvas(source, sourceWidth, sourceHeight, nextWidth, nextHeight, "high");
        source = next;
        sourceWidth = nextWidth;
        sourceHeight = nextHeight;
    }

    return drawResize(source, sourceWidth, sourceHeight, width, height, "high", origin, options);
}

function drawResize(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, width: number, height: number, algorithm: ImageUpscaleAlgorithm, origin: string, options?: ImageEncodeOptions) {
    return encodeCanvas(drawResizeCanvas(source, sourceWidth, sourceHeight, width, height, algorithm), origin, options).dataUrl;
}

function drawResizeCanvas(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, width: number, height: number, algorithm: ImageUpscaleAlgorithm) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return canvas;
    context.imageSmoothingEnabled = algorithm !== "nearest";
    context.imageSmoothingQuality = algorithm === "bilinear" ? "medium" : "high";
    context.drawImage(source, 0, 0, sourceWidth, sourceHeight, 0, 0, width, height);
    return canvas;
}

function loadImage(dataUrl: string) {
    return new Promise<HTMLImageElement>((resolve) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.src = dataUrl;
    });
}
