import { useEffect, useState } from "react";
import { Button, Modal } from "antd";
import { Globe, WandSparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import type { AiPanoramaMode } from "@/lib/canvas/canvas-image-edit-prompts";

export function CanvasNodePanoramaDialog({ dataUrl, open, onClose, onConfirm }: { dataUrl: string; open: boolean; onClose: () => void; onConfirm: (mode: AiPanoramaMode) => void }) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const isDark = colorTheme === "dark";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";
    const [mode, setMode] = useState<AiPanoramaMode>("sphere");

    useEffect(() => {
        if (open) setMode("sphere");
    }, [dataUrl, open]);

    return (
        <Modal
            title={null}
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={520}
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
                            <Globe className="size-3.5" />
                        </span>
                        <span className="text-[15px] font-semibold tracking-tight" style={{ color: theme.node.text }}>
                            {t("canvas.editors.panoramaTitle")}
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
                <div className="grid place-items-center overflow-hidden bg-black/5 dark:bg-white/[0.03] p-3">
                    <img src={dataUrl} alt="" className="max-h-56 object-contain" draggable={false} />
                </div>
                <SlidingTabs
                    size="sm"
                    fullWidth
                    value={mode}
                    onChange={(value) => setMode(value as AiPanoramaMode)}
                    items={[
                        { key: "sphere", label: t("canvas.editors.panoramaSphere") },
                        { key: "cylinder", label: t("canvas.editors.panoramaCylinder") },
                    ]}
                />
                <div className="flex items-center justify-end gap-2 border-t pt-3.5" style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}>
                    <SurfaceButton size="sm" variant="secondary" onClick={onClose}>
                        {t("common.cancel", { defaultValue: "取消" })}
                    </SurfaceButton>
                    <Button type="primary" icon={<WandSparkles className="size-3.5" />} onClick={() => onConfirm(mode)}>
                        {t("canvas.editors.aiGenerate")}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
