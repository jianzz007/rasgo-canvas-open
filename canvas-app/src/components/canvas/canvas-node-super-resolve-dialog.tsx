import { useEffect, useMemo, useState } from "react";
import { Button, Image, Input, InputNumber, Modal, Select, Slider, Switch, Tooltip } from "antd";
import { Check, ChevronDown, ChevronRight, LoaderCircle, Sparkles, X, ZoomIn } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { LocalToolSetupGuide } from "@/components/layout/model-setup-guide";
import { SettingsOptionTile, SettingsSection, SettingsSegmented } from "@/components/settings-panel-primitives";
import { canvasThemes } from "@/lib/canvas-theme";
import { readImageMeta } from "@/lib/image-utils";
import { readSmartToolPrefs, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimateToolPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import {
    UPSCALE_MAX_LONG_EDGE,
    UPSCALE_MIN_LONG_EDGE,
    VISIBLE_UPSCALE_MODEL_OPTIONS,
    UPSCALE_V3_DEFAULT_PARAMS,
    ensureUpscaleBackend,
    maxLongEdgeForModel,
    type UpscaleExtraParams,
    type UpscaleModelId,
    type UpscaleParams,
} from "@/services/api/upscale";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

export type CanvasImageSuperResolveParams = UpscaleParams;

/** 简明卡片展示：短模型名 + 轻量用途备注（零截断、一眼懂适用场景） */
const SUPER_RESOLVE_CARD_COPY: Record<UpscaleModelId, { nameZh: string; tagZh: string; nameEn: string; tagEn: string }> = {
    x4plus: { nameZh: "ESRGAN", tagZh: "通用照片", nameEn: "ESRGAN", tagEn: "General" },
    anime: { nameZh: "ESRGAN", tagZh: "动漫插画", nameEn: "ESRGAN", tagEn: "Anime" },
    "hat-sharper": { nameZh: "HAT", tagZh: "更锐清晰", nameEn: "HAT", tagEn: "Sharper" },
    hat: { nameZh: "HAT", tagZh: "自然保真", nameEn: "HAT", tagEn: "Fidelity" },
    osediff: { nameZh: "OSEDiff", tagZh: "人像质感", nameEn: "OSEDiff", tagEn: "Texture" },
    adcsr: { nameZh: "AdcSR", tagZh: "图文综合", nameEn: "AdcSR", tagEn: "Balanced" },
    "sr-v3": { nameZh: "超分 V3", tagZh: "画质重建 · 最高 6K", nameEn: "SR V3", tagEn: "Rebuild · 6K" },
};

const targetOptions = [
    { label: "2K", sub: "2048px", value: 2048 },
    { label: "4K", sub: "4096px", value: UPSCALE_MAX_LONG_EDGE },
];

const megapixelOptions = [
    { label: "0.3 MP", value: 0.3 },
    { label: "1 MP", value: 1 },
    { label: "2 MP", value: 2 },
    { label: "4 MP", value: 4 },
];

const freshDefaultParams = (): CanvasImageSuperResolveParams => ({
    model: "x4plus",
    targetLongEdge: UPSCALE_MAX_LONG_EDGE,
    extra: { ...UPSCALE_V3_DEFAULT_PARAMS },
});

function resolveOutputSize(width: number, height: number, targetLongEdge: number, maxLongEdge: number) {
    const longEdge = Math.max(1, width, height);
    const scale = Math.min(targetLongEdge, maxLongEdge) / longEdge;
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * AI 超分弹窗（极简可视化重构版）：
 * - 左图全高点击放大，左下磨砂胶囊直接展示「原图 → 目标输出尺寸」（省去冗余输出尺寸卡片）；
 * - 右栏纯平 2K/4K 分段器 + 2 列可视化模型点选网格（悬停看用途说明，零大段废话）；
 * - 后端仅在冷启动/报错时低调提示，正常就绪零文字噪音。
 */
export function CanvasNodeSuperResolveDialog({
    dataUrl,
    open,
    onClose,
    onConfirm,
}: {
    dataUrl: string;
    open: boolean;
    onClose: () => void;
    onConfirm: (params: CanvasImageSuperResolveParams) => void;
}) {
    const { t, i18n } = useTranslation();
    const isEn = i18n.language === "en-US";
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];

    const [params, setParams] = useState<CanvasImageSuperResolveParams>(freshDefaultParams);
    const [image, setImage] = useState<{ width: number; height: number } | null>(null);
    const [previewOpen, setPreviewOpen] = useState(false);
    const [backendStatus, setBackendStatus] = useState<"idle" | "starting" | "ready" | "error">("idle");
    const [backendMessage, setBackendMessage] = useState("");
    const [advancedOpen, setAdvancedOpen] = useState(false);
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
        return estimateToolPoints(priceRules, "upscale");
    }, [creditsEnabled, priceRules]);
    const creditsInsufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;

    const activeModelOption = useMemo(
        () => VISIBLE_UPSCALE_MODEL_OPTIONS.find((item) => item.id === params.model) ?? VISIBLE_UPSCALE_MODEL_OPTIONS[0],
        [params.model],
    );
    const isV3 = activeModelOption.backend === "comfy";
    const modelMaxLongEdge = maxLongEdgeForModel(params.model);
    const extra: UpscaleExtraParams = params.extra ?? UPSCALE_V3_DEFAULT_PARAMS;
    const patchExtra = (patch: Partial<UpscaleExtraParams>) =>
        setParams((current) => ({ ...current, extra: { ...(current.extra ?? UPSCALE_V3_DEFAULT_PARAMS), ...patch } }));

    useEffect(() => {
        if (!open) return;
        const base = freshDefaultParams();
        const prefs = readSmartToolPrefs("superResolve");
        const savedModel = VISIBLE_UPSCALE_MODEL_OPTIONS.some((item) => item.id === prefs.model)
            ? (prefs.model as UpscaleModelId)
            : base.model;
        const cap = maxLongEdgeForModel(savedModel);
        const savedTarget =
            typeof prefs.targetLongEdge === "number" && Number.isFinite(prefs.targetLongEdge)
                ? Math.max(UPSCALE_MIN_LONG_EDGE, Math.min(cap, Math.round(prefs.targetLongEdge)))
                : Math.min(base.targetLongEdge, cap);
        setParams({ ...base, model: savedModel, targetLongEdge: savedTarget });
        setImage(null);
        setPreviewOpen(false);
        setAdvancedOpen(false);
    }, [dataUrl, open]);

    useEffect(() => {
        if (!open) return;
        void readImageMeta(dataUrl).then(setImage);
    }, [dataUrl, open]);

    const alreadyReached = Boolean(image && Math.max(image.width, image.height) >= params.targetLongEdge);
    const outputSize = useMemo(
        () => (image ? resolveOutputSize(image.width, image.height, params.targetLongEdge, modelMaxLongEdge) : null),
        [image, params.targetLongEdge, modelMaxLongEdge],
    );

    useEffect(() => {
        if (!open) return;
        if (activeModelOption.backend === "ncnn" || activeModelOption.backend === "comfy") {
            setBackendStatus("idle");
            setBackendMessage("");
            return;
        }
        let cancelled = false;
        setBackendStatus("starting");
        setBackendMessage("");
        ensureUpscaleBackend(params.model)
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
    }, [open, params.model, activeModelOption.backend]);

    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";

    const selectModel = (nextModel: UpscaleModelId) => {
        const cap = maxLongEdgeForModel(nextModel);
        setParams((current) => {
            const nextTarget = Math.min(current.targetLongEdge, cap);
            writeSmartToolPrefs("superResolve", { model: nextModel, targetLongEdge: nextTarget });
            return { ...current, model: nextModel, targetLongEdge: nextTarget };
        });
    };

    return (
        <Modal
            title={null}
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={792}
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
                            <Sparkles className="size-4" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: theme.node.text }}>
                            {t("canvas.editors.superResolveTitle")}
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

                {/* 主体：左全高预览（左下直接显 原图→目标尺寸）+ 右纯平分段与模型点选卡 */}
                <div className="grid items-stretch gap-4 md:grid-cols-[minmax(280px,1fr)_388px]">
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
                        className="group relative min-h-[340px] cursor-zoom-in overflow-hidden rounded-[12px]"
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
                                <span className="opacity-75">
                                    {image.width}×{image.height}
                                </span>
                                {outputSize && !alreadyReached ? (
                                    <>
                                        <span className="opacity-45">→</span>
                                        <span>
                                            {outputSize.width}×{outputSize.height}
                                        </span>
                                    </>
                                ) : null}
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
                        <div className="flex flex-col gap-3">
                            {/* 1. 目标尺寸（原生 SlidingTabs 260ms 平滑位移滑块） */}
                            <SettingsSection title={t("canvas.editors.targetPixels")}>
                                <SettingsSegmented
                                    value={String(params.targetLongEdge)}
                                    onChange={(val) => {
                                        const nextTarget = Number(val);
                                        setParams((current) => ({ ...current, targetLongEdge: nextTarget }));
                                        writeSmartToolPrefs("superResolve", { targetLongEdge: nextTarget });
                                    }}
                                    items={targetOptions.map((option) => ({
                                        key: String(option.value),
                                        label: (
                                            <span className="inline-flex items-center gap-1.5">
                                                <span>{option.label}</span>
                                                <span className="opacity-65">{option.sub}</span>
                                            </span>
                                        ),
                                    }))}
                                />
                                {alreadyReached ? (
                                    <div className="text-xs font-medium text-[#ef4444]">
                                        {params.targetLongEdge >= UPSCALE_MAX_LONG_EDGE
                                            ? t("canvas.editors.maxReached")
                                            : t("canvas.editors.targetReached")}
                                    </div>
                                ) : null}
                            </SettingsSection>

                            {/* 2. 可视化模型点选网格（对齐画布节点 SettingsOptionTile 柔灰高亮） */}
                            <SettingsSection
                                title={t("canvas.editors.superResolveModel")}
                                right={
                                    <span className="inline-flex items-center gap-2">
                                        {backendStatus === "starting" ? (
                                            <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: theme.node.muted }}>
                                                <LoaderCircle className="size-3 animate-spin" />
                                                <span>预热中</span>
                                            </span>
                                        ) : null}
                                        <LocalToolSetupGuide kind="upscale" compact />
                                    </span>
                                }
                            >
                                <div className="grid grid-cols-2 gap-[5px]">
                                    {VISIBLE_UPSCALE_MODEL_OPTIONS.map((item, idx) => {
                                        const selected = params.model === item.id;
                                        const spanFull = VISIBLE_UPSCALE_MODEL_OPTIONS.length % 2 === 1 && idx === VISIBLE_UPSCALE_MODEL_OPTIONS.length - 1;
                                        const copy = SUPER_RESOLVE_CARD_COPY[item.id];
                                        const mainName = copy ? (isEn ? copy.nameEn : copy.nameZh) : t(`canvas.editors.${item.labelKey}`);
                                        const noteTag = copy ? (isEn ? copy.tagEn : copy.tagZh) : "";
                                        return (
                                            <Tooltip key={item.id} title={t(`canvas.editors.${item.hintKey}`)} placement="top">
                                                <SettingsOptionTile
                                                    selected={selected}
                                                    onClick={() => selectModel(item.id)}
                                                    className={`!h-9 !justify-between !px-2.5 text-left ${spanFull ? "col-span-2" : ""}`}
                                                >
                                                    <span className="flex min-w-0 items-baseline gap-1.5 truncate">
                                                        <span className="shrink-0">{mainName}</span>
                                                        {noteTag ? (
                                                            <span className="truncate text-[11px] font-normal opacity-55">
                                                                {noteTag}
                                                            </span>
                                                        ) : null}
                                                    </span>
                                                    {selected ? <Check className="size-3.5 shrink-0" /> : null}
                                                </SettingsOptionTile>
                                            </Tooltip>
                                        );
                                    })}
                                </div>
                                {backendStatus === "error" ? (
                                    <div className="rounded-[9px] border border-[#ef4444]/40 px-2.5 py-2 text-xs text-[#ef4444]">
                                        <div>{backendMessage}</div>
                                        <LocalToolSetupGuide kind="upscale" />
                                    </div>
                                ) : null}
                            </SettingsSection>

                            {/* 3. 超分 V3 专属参数（仅选中 V3 时出现，紧凑无废话） */}
                            {isV3 ? (
                                <div className="flex flex-col gap-2.5 rounded-[12px] p-3" style={{ background: panelBg }}>
                                    <div className="flex items-center justify-between text-xs">
                                        <span style={{ color: theme.node.muted }}>{t("canvas.editors.superResolveV3Strength")}</span>
                                        <span className="font-semibold tabular-nums" style={{ color: theme.node.text }}>
                                            {(extra.loraStrength ?? UPSCALE_V3_DEFAULT_PARAMS.loraStrength ?? 0.5).toFixed(2)}
                                        </span>
                                    </div>
                                    <Slider min={0} max={1} step={0.05} value={extra.loraStrength} onChange={(value) => patchExtra({ loraStrength: value })} className="!my-0" />
                                    <div className="flex items-center justify-between text-xs">
                                        <span style={{ color: theme.node.muted }}>{t("canvas.editors.superResolveTargetCustom")}</span>
                                        <div className="flex items-center gap-1.5">
                                            <InputNumber
                                                size="small"
                                                className="w-24"
                                                min={UPSCALE_MIN_LONG_EDGE}
                                                max={modelMaxLongEdge}
                                                step={256}
                                                value={params.targetLongEdge}
                                                onChange={(value) => {
                                                    if (typeof value !== "number") return;
                                                    setParams((current) => ({ ...current, targetLongEdge: value }));
                                                    writeSmartToolPrefs("superResolve", { targetLongEdge: value });
                                                }}
                                            />
                                            <span style={{ color: theme.node.muted }}>px</span>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        className="flex w-full cursor-pointer items-center gap-1 text-xs opacity-65 transition-opacity hover:opacity-95"
                                        onClick={() => setAdvancedOpen((value) => !value)}
                                    >
                                        {advancedOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                                        <span>{t("canvas.editors.superResolveV3Advanced")}</span>
                                    </button>
                                    {advancedOpen ? (
                                        <div className="flex flex-col gap-2 pt-0.5">
                                            <Input.TextArea rows={2} value={extra.prompt} onChange={(event) => patchExtra({ prompt: event.target.value })} />
                                            <div className="flex items-center justify-between text-xs">
                                                <span style={{ color: theme.node.muted }}>{t("canvas.editors.superResolveV3Megapixels")}</span>
                                                <Select className="w-24" size="small" value={extra.megapixels} onChange={(value) => patchExtra({ megapixels: value })} options={megapixelOptions} />
                                            </div>
                                            <div className="flex items-center justify-between text-xs">
                                                <span style={{ color: theme.node.muted }}>{t("canvas.editors.superResolveV3Seed")}</span>
                                                <div className="flex items-center gap-2">
                                                    <Switch
                                                        size="small"
                                                        checked={extra.seed === -1}
                                                        onChange={(checked) => patchExtra({ seed: checked ? -1 : Math.floor(Math.random() * 2147483647) })}
                                                    />
                                                    <InputNumber
                                                        size="small"
                                                        className="w-24"
                                                        min={0}
                                                        max={2147483647}
                                                        disabled={extra.seed === -1}
                                                        value={extra.seed === -1 ? null : extra.seed}
                                                        onChange={(value) => patchExtra({ seed: typeof value === "number" ? value : 0 })}
                                                    />
                                                </div>
                                            </div>
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>

                {/* 底栏 */}
                <div className="flex items-center justify-end gap-3">
                    {estimatedPoints != null ? (
                        <Tooltip
                            placement="top"
                            title={
                                creditsInsufficient
                                    ? `积分不足：本次超分需 ${estimatedPoints} 积分，当前可用 ${creditsBalance} 积分`
                                    : estimatedPoints === 0
                                      ? "本次超分免费"
                                      : `本次超分消耗 ${estimatedPoints} 积分`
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
                        icon={<Sparkles className="size-4" />}
                        disabled={!image || alreadyReached || creditsInsufficient}
                        onClick={() => onConfirm(params)}
                    >
                        {t("canvas.editors.superResolve")}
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
