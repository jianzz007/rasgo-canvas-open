import { useRef, useState } from "react";
import { Image as AntImage, message, Tooltip } from "antd";
import { ImagePlus, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { mapWithConcurrency } from "@/lib/async-pool";
import { uploadImage } from "@/services/image-storage";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

// 面板内上传参考图上限：与画布"输入素材上限 8"的既有约定一致。
export const PANEL_UPLOAD_LIMIT = 8;

// 并发上传数。取 3 而不是更大：浏览器对同一 host 的 HTTP/1.1 连接上限是 6，而画布本身还要
// 拉缩略图、发心跳；占满连接池会把画布交互挤住。实测经隧道 4×1MB：串行 15.6–16.8s，
// 4 路并发 4.1–8.9s —— 3 路已能拿到大部分收益。
const PANEL_UPLOAD_CONCURRENCY = 3;

export type PanelUploadedImage = {
    id: string;
    label: string;
    url: string;
    storageKey: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

type Props = {
    images: PanelUploadedImage[];
    onChange: (images: PanelUploadedImage[]) => void;
    disabled?: boolean;
    /** 该节点模型允许的参考图上限，缺省为面板通用上限 */
    limit?: number;
};

// 图片节点提示词面板顶部的上传参考图区：上传 → 自动编号（图片1、图片2…）→ 缩略图卡片
// （左上角名称 / 右上角 X 移除）。删除后剩余图片自动顺延重排；生成时并入参考图列表。
export function CanvasPanelUploads({ images, onChange, disabled, limit = PANEL_UPLOAD_LIMIT }: Props) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const inputRef = useRef<HTMLInputElement>(null);
    const [uploading, setUploading] = useState(false);
    // 上传中的占位卡片：先按文件数铺出同样数量的闪烁方块，每传完一张就换掉一个。
    // 没有它的话，外网传大图那几十秒里这条区域只有「+」按钮在闪，看不出传了几张、还差几张。
    const [pendingLabels, setPendingLabels] = useState<string[]>([]);

    const openPicker = () => inputRef.current?.click();

    const handleFiles = async (files: FileList | null) => {
        const picked = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        if (!picked.length) return;
        const remaining = limit - images.length;
        if (remaining <= 0) {
            message.warning(t("canvas.promptPanel.uploads.limitReached", { count: limit }));
            return;
        }
        const accepted = picked.slice(0, remaining);
        if (picked.length > accepted.length) message.warning(t("canvas.promptPanel.uploads.limitReached", { count: limit }));
        setPendingLabels(accepted.map((_, index) => imageReferenceLabel(images.length + index)));
        setUploading(true);

        // 按**文件下标**收集结果，而不是按完成顺序 append：并发上传时完成顺序是乱的，
        // 直接 push 会让「图1/图2」的编号跟用户选文件的顺序对不上。
        const slots: Array<PanelUploadedImage | null> = new Array(accepted.length).fill(null);
        let failed = 0;
        const publish = () => {
            onChange([...images, ...slots.filter((item): item is PanelUploadedImage => Boolean(item))]);
            // 占位卡片只保留还没传完的那些（顺序仍是文件顺序）。
            setPendingLabels(slots.map((item, index) => (item ? null : imageReferenceLabel(images.length + index))).filter((label): label is string => Boolean(label)));
        };

        try {
            // 并发上传：此前是串行 for，N 张图要付 N 次「请求→落盘→响应」的完整往返。
            // 实测经隧道 4×1MB：串行 15.6–16.8s，4 路并发 4.1–8.9s。
            await mapWithConcurrency(accepted, PANEL_UPLOAD_CONCURRENCY, async (file, index) => {
                try {
                    const item = await uploadImage(file);
                    slots[index] = {
                        id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
                        label: imageReferenceLabel(images.length + index),
                        url: item.url,
                        storageKey: item.storageKey,
                        width: item.width,
                        height: item.height,
                        bytes: item.bytes,
                        mimeType: item.mimeType,
                    };
                } catch {
                    // 单张失败不拖累其余几张（串行时代一张失败会整批中止）。
                    failed += 1;
                }
                publish();
            });
        } finally {
            setUploading(false);
            setPendingLabels([]);
            if (inputRef.current) inputRef.current.value = "";
        }
        if (failed) message.error(t("canvas.promptPanel.uploads.uploadFailed"));
    };

    const removeImage = (id: string) => {
        // 删除后剩余图片按当前顺序重新编号（图片1、图片2…自动顺延）。
        onChange(images.filter((image) => image.id !== id).map((image, index) => ({ ...image, label: imageReferenceLabel(index) })));
    };

    return (
        <div className="flex flex-wrap items-center gap-2" data-canvas-no-zoom>
            {images.map((image, index) => (
                <div key={image.id} className="group relative size-14 shrink-0 overflow-hidden rounded-lg border" style={{ borderColor: theme.toolbar.border }}>
                    <AntImage
                        src={image.url}
                        alt={image.label}
                        className="size-full object-cover"
                        preview={{ mask: null }}
                        width={56}
                        height={56}
                    />
                    <span
                        className="absolute left-0 top-0 rounded-br-md px-1 py-px text-[10px] leading-tight font-medium"
                        style={{ background: "rgba(0,0,0,0.55)", color: "#fff" }}
                    >
                        {image.label}
                    </span>
                    <button
                        type="button"
                        className="absolute right-0 top-0 grid size-4 place-items-center rounded-bl-md text-white transition hover:bg-red-500"
                        style={{ background: "rgba(0,0,0,0.4)" }}
                        aria-label={t("canvas.promptPanel.uploads.remove")}
                        onClick={() => removeImage(image.id)}
                    >
                        <X className="size-3" style={{ color: "#ffffff" }} strokeWidth={2.5} />
                    </button>
                    <span className="sr-only">{index}</span>
                </div>
            ))}
            {pendingLabels.map((label, index) => (
                <div key={`${label}-${index}`} className="relative size-14 shrink-0 animate-pulse overflow-hidden rounded-lg border" style={{ borderColor: theme.toolbar.border, background: theme.node.fill }} aria-label={t("canvas.node.uploading")}>
                    <span className="absolute left-0 top-0 rounded-br-md px-1 py-px text-[10px] leading-tight font-medium" style={{ background: "rgba(0,0,0,0.35)", color: "#fff" }}>
                        {label}
                    </span>
                </div>
            ))}
            <Tooltip title={t("canvas.promptPanel.uploads.upload")}>
                <button
                    type="button"
                    className="grid size-14 shrink-0 place-items-center rounded-lg border border-dashed transition hover:opacity-80"
                    style={{ borderColor: theme.toolbar.border, color: theme.node.placeholder }}
                    disabled={disabled || uploading || images.length >= limit}
                    aria-label={t("canvas.promptPanel.uploads.upload")}
                    onClick={openPicker}
                >
                    <ImagePlus className={`size-5 ${uploading ? "animate-pulse" : ""}`} />
                </button>
            </Tooltip>
            <input
                ref={inputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => void handleFiles(event.target.files)}
            />
        </div>
    );
}

export async function panelUploadsToReferenceImages(images: PanelUploadedImage[]) {
    const { imageToDataUrl } = await import("@/services/image-storage");
    return Promise.all(
        images.map(async (image) => ({
            id: image.id,
            name: `${image.label}.png`,
            type: image.mimeType || "image/png",
            dataUrl: await imageToDataUrl({ storageKey: image.storageKey, url: image.url }),
            url: image.url,
            storageKey: image.storageKey,
        })),
    );
}

export function panelUploadLabels(images: PanelUploadedImage[]) {
    return images.map((image) => image.label);
}
