import { useEffect, useState } from "react";
import { Button, Modal, Slider, Switch } from "antd";
import { Film, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

export type ShotAnalysisOptions = {
    /** 切镜灵敏度：宽松漏切少错切、严格切得更碎。映射到服务端的阈值倍率。 */
    sensitivity: "loose" | "standard" | "strict";
    /** 出节点后是否用视觉模型逐镜头标注（景别/机角/运镜/描述）。 */
    annotate: boolean;
    /** 最长按多少秒的镜头最小间隔切（防止碎片化）。 */
    minShotSeconds: number;
};

export function CanvasNodeShotAnalysisDialog({
    open,
    onClose,
    onConfirm,
}: {
    open: boolean;
    onClose: () => void;
    onConfirm: (options: ShotAnalysisOptions) => void;
}) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const isDark = colorTheme === "dark";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";
    const [sensitivity, setSensitivity] = useState<ShotAnalysisOptions["sensitivity"]>("standard");
    const [annotate, setAnnotate] = useState(true);
    const [minShotSeconds, setMinShotSeconds] = useState(1);

    useEffect(() => {
        if (open) {
            setSensitivity("standard");
            setAnnotate(true);
            setMinShotSeconds(1);
        }
    }, [open]);

    return (
        <Modal
            title={null}
            open={open}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={460}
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
                            <Film className="size-3.5" />
                        </span>
                        <span className="text-[15px] font-semibold tracking-tight" style={{ color: theme.node.text }}>
                            {t("canvas.editors.shotAnalysisTitle")}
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

                <div className="space-y-4">
                    <div className="space-y-2">
                        <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                            {t("canvas.editors.shotSensitivity")}
                        </span>
                        <SlidingTabs
                            size="sm"
                            fullWidth
                            value={sensitivity}
                            onChange={(value) => setSensitivity(value as ShotAnalysisOptions["sensitivity"])}
                            items={[
                                { key: "loose", label: t("canvas.editors.shotSensitivityLoose") },
                                { key: "standard", label: t("canvas.editors.shotSensitivityStandard") },
                                { key: "strict", label: t("canvas.editors.shotSensitivityStrict") },
                            ]}
                        />
                    </div>

                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <span className="font-medium" style={{ color: theme.node.muted }}>
                                {t("canvas.editors.shotMinSeconds")}
                            </span>
                            <span className="font-mono tabular-nums" style={{ color: theme.node.text }}>
                                {minShotSeconds.toFixed(1)}s
                            </span>
                        </div>
                        <Slider min={0.5} max={5} step={0.5} value={minShotSeconds} onChange={setMinShotSeconds} tooltip={{ open: false }} />
                    </div>

                    <div
                        className="flex items-center justify-between gap-3 border-t pt-4"
                        style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}
                    >
                        <span className="text-[13px] font-medium" style={{ color: theme.node.text }}>
                            AI 镜头标注
                        </span>
                        <Switch size="small" checked={annotate} onChange={setAnnotate} />
                    </div>
                </div>

                <div className="flex items-center justify-end gap-2 border-t pt-3.5" style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}>
                    <SurfaceButton size="sm" variant="secondary" onClick={onClose}>
                        {t("common.cancel", { defaultValue: "取消" })}
                    </SurfaceButton>
                    <Button
                        type="primary"
                        icon={<Film className="size-3.5" />}
                        onClick={() => onConfirm({ sensitivity, annotate, minShotSeconds })}
                    >
                        {t("canvas.editors.shotConfirm")}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
