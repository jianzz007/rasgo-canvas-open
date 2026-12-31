import { useEffect, useMemo, useState } from "react";
import { Button, Modal } from "antd";
import { ImagePlus, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { readImageMeta } from "@/lib/image-utils";
import { MAX_UPSCALE_LONG_EDGE, resolveUpscaleSize, type ImageUpscaleAlgorithm, type ImageUpscaleParams } from "@/lib/canvas/canvas-image-data";

export type CanvasImageUpscaleParams = ImageUpscaleParams;

const algorithms: ImageUpscaleAlgorithm[] = ["high", "bilinear", "nearest"];

const targetOptions = [
    { label: "1K", value: 1024 },
    { label: "2K", value: 2048 },
    { label: "4K", value: MAX_UPSCALE_LONG_EDGE },
];

const defaultParams: CanvasImageUpscaleParams = {
    targetLongEdge: 2048,
    algorithm: "high",
};

export function CanvasNodeUpscaleDialog({ dataUrl, open, onClose, onConfirm }: { dataUrl: string; open: boolean; onClose: () => void; onConfirm: (params: CanvasImageUpscaleParams) => void }) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const isDark = colorTheme === "dark";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";
    const [params, setParams] = useState<CanvasImageUpscaleParams>(defaultParams);
    const [image, setImage] = useState<{ width: number; height: number } | null>(null);
    const sourceLongEdge = image ? Math.max(image.width, image.height) : 0;
    const outputSize = useMemo(() => (image ? resolveUpscaleSize(image.width, image.height, params.targetLongEdge) : null), [image, params.targetLongEdge]);
    const canUpscale = Boolean(image && sourceLongEdge < params.targetLongEdge && params.targetLongEdge <= MAX_UPSCALE_LONG_EDGE);
    const reachedMax = Boolean(image && sourceLongEdge >= MAX_UPSCALE_LONG_EDGE);

    useEffect(() => {
        if (!open) return;
        setParams(defaultParams);
        setImage(null);
    }, [dataUrl, open]);

    useEffect(() => {
        if (!open) return;
        void readImageMeta(dataUrl).then(setImage);
    }, [dataUrl, open]);

    useEffect(() => {
        if (!image) return;
        const nextTarget = targetOptions.find((option) => sourceLongEdge < option.value)?.value || MAX_UPSCALE_LONG_EDGE;
        setParams((current) => ({ ...current, targetLongEdge: nextTarget }));
    }, [image, sourceLongEdge]);

    return (
        <Modal
            title={null}
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={720}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{ container: { padding: 0, overflow: "hidden", borderRadius: 16 }, body: { padding: "18px 20px" } }}
        >
            <div className="flex flex-col gap-4" data-canvas-no-zoom>
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span className="flex size-7 items-center justify-center rounded-lg" style={{ background: subtleBtnBg, color: theme.node.text }}>
                            <ImagePlus className="size-3.5" />
                        </span>
                        <span className="text-[15px] font-semibold tracking-tight" style={{ color: theme.node.text }}>
                            {t("canvas.editors.upscaleTitle")}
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
                <div className="grid gap-5 md:grid-cols-[minmax(240px,1fr)_320px]">
                    <div className="flex flex-col gap-2.5">
                        <div className="grid min-h-[260px] place-items-center overflow-hidden bg-black/5 dark:bg-white/[0.03] p-3">
                            <img src={dataUrl} alt="" className="max-h-[300px] max-w-full object-contain" draggable={false} />
                        </div>
                        <div className="flex items-center justify-between text-xs" style={{ color: theme.node.muted }}>
                            <span>{t("canvas.editors.source")}</span>
                            <span className="font-mono tabular-nums" style={{ color: theme.node.text }}>
                                {image ? `${image.width} × ${image.height} px` : t("canvas.editors.loading")}
                            </span>
                        </div>
                    </div>
                    <div className="flex flex-col gap-4">
                        <div className="space-y-2">
                            <div className="text-xs font-medium" style={{ color: theme.node.muted }}>{t("canvas.editors.targetPixels")}</div>
                            <SlidingTabs
                                size="sm"
                                fullWidth
                                value={String(params.targetLongEdge)}
                                onChange={(val) => {
                                    const next = Number(val);
                                    if (image && sourceLongEdge >= next) return;
                                    setParams((current) => ({ ...current, targetLongEdge: next }));
                                }}
                                items={targetOptions.map((option) => ({
                                    key: String(option.value),
                                    label: `${option.label} · ${option.value}`,
                                    disabled: Boolean(image && sourceLongEdge >= option.value),
                                }))}
                            />
                            {image && !canUpscale ? <div className="text-xs font-medium text-[#ef4444]">{reachedMax ? t("canvas.editors.maxReached") : t("canvas.editors.targetReached")}</div> : null}
                        </div>
                        <div className="space-y-2">
                            <div className="text-xs font-medium" style={{ color: theme.node.muted }}>{t("canvas.editors.algorithm")}</div>
                            <SlidingTabs
                                size="sm"
                                fullWidth
                                value={params.algorithm}
                                onChange={(val) => setParams((current) => ({ ...current, algorithm: val as ImageUpscaleAlgorithm }))}
                                items={algorithms.map((algorithm) => ({
                                    key: algorithm,
                                    label: t(`canvas.editors.${algorithm}`),
                                }))}
                            />
                        </div>
                        <div
                            className="flex items-center justify-between border-t pt-3.5 text-xs"
                            style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)", color: theme.node.muted }}
                        >
                            <span>{t("canvas.editors.outputSize")}</span>
                            <span className="font-mono font-semibold tabular-nums" style={{ color: theme.node.text }}>
                                {outputSize ? `${outputSize.width} × ${outputSize.height} px` : t("canvas.editors.unknown")}
                            </span>
                        </div>
                    </div>
                </div>
                <div className="flex items-center justify-end gap-2 border-t pt-3.5" style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}>
                    <SurfaceButton size="sm" variant="secondary" onClick={onClose}>
                        {t("common.cancel", { defaultValue: "取消" })}
                    </SurfaceButton>
                    <Button type="primary" icon={<ImagePlus className="size-3.5" />} disabled={!canUpscale} onClick={() => onConfirm(params)}>
                        {t("canvas.editors.upscale")}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
