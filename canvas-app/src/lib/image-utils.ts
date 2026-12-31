import i18n from "@/i18n";
import type { ReferenceImage } from "@/types/image";

export function formatBytes(bytes: number) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return "";
    }
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    return `${value >= 10 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

export function formatDuration(ms: number) {
    const value = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(value / 60);
    const seconds = value % 60;
    return minutes ? i18n.t("common.durationMinutes", { minutes, seconds: String(seconds).padStart(2, "0") }) : i18n.t("common.durationSeconds", { seconds });
}

export function getDataUrlByteSize(dataUrl: string) {
    const base64 = dataUrl.split(",", 2)[1];
    if (!base64) {
        return 0;
    }
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function readFileAsDataUrl(file: File) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(i18n.t("common.imageReadFailed")));
        reader.readAsDataURL(file);
    });
}

export function readImageMeta(dataUrl: string) {
    return new Promise<{ width: number; height: number; mimeType: string }>((resolve) => {
        const image = new Image();
        const done = () => resolve({ width: image.naturalWidth || 1024, height: image.naturalHeight || 1024, mimeType: dataUrl.match(/^data:([^;]+)/)?.[1] || "image/png" });
        image.onload = done;
        image.onerror = done;
        setTimeout(done, 3000);
        image.src = dataUrl;
    });
}

/**
 * 上传前的**本地预览**：立刻给出一个 `blob:` 地址与像素尺寸，供画布先摆一张占位图。
 *
 * 存在的理由：外网走隧道时一张手机照片要传几十秒，此前这段时间画布上什么都不出现，
 * 用户会以为拖进去的图丢了。blob: 是本机地址，摆上去就是秒开 —— 尺寸也以**本地**这份为准，
 * 不必等上传完才知道节点该多大。
 *
 * ⚠️ 调用方在占位图被真实地址替换（或上传失败放弃）后要 `URL.revokeObjectURL` 掉它。
 */
export async function readLocalImagePreview(file: File) {
    const url = URL.createObjectURL(file);
    const meta = await readImageMeta(url);
    return { url, width: meta.width, height: meta.height, mimeType: file.type || meta.mimeType };
}

/**
 * 释放 `readLocalImagePreview` 给出的地址。
 *
 * **不能当场 `revokeObjectURL`**：调用它的那一刻 React 还没重渲染，画布上的 `<img>` 挂的仍是这个
 * 地址 —— 当场释放会让占位图闪一下白（图还没解码完就没了）。这里延后几秒再释放：届时节点要么已经
 * 换成服务器地址、要么已被移除，地址必然没人用了。延迟释放最多让一个 blob 多活几秒，代价可忽略。
 */
export function releaseLocalImagePreview(url: string) {
    if (!url.startsWith("blob:")) return;
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// 画布资产上传前的重编码规格。实测（本机 689 张真实素材，平均 1.9MB、最大 25MB）：
// 统一转 WebP q0.85、长边封顶 4096，体积降到约 9%，肉眼无损；外网上传一张从 20+ 秒降到几秒。
// 长边取 4096 而不是更小：本应用自己出图最高 4K(3840)、放大最高 4096，
// 封顶低于 4096 会把「刚生成/刚放大」的图当场缩小 —— 等于让 4K 与放大功能看起来是坏的。
const ASSET_UPLOAD_MAX_EDGE = 4096;
const ASSET_UPLOAD_QUALITY = 0.85;
const ASSET_UPLOAD_MAX_BYTES = 2.5 * 1024 * 1024;
// 移动端 canvas 有总像素上限（iOS 约 1670 万），超过会直接 toBlob 失败 —— 长边封顶挡不住 4096x4096 这种方形图。
const ASSET_UPLOAD_MAX_PIXELS = 16 * 1000 * 1000;
// 体积已经不大的图不值得再走一遍解码 + 重编码（小图重编码有时反而更大）。
const ASSET_UPLOAD_MIN_SOURCE_BYTES = 256 * 1024;
// 压不到原图 90% 以下就沿用原图，避免"压完更大"。
const ASSET_UPLOAD_MIN_GAIN = 0.9;
// 不能走 canvas 重编码的格式：GIF 会丢动画帧，SVG 会丢矢量。
const ASSET_UPLOAD_PASSTHROUGH_TYPES = new Set(["image/gif", "image/svg+xml"]);

export type CompressedImage = { blob: Blob; width: number; height: number; mimeType: string; bytes: number };

/**
 * 上传前的画布重编码：统一输出 WebP（实测比同质量 JPEG 再小 10–20%，且完整保留透明通道），
 * 长边不超过 maxEdge，超出字节预算就逐级降质、最后才降尺寸（先保细节，再让体积）。
 * 返回 null 表示"别压"——调用方原样上传，服务端仍按原 MIME 存。
 */
export async function compressImageBlobForUpload(blob: Blob, options: { maxEdge?: number; quality?: number; maxBytes?: number } = {}): Promise<CompressedImage | null> {
    if (!blob.type.startsWith("image/") || ASSET_UPLOAD_PASSTHROUGH_TYPES.has(blob.type.toLowerCase())) return null;
    if (blob.size <= ASSET_UPLOAD_MIN_SOURCE_BYTES) return null;
    let bitmap: ImageBitmap;
    try {
        // createImageBitmap 默认按 EXIF 方向摆正，画到 canvas 上就把正确方向固化了（手机竖拍照片不会躺倒）。
        bitmap = await createImageBitmap(blob);
    } catch {
        // 浏览器解不出来的格式（罕见）不阻断上传，交给服务端存原件。
        return null;
    }
    try {
        const maxEdge = options.maxEdge ?? ASSET_UPLOAD_MAX_EDGE;
        const maxBytes = options.maxBytes ?? ASSET_UPLOAD_MAX_BYTES;
        const sourceWidth = bitmap.width || 1;
        const sourceHeight = bitmap.height || 1;
        // 长边与总像素两个上限取更严的那个：4096x4096=1677 万像素已贴着 iOS 上限。
        const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight), Math.sqrt(ASSET_UPLOAD_MAX_PIXELS / (sourceWidth * sourceHeight)));
        const baseWidth = Math.max(1, Math.round(sourceWidth * scale));
        const baseHeight = Math.max(1, Math.round(sourceHeight * scale));
        const plans = [
            { quality: options.quality ?? ASSET_UPLOAD_QUALITY, scale: 1 },
            { quality: 0.75, scale: 1 },
            { quality: 0.8, scale: 0.8 },
            { quality: 0.8, scale: 0.625 },
        ];
        let best: CompressedImage | null = null;
        for (const plan of plans) {
            const candidate = await encodeCanvasWebp(bitmap, baseWidth, baseHeight, plan.quality, plan.scale);
            if (!candidate) break;
            if (!best || candidate.bytes < best.bytes) best = candidate;
            if (best.bytes <= maxBytes) break;
        }
        if (!best || best.bytes >= blob.size * ASSET_UPLOAD_MIN_GAIN) return null;
        return best;
    } finally {
        bitmap.close();
    }
}

async function encodeCanvasWebp(bitmap: ImageBitmap, baseWidth: number, baseHeight: number, quality: number, scale: number): Promise<CompressedImage | null> {
    const width = Math.max(1, Math.round(baseWidth * scale));
    const height = Math.max(1, Math.round(baseHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, width, height);
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", quality));
    // 不支持 WebP 编码的浏览器会静默吐回 PNG（更大），体积判据自然会把它淘汰掉。
    if (!out) return null;
    return { blob: out, width, height, mimeType: out.type || "image/webp", bytes: out.size };
}

const DEFAULT_UPLOAD_MAX_EDGE = 2048;
const DEFAULT_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;
const MIN_UPLOAD_EDGE = 512;

/** 统一转成 PNG 并压到边长/体积上限内；部分网关会拒收过大或非 PNG 的编辑上传。 */
export async function normalizeImageDataUrlForUpload(dataUrl: string, options: { maxEdge?: number; maxBytes?: number; targetWidth?: number; targetHeight?: number } = {}) {
    const image = await loadImage(dataUrl);
    const sourceWidth = image.naturalWidth || image.width || 1024;
    const sourceHeight = image.naturalHeight || image.height || 1024;
    const maxEdge = options.maxEdge || DEFAULT_UPLOAD_MAX_EDGE;
    const maxBytes = options.maxBytes || DEFAULT_UPLOAD_MAX_BYTES;
    let width = options.targetWidth || sourceWidth;
    let height = options.targetHeight || sourceHeight;

    if (!options.targetWidth || !options.targetHeight) {
        const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
        width = Math.max(1, Math.round(sourceWidth * scale));
        height = Math.max(1, Math.round(sourceHeight * scale));
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
        const normalized = drawImageToPngDataUrl(image, width, height);
        const bytes = getDataUrlByteSize(normalized);
        if (bytes <= maxBytes || options.targetWidth || Math.max(width, height) <= MIN_UPLOAD_EDGE) {
            return { dataUrl: normalized, width, height, bytes, mimeType: "image/png" };
        }
        const scale = Math.max(0.5, Math.min(0.9, Math.sqrt(maxBytes / bytes) * 0.95));
        width = Math.max(MIN_UPLOAD_EDGE, Math.round(width * scale));
        height = Math.max(MIN_UPLOAD_EDGE, Math.round(height * scale));
    }

    const normalized = drawImageToPngDataUrl(image, width, height);
    return { dataUrl: normalized, width, height, bytes: getDataUrlByteSize(normalized), mimeType: "image/png" };
}

function loadImage(dataUrl: string) {
    return new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("参考图读取失败，请重新上传图片"));
        image.src = dataUrl;
    });
}

function drawImageToPngDataUrl(image: HTMLImageElement, width: number, height: number) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("参考图处理失败，请重新上传图片");
    context.drawImage(image, 0, 0, width, height);
    return canvas.toDataURL("image/png");
}

export function dataUrlToFile(image: ReferenceImage) {
    const [header, content] = image.dataUrl.split(",", 2);
    const mimeType = header.match(/data:(.*?);base64/)?.[1] || image.type || "image/png";
    const binary = atob(content || "");
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new File([bytes], image.name || "reference.png", { type: mimeType });
}
