import { useEffect, useMemo, useState } from "react";
import { Button, Image, Modal, Tooltip } from "antd";
import { Check, LoaderCircle, Scissors, X, ZoomIn } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { LocalToolSetupGuide } from "@/components/layout/model-setup-guide";
import { SettingsOptionTile, SettingsSection } from "@/components/settings-panel-primitives";
import { canvasThemes } from "@/lib/canvas-theme";
import { readImageMeta } from "@/lib/image-utils";
import { readSmartToolPrefs, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimateToolPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import {
    MATTING_MODEL_OPTIONS,
    ensureMattingBackend,
    fetchMattingModels,
    type MattingModelId,
    type MattingModelStatus,
} from "@/services/api/matting";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

export type CanvasImageMattingParams = {
    model: MattingModelId;
};

const defaultParams: CanvasImageMattingParams = { model: "lucida" };

/**
 * 去背景弹窗（极简可视化重构版）：
 * - 左图全高点击放大，左下磨砂胶囊直接展示「原尺寸 · PNG」（去掉冗余输出尺寸卡与长段解释废话）；
 * - 右栏 3 张直选模型卡片替代下拉框，1 击即选、悬停看简介、零多余文字噪音。
 */
export function CanvasNodeMattingDialog({
    dataUrl,
    open,
    onClose,
    onConfirm,
}: {
    dataUrl: string;
    open: boolean;
    onClose: () => void;
    onConfirm: (params: CanvasImageMattingParams) => void;
}) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];

    const [params, setParams] = useState<CanvasImageMattingParams>(defaultParams);
    const [image, setImage] = useState<{ width: number; height: number } | null>(null);
    const [previewOpen, setPreviewOpen] = useState(false);
    const [backendStatus, setBackendStatus] = useState<"idle" | "starting" | "ready" | "error">("idle");
    const [backendMessage, setBackendMessage] = useState("");
    const [models, setModels] = useState<MattingModelStatus[]>([]);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    useEffect(() => {
        if (!open || !creditsEnabled) return;
        let cancelled = false;
        void fetchPriceRules()
            .then((rules) => {
                if (!cancelled) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [open, creditsEnabled]);

    const estimatedPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length) return null;
        return estimateToolPoints(priceRules, "matting");
    }, [creditsEnabled, priceRules]);
    const creditsInsufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;

    const readySet = useMemo(() => new Set(models.filter((item) => item.ready).map((item) => item.id)), [models]);
    const noWeight = models.length > 0 && !readySet.has(params.model);

    useEffect(() => {
        if (!open) return;
        const prefs = readSmartToolPrefs("matting");
        const savedModel = MATTING_MODEL_OPTIONS.some((item) => item.id === prefs.model)
            ? (prefs.model as MattingModelId)
            : defaultParams.model;
        setParams({ model: savedModel });
        setImage(null);
        setPreviewOpen(false);
        setModels([]);
    }, [dataUrl, open]);

    useEffect(() => {
        if (!open) return;
        void readImageMeta(dataUrl).then(setImage);
    }, [dataUrl, open]);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        void fetchMattingModels()
            .then((list) => {
                if (!cancelled) setModels(list);
            })
            .catch(() => {
                if (!cancelled) setModels([]);
            });
        return () => {
            cancelled = true;
        };
    }, [open]);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setBackendStatus("starting");
        setBackendMessage("");
        ensureMattingBackend()
            .then(() => {
                if (!cancelled) setBackendStatus("ready");
            })
            .catch((backendError) => {
                if (cancelled) return;
                setBackendStatus("error");
                setBackendMessage(backendError instanceof Error ? backendError.message : String(backendError));
            });
        return () => {
            cancelled = true;
        };
    }, [open]);

    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";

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
            styles={{
                container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                body: { padding: "16px 18px" },
            }}
        >
            <div className="flex flex-col gap-4" data-canvas-no-zoom>
                {/* 头部 */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span
                            className="flex size-7 items-center justify-center rounded-lg"
                            style={{ background: subtleBtnBg, color: theme.node.text }}
                        >
                            <Scissors className="size-4" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: theme.node.text }}>
                            {t("canvas.editors.mattingTitle")}
                        </span>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t("common.close")}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                        style={{ color: theme.node.muted }}
                    >
                        <X className="size-4" />
                    </button>
                </div>

                {/* 主体：左全高预览（左下尺寸 · PNG 胶囊）+ 右 3 张直选模型卡 */}
                <div className="grid items-stretch gap-4 md:grid-cols-[minmax(280px,1fr)_300px]">
                    <div
                        role="button"
                        tabIndex={0}
                        onClick={() => setPreviewOpen(true)}
                        onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                setPreviewOpen(true);
                            }
                        }}
                        className="group relative min-h-[270px] cursor-zoom-in overflow-hidden rounded-[12px]"
                        style={{ background: panelBg, border: `1px solid ${theme.node.stroke}` }}
                    >
                        <img
                            src={dataUrl}
                            alt=""
                            draggable={false}
                            className="absolute inset-0 h-full w-full object-contain p-3 transition-transform duration-200 group-hover:scale-[1.015]"
                        />
                        {image ? (
                            <span
                                className="pointer-events-none absolute bottom-2.5 left-2.5 flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums"
                                style={{
                                    backgroundColor: "rgba(18,18,20,0.74)",
                                    border: "1px solid rgba(255,255,255,0.12)",
                                    color: "#f5f5f5",
                                    backdropFilter: "blur(8px)",
                                }}
                            >
                                <span>
                                    {image.width}×{image.height}
                                </span>
                                <span className="opacity-45">·</span>
                                <span className="opacity-85">PNG</span>
                            </span>
                        ) : null}
                        <span
                            className="pointer-events-none absolute right-2.5 top-2.5 flex size-7 items-center justify-center rounded-full opacity-0 transition-opacity group-hover:opacity-100"
                            style={{
                                backgroundColor: "rgba(18,18,20,0.72)",
                                color: "#f5f5f5",
                                backdropFilter: "blur(8px)",
                            }}
                        >
                            <ZoomIn className="size-3.5" />
                        </span>
                    </div>

                    <div className="flex flex-col justify-between gap-3">
                        <SettingsSection
                            title={t("canvas.editors.mattingModel")}
                            right={
                                <span className="inline-flex items-center gap-2">
                                    {backendStatus === "starting" ? (
                                        <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: theme.node.muted }}>
                                            <LoaderCircle className="size-3 animate-spin" />
                                            <span>预热中</span>
                                        </span>
                                    ) : null}
                                    <LocalToolSetupGuide kind="matting" compact />
                                </span>
                            }
                        >
                            <div className="flex flex-col gap-1.5">
                                {MATTING_MODEL_OPTIONS.map((item) => {
                                    const selected = params.model === item.id;
                                    const unavailable = models.length > 0 && !readySet.has(item.id);
                                    return (
                                        <Tooltip key={item.id} title={t(`canvas.editors.${item.hintKey}`)} placement="left">
                                            <SettingsOptionTile
                                                selected={selected}
                                                disabled={unavailable}
                                                onClick={() => {
                                                    const nextModel = item.id as MattingModelId;
                                                    setParams({ model: nextModel });
                                                    writeSmartToolPrefs("matting", { model: nextModel });
                                                }}
                                                className="!h-10 !justify-between !px-3.5 text-left"
                                            >
                                                <span className="truncate text-[13px]">{t(`canvas.editors.${item.labelKey}`)}</span>
                                                {selected ? <Check className="size-4 shrink-0" /> : null}
                                            </SettingsOptionTile>
                                        </Tooltip>
                                    );
                                })}
                            </div>

                            {noWeight ? (
                                <div className="rounded-[9px] border border-[#ef4444]/40 px-2.5 py-2 text-xs text-[#ef4444]">
                                    <div>{t("canvas.editors.mattingWeightMissing")}</div>
                                    <LocalToolSetupGuide kind="matting" />
                                </div>
                            ) : null}
                            {backendStatus === "error" ? (
                                <div className="rounded-[9px] border border-[#ef4444]/40 px-2.5 py-2 text-xs text-[#ef4444]">
                                    <div>{backendMessage}</div>
                                    <LocalToolSetupGuide kind="matting" />
                                </div>
                            ) : null}
                        </SettingsSection>
                    </div>
                </div>

                {/* 底栏 */}
                <div className="flex items-center justify-end gap-3">
                    {estimatedPoints != null ? (
                        <Tooltip
                            placement="top"
                            title={
                                creditsInsufficient
                                    ? `积分不足：本次去背景需 ${estimatedPoints} 积分，当前可用 ${creditsBalance} 积分`
                                    : estimatedPoints === 0
                                      ? "本次去背景免费"
                                      : `本次去背景消耗 ${estimatedPoints} 积分`
                            }
                        >
                            <span
                                className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${
                                    creditsInsufficient ? "text-[#dc2626]" : estimatedPoints === 0 ? "opacity-55" : "opacity-75"
                                }`}
                            >
                                <CreditSymbol className="text-[12px] leading-none" />
                                <span>{estimatedPoints}</span>
                            </span>
                        </Tooltip>
                    ) : null}
                    <Button
                        type="primary"
                        icon={<Scissors className="size-4" />}
                        disabled={!image || noWeight || creditsInsufficient}
                        onClick={() => onConfirm(params)}
                    >
                        {t("canvas.editors.matting")}
                    </Button>
                </div>
            </div>

            <div className="hidden">
                <Image
                    src={dataUrl}
                    alt=""
                    preview={{
                        open: previewOpen,
                        onOpenChange: (visible) => setPreviewOpen(visible),
                    }}
                />
            </div>
        </Modal>
    );
}
