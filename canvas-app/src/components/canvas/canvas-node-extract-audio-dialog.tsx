import { useEffect, useState } from "react";
import { Button, Modal } from "antd";
import { AudioLines, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

export type ExtractAudioFormat = "original" | "mp3" | "wav";

/** 提取音轨的输出格式。original=按源编码流复制（不重编码，速度最快不损音质）。 */
export function CanvasNodeExtractAudioDialog({
    open,
    onClose,
    onConfirm,
}: {
    open: boolean;
    onClose: () => void;
    onConfirm: (format: ExtractAudioFormat) => void;
}) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const isDark = colorTheme === "dark";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";
    const [format, setFormat] = useState<ExtractAudioFormat>("original");

    useEffect(() => {
        if (open) setFormat("original");
    }, [open]);

    return (
        <Modal
            title={null}
            open={open}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={400}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{ container: { padding: 0, overflow: "hidden", borderRadius: 16 }, body: { padding: "18px 20px" } }}
        >
            <div className="flex flex-col gap-5" data-canvas-no-zoom>
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span className="flex size-7 items-center justify-center rounded-lg" style={{ background: subtleBtnBg, color: theme.node.text }}>
                            <AudioLines className="size-3.5" />
                        </span>
                        <span className="text-[15px] font-semibold tracking-tight" style={{ color: theme.node.text }}>
                            {t("canvas.editors.extractAudioTitle")}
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

                <div className="space-y-2">
                    <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                        {t("canvas.editors.extractAudioFormat")}
                    </span>
                    <SlidingTabs
                        size="sm"
                        fullWidth
                        value={format}
                        onChange={(value) => setFormat(value as ExtractAudioFormat)}
                        items={[
                            { key: "original", label: t("canvas.editors.extractAudioFormatOriginal") },
                            { key: "mp3", label: t("canvas.editors.extractAudioFormatMp3") },
                            { key: "wav", label: t("canvas.editors.extractAudioFormatWav") },
                        ]}
                    />
                </div>

                <div className="flex items-center justify-end gap-2 border-t pt-3.5" style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}>
                    <SurfaceButton size="sm" variant="secondary" onClick={onClose}>
                        {t("common.cancel", { defaultValue: "取消" })}
                    </SurfaceButton>
                    <Button
                        type="primary"
                        icon={<AudioLines className="size-3.5" />}
                        onClick={() => onConfirm(format)}
                    >
                        提取
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
