import { useEffect, useMemo, useRef, useState, type CSSProperties, type WheelEvent } from "react";
import { App, Button, Dropdown, Image, Modal, Tooltip, type MenuProps } from "antd";
import { Check, ChevronDown, Layers, LoaderCircle, Plus, RotateCcw, Sparkles, X, ZoomIn } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsSection, SettingsSegmented } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { canvasThemes } from "@/lib/canvas-theme";
import {
    buildFallbackLayerPlan,
    clampLayerCount,
    LAYER_SPLIT_COUNT_OPTIONS,
    LAYER_SPLIT_DEFAULT_COUNT,
    planImageLayersWithVision,
    readStoredLayerVisionModel,
    saveStoredLayerVisionModel,
    selectLayeredPngDefaultModel,
    type CanvasLayerSplitParams,
    type LayerSplitItem,
} from "@/lib/canvas/canvas-layer-split";
import { readImageMeta } from "@/lib/image-utils";
import { readSmartToolPrefs, resolvePreferredImageModel, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimatePoints, estimateTextPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { canvasModelsByCapability, effectiveImageResolution, modelOptionLabel, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

export type { CanvasLayerSplitParams, LayerSplitItem };

const MINI_CHECKER_LIGHT: CSSProperties = {
    backgroundColor: "#f0f0f0",
    backgroundImage:
        "linear-gradient(45deg, #bdbdbd 25%, transparent 25%), linear-gradient(-45deg, #bdbdbd 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #bdbdbd 75%), linear-gradient(-45deg, transparent 75%, #bdbdbd 75%)",
    backgroundSize: "6px 6px",
    backgroundPosition: "0 0, 0 3px, 3px -3px, -3px 0",
};

const MINI_CHECKER_DARK: CSSProperties = {
    backgroundColor: "#2b2b31",
    backgroundImage:
        "linear-gradient(45deg, #777780 25%, transparent 25%), linear-gradient(-45deg, #777780 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #777780 75%), linear-gradient(-45deg, transparent 75%, #777780 75%)",
    backgroundSize: "6px 6px",
    backgroundPosition: "0 0, 0 3px, 3px -3px, -3px 0",
};

/**
 * 画布端「智能分层」弹窗（C+B 融合定稿：左栏纯享原图 + 右栏恒高页签工作台 + 短词元素胶囊）。
 * - 未手动修改/未点「AI 识别元素」时直接点「开始分层」→ 后台自动 AI 识别后出编组与节点；
 * - 点「AI 识别元素」或增删元素胶囊/修改内容 → 按编辑好的图层精准生成。
 */
export function CanvasNodeLayerSplitDialog({
    dataUrl,
    open,
    config,
    onMissingConfig,
    onClose,
    onConfirm,
}: {
    dataUrl: string;
    open: boolean;
    config?: AiConfig;
    onMissingConfig?: () => void;
    onClose: () => void;
    onConfirm: (params: CanvasLayerSplitParams) => void;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];

    const [count, setCount] = useState<number>(LAYER_SPLIT_DEFAULT_COUNT);
    const [layers, setLayers] = useState<LayerSplitItem[]>(() => buildFallbackLayerPlan(LAYER_SPLIT_DEFAULT_COUNT));
    // 当前选中的图层（0-based，默认选中最顶层前景 count - 1）。
    const [activeIdx, setActiveIdx] = useState<number>(LAYER_SPLIT_DEFAULT_COUNT - 1);
    const [customPlan, setCustomPlan] = useState(false);
    const [addingElement, setAddingElement] = useState(false);
    const [newElementText, setNewElementText] = useState("");
    const [previewOpen, setPreviewOpen] = useState(false);
    const [modelValue, setModelValue] = useState<string>("");
    const [visionModel, setVisionModel] = useState<string>("");
    const [resolution, setResolution] = useState<string>("auto");
    const [imageMeta, setImageMeta] = useState<{ width: number; height: number } | null>(null);
    const [planning, setPlanning] = useState(false);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const planAbortRef = useRef<AbortController | null>(null);
    const addInputRef = useRef<HTMLInputElement>(null);
    const tabsBarRef = useRef<HTMLDivElement>(null);

    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    useEffect(() => {
        if (!open) {
            planAbortRef.current?.abort();
            planAbortRef.current = null;
            return;
        }
        const prefs = readSmartToolPrefs("layerSplit");
        const initialCount = typeof prefs.count === "number" ? clampLayerCount(prefs.count) : LAYER_SPLIT_DEFAULT_COUNT;
        setCount(initialCount);
        setLayers(buildFallbackLayerPlan(initialCount));
        setActiveIdx(initialCount - 1);
        setCustomPlan(false);
        setAddingElement(false);
        setNewElementText("");
        setPreviewOpen(false);
        setPlanning(false);
        setImageMeta(null);
        if (config) {
            const availableImage = canvasModelsByCapability(config, "image");
            setModelValue(resolvePreferredImageModel(prefs.model, availableImage, selectLayeredPngDefaultModel(config)));
            // 默认「自动」：严格按原图尺寸输出；若上次主动选过分辨率则恢复记忆档位。
            setResolution(sanitizeResolutionPref(prefs.resolution) || "auto");
            const availableText = canvasModelsByCapability(config, "text");
            const storedVision = readStoredLayerVisionModel();
            if (storedVision && availableText.includes(storedVision)) {
                setVisionModel(storedVision);
            } else {
                setVisionModel(config.textModel || availableText[0] || config.model || "");
            }
        }
    }, [open, dataUrl]);

    useEffect(() => {
        if (addingElement) {
            addInputRef.current?.focus();
        }
    }, [addingElement]);

    useEffect(() => {
        if (!open || !dataUrl) return;
        let cancelled = false;
        void readImageMeta(dataUrl).then((meta) => {
            if (!cancelled) setImageMeta(meta);
        });
        return () => {
            cancelled = true;
        };
    }, [open, dataUrl]);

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

    const effectiveModel = modelValue || config?.imageModel || config?.model || "";
    const activeResolution = config ? effectiveImageResolution(config, effectiveModel, resolution) : (resolution === "8k" ? "4k" : resolution);
    const resolutionItems = getImageModelResolutionOptions(config, effectiveModel);
    const textModelOptions = useMemo(() => (config ? canvasModelsByCapability(config, "text") : []), [config]);
    const effectiveVisionModel = visionModel || config?.textModel || textModelOptions[0] || config?.model || "";
    const effectiveVisionLabel = useMemo(
        () => (config && effectiveVisionModel ? modelOptionLabel(config, effectiveVisionModel) : ""),
        [config, effectiveVisionModel],
    );
    const pricingResolution =
        activeResolution === "auto"
            ? imageMeta && imageMeta.width > 0 && imageMeta.height > 0
                ? `${imageMeta.width}x${imageMeta.height}`
                : undefined
            : activeResolution;

    const perLayerPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveModel) return null;
        return estimatePoints(priceRules, effectiveModel, pricingResolution);
    }, [creditsEnabled, priceRules, effectiveModel, pricingResolution]);

    const visionPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveVisionModel) return 0;
        return estimateTextPoints(priceRules, effectiveVisionModel);
    }, [creditsEnabled, priceRules, effectiveVisionModel]);

    // 仅当未提前识别且未自定义（autoPlan=true）时，点「开始分层」才会在后台触发 1 次 LLM 识图。
    const autoVisionPoints = !customPlan ? visionPoints : 0;
    const imageTotalPoints = perLayerPoints != null ? perLayerPoints * count : null;
    const totalPoints = imageTotalPoints != null ? imageTotalPoints + autoVisionPoints : null;
    const creditsInsufficient = totalPoints != null && totalPoints > 0 && creditsBalance < totalPoints;

    const safeActiveIdx = Math.max(0, Math.min(layers.length - 1, activeIdx));
    const activeLayer = layers[safeActiveIdx] || layers[0];

    const handleCountChange = (nextCount: number) => {
        const safe = clampLayerCount(nextCount);
        setCount(safe);
        writeSmartToolPrefs("layerSplit", { count: safe });
        setAddingElement(false);
        setNewElementText("");
        if (!customPlan) {
            setLayers(buildFallbackLayerPlan(safe));
            setActiveIdx(safe - 1);
            return;
        }
        setLayers((current) => {
            const fallback = buildFallbackLayerPlan(safe);
            return Array.from({ length: safe }, (_, idx) => {
                const existing = current[idx];
                if (existing) return { ...existing, index: idx + 1 };
                return { ...fallback[idx], index: idx + 1 };
            });
        });
        setActiveIdx((curr) => Math.min(curr, safe - 1));
    };

    const handleAnalyzeLayers = async (overrideVisionModel?: string) => {
        if (!config || !dataUrl || planning) return;
        const targetVision = (overrideVisionModel ?? effectiveVisionModel).trim();
        planAbortRef.current?.abort();
        const controller = new AbortController();
        planAbortRef.current = controller;
        setPlanning(true);
        setAddingElement(false);
        setNewElementText("");
        try {
            const result = await planImageLayersWithVision(config, dataUrl, count, {
                signal: controller.signal,
                visionModel: targetVision || undefined,
            });
            if (controller.signal.aborted) return;
            setLayers(result.layers);
            if (result.usedFallback) {
                if (result.reason === "no_model") {
                    message.warning("未找到可用的识别模型，请先配置文本模型");
                } else {
                    message.warning("AI 识别未成功，请重试或切换其他识别模型");
                }
            } else {
                setCustomPlan(true);
                message.success(`已识别 ${result.layers.length} 个图层元素`);
            }
        } catch {
            if (!controller.signal.aborted) {
                setLayers(buildFallbackLayerPlan(count));
                message.warning("AI 识别未成功，请重试或切换其他识别模型");
            }
        } finally {
            if (planAbortRef.current === controller) {
                planAbortRef.current = null;
                setPlanning(false);
            }
        }
    };

    const visionMenuItems = useMemo<MenuProps["items"]>(() => {
        if (!config || textModelOptions.length === 0) return [];
        return textModelOptions.map((value) => {
            const selected = value === effectiveVisionModel;
            return {
                key: value,
                label: (
                    <span className="flex items-center justify-between gap-4 text-xs">
                        <span className={selected ? "font-semibold" : ""}>{modelOptionLabel(config, value)}</span>
                        {selected ? <Check className="size-3.5 shrink-0 opacity-80" /> : null}
                    </span>
                ),
                onClick: () => {
                    setVisionModel(value);
                    saveStoredLayerVisionModel(value);
                },
            };
        });
    }, [config, textModelOptions, effectiveVisionModel]);

    const handleResetPlan = () => {
        planAbortRef.current?.abort();
        setPlanning(false);
        setCustomPlan(false);
        setAddingElement(false);
        setNewElementText("");
        setLayers(buildFallbackLayerPlan(count));
        setActiveIdx(count - 1);
    };

    const updateLayer = (layerIndexZeroBased: number, patch: Partial<LayerSplitItem>) => {
        setCustomPlan(true);
        setLayers((current) => current.map((item, idx) => (idx === layerIndexZeroBased ? { ...item, ...patch } : item)));
    };

    const commitNewElement = () => {
        const trimmed = newElementText.trim().slice(0, 18);
        setAddingElement(false);
        setNewElementText("");
        if (!trimmed || !activeLayer) return;
        if (activeLayer.elements.includes(trimmed)) return;
        updateLayer(safeActiveIdx, { elements: [...activeLayer.elements, trimmed] });
    };

    const removeElement = (tagIndex: number) => {
        if (!activeLayer) return;
        updateLayer(safeActiveIdx, {
            elements: activeLayer.elements.filter((_, idx) => idx !== tagIndex),
        });
    };

    const handleSubmit = () => {
        planAbortRef.current?.abort();
        onConfirm({
            count,
            layers: layers.slice(0, count).map((item, idx) => ({ ...item, index: idx + 1 })),
            autoPlan: !customPlan,
            model: effectiveModel || undefined,
            resolution: activeResolution,
            visionModel: effectiveVisionModel || undefined,
        });
    };

    const handleTabsWheel = (event: WheelEvent<HTMLDivElement>) => {
        const el = tabsBarRef.current;
        if (!el || el.scrollWidth <= el.clientWidth) return;
        const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
        if (delta !== 0) {
            event.preventDefault();
            el.scrollLeft += delta;
        }
    };

    // 页签按「最顶层前景 → 最底层背景」排列。
    const tabOrder = useMemo(
        () => layers.map((layer, origIdx) => ({ layer, origIdx })).reverse(),
        [layers],
    );

    const trackBg = isDark ? "rgba(255,255,255,0.055)" : "rgba(0,0,0,0.048)";
    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const chipBg = isDark ? "rgba(255,255,255,0.09)" : "#ffffff";
    const inputBg = isDark ? "rgba(0,0,0,0.26)" : "#ffffff";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";

    return (
        <Modal
            title={null}
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            closable={false}
            width={740}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{
                container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                body: { padding: "16px 18px" },
            }}
            footer={null}
        >
            <div className="flex flex-col gap-4" data-canvas-no-zoom>
                {/* 头部 */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span
                            className="flex size-7 items-center justify-center rounded-lg"
                            style={{ background: subtleBtnBg, color: theme.node.text }}
                        >
                            <Layers className="size-4" />
                        </span>
                        <span className="text-base font-semibold tracking-tight" style={{ color: theme.node.text }}>
                            {t("canvas.editors.layerSplitTitle")}
                        </span>
                    </div>
                    <button
                        type="button"
                        aria-label={t("common.close")}
                        onClick={onClose}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                        style={{ color: theme.node.muted }}
                    >
                        <X className="size-4" />
                    </button>
                </div>

                {/* 双栏恒高工作区：左侧高度随 Grid 自动拉伸，上下边严格对齐右侧 */}
                <div className="grid items-stretch gap-5 md:grid-cols-[240px_minmax(0,1fr)]">
                    {/* 左栏：纯享整张原图（点击可放大查看原图） */}
                    <div
                        role="button"
                        tabIndex={0}
                        aria-label="点击放大查看原图"
                        onClick={() => setPreviewOpen(true)}
                        onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                setPreviewOpen(true);
                            }
                        }}
                        className="group/preview relative min-h-[368px] cursor-zoom-in overflow-hidden rounded-2xl"
                        style={{
                            background: isDark ? "#121215" : "#f5f5f7",
                            boxShadow: isDark
                                ? "0 16px 40px rgba(0,0,0,0.45), 0 0 0 1px rgba(255,255,255,0.08)"
                                : "0 12px 28px rgba(15,23,42,0.10), 0 0 0 1px rgba(0,0,0,0.06)",
                        }}
                    >
                        <img
                            src={dataUrl}
                            alt=""
                            className="absolute inset-0 h-full w-full object-contain transition duration-200 group-hover/preview:scale-[1.015]"
                            draggable={false}
                        />
                        <span
                            className="pointer-events-none absolute right-2.5 top-2.5 flex size-7 items-center justify-center rounded-lg opacity-0 backdrop-blur-md transition group-hover/preview:opacity-100"
                            style={{ background: "rgba(14,14,17,0.72)", color: "#f5f5f5" }}
                        >
                            <ZoomIn className="size-3.5" />
                        </span>
                        {imageMeta ? (
                            <span
                                className="pointer-events-none absolute bottom-2.5 left-2.5 rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums backdrop-blur-md"
                                style={{ background: "rgba(14,14,17,0.72)", color: "#f5f5f5" }}
                            >
                                {imageMeta.width} × {imageMeta.height}
                            </span>
                        ) : null}
                    </div>

                    {/* 右栏：拆分层数 → 图层内容（页签 + 元素胶囊） → 模型与画质 */}
                    <div className="flex flex-col justify-between gap-3.5">
                        {/* 1. 拆分层数（原生 SlidingTabs 260ms 平滑位移滑块，与画布节点参数同源） */}
                        <SettingsSection title="拆分层数">
                            <SettingsSegmented
                                value={String(count)}
                                onChange={(val) => handleCountChange(Number(val))}
                                items={LAYER_SPLIT_COUNT_OPTIONS.map((num) => ({
                                    key: String(num),
                                    label: `${num}层`,
                                }))}
                            />
                        </SettingsSection>

                        {/* 2. 图层内容（横向页签 + 短词元素胶囊） */}
                        <div className="flex flex-col gap-2.5">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                    {t("canvas.editors.layerSplitPlan")}
                                </span>
                                <div className="flex items-center gap-1.5">
                                    {customPlan ? (
                                        <Tooltip title="还原默认">
                                            <button
                                                type="button"
                                                onClick={handleResetPlan}
                                                className="flex size-7 cursor-pointer items-center justify-center rounded-full transition hover:opacity-85"
                                                style={{ background: subtleBtnBg, color: theme.node.muted }}
                                            >
                                                <RotateCcw className="size-3.5" />
                                            </button>
                                        </Tooltip>
                                    ) : null}
                                    {/* 分裂按钮：左侧一键识别元素，右侧下拉切换识图 LLM 模型 */}
                                    <div
                                        className="inline-flex h-7 items-stretch overflow-hidden rounded-full"
                                        style={{ background: subtleBtnBg, color: theme.node.text }}
                                    >
                                        <Tooltip title={effectiveVisionLabel ? `使用 ${effectiveVisionLabel} 识别` : undefined}>
                                            <button
                                                type="button"
                                                disabled={planning || !config || !imageMeta}
                                                onClick={() => void handleAnalyzeLayers()}
                                                className={`inline-flex h-full cursor-pointer items-center gap-1.5 text-xs font-medium transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-white/[0.08] ${
                                                    textModelOptions.length > 1 ? "pl-3 pr-2" : "px-3"
                                                }`}
                                            >
                                                {planning ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                                                <span>{planning ? t("canvas.editors.layerSplitPlanning") : t("canvas.editors.layerSplitRecognize")}</span>
                                            </button>
                                        </Tooltip>
                                        {textModelOptions.length > 1 ? (
                                            <Dropdown
                                                trigger={["click"]}
                                                placement="bottomRight"
                                                menu={{ items: visionMenuItems }}
                                                disabled={planning}
                                            >
                                                <button
                                                    type="button"
                                                    aria-label="切换识别模型"
                                                    disabled={planning}
                                                    className="inline-flex h-full cursor-pointer items-center justify-center pl-1.5 pr-2 transition hover:bg-black/[0.06] disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-white/[0.08]"
                                                    style={{
                                                        borderLeft: `1px solid ${isDark ? "rgba(255,255,255,0.12)" : "rgba(23,23,23,0.10)"}`,
                                                        color: theme.node.muted,
                                                    }}
                                                >
                                                    <ChevronDown className="size-3.5" />
                                                </button>
                                            </Dropdown>
                                        ) : null}
                                    </div>
                                </div>
                            </div>

                            {/* 横向图层页签（多图层单行左右滑动，不换行撑高弹窗） */}
                            <div
                                ref={tabsBarRef}
                                onWheel={handleTabsWheel}
                                className="hide-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5"
                            >
                                {tabOrder.map(({ layer, origIdx }) => {
                                    const isSelected = origIdx === safeActiveIdx;
                                    return (
                                        <button
                                            key={`tab-${origIdx}`}
                                            type="button"
                                            onClick={(e) => {
                                                setActiveIdx(origIdx);
                                                setAddingElement(false);
                                                setNewElementText("");
                                                e.currentTarget.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
                                            }}
                                            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[9px] px-2.5 text-[12.5px] transition"
                                            style={
                                                isSelected
                                                    ? {
                                                          background: isDark ? "rgba(255,255,255,0.13)" : "#171717",
                                                          color: "#ffffff",
                                                          fontWeight: 600,
                                                      }
                                                    : {
                                                          background: trackBg,
                                                          color: theme.node.muted,
                                                          fontWeight: 500,
                                                      }
                                            }
                                        >
                                            <span
                                                className="flex size-[17px] shrink-0 items-center justify-center rounded-[5px] text-[10.5px] font-semibold tabular-nums"
                                                style={
                                                    isSelected
                                                        ? {
                                                              background: isDark ? "#fafafa" : "rgba(255,255,255,0.22)",
                                                              color: isDark ? "#141416" : "#ffffff",
                                                          }
                                                        : {
                                                              background: isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.08)",
                                                              color: isDark ? "rgba(255,255,255,0.75)" : "#3f3f46",
                                                          }
                                                }
                                            >
                                                {origIdx + 1}
                                            </span>
                                            <span className="max-w-[104px] truncate">{layer.name}</span>
                                        </button>
                                    );
                                })}
                            </div>

                            {/* 当前图层精修面块（恒高无空洞、零辅助废话） */}
                            {activeLayer ? (
                                <div
                                    className={`flex flex-col gap-3 rounded-[14px] px-3.5 py-3.5 transition ${planning ? "animate-pulse opacity-60" : ""}`}
                                    style={{ background: panelBg }}
                                >
                                    {/* 名称 + 透明/背景双段开关 */}
                                    <div className="flex items-center justify-between gap-2.5">
                                        <input
                                            type="text"
                                            value={activeLayer.name}
                                            maxLength={20}
                                            onChange={(e) => updateLayer(safeActiveIdx, { name: e.target.value })}
                                            className="-ml-1.5 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-sm font-semibold outline-none transition hover:bg-black/[0.04] focus:border-neutral-400/70 dark:hover:bg-white/[0.05] dark:focus:border-neutral-500"
                                            style={{ color: theme.node.text }}
                                        />
                                        <SlidingTabs
                                            size="sm"
                                            value={activeLayer.isBackground ? "bg" : "alpha"}
                                            onChange={(v) => updateLayer(safeActiveIdx, { isBackground: v === "bg" })}
                                            items={[
                                                {
                                                    key: "alpha",
                                                    label: "透明",
                                                    icon: (
                                                        <span
                                                            className="size-[9px] rounded-[2px]"
                                                            style={isDark ? MINI_CHECKER_DARK : MINI_CHECKER_LIGHT}
                                                        />
                                                    ),
                                                },
                                                { key: "bg", label: "背景" },
                                            ]}
                                        />
                                    </div>

                                    {/* 元素短词胶囊区 */}
                                    <div className="flex min-h-[34px] flex-wrap items-center gap-1.5">
                                        {activeLayer.elements.map((tag, tagIdx) => (
                                            <span
                                                key={`${safeActiveIdx}-${tag}-${tagIdx}`}
                                                className="inline-flex h-[30px] items-center gap-1.5 rounded-full px-3 text-[12.5px]"
                                                style={{
                                                    background: chipBg,
                                                    color: theme.node.text,
                                                    boxShadow: isDark ? "none" : "0 1px 2px rgba(0,0,0,0.05)",
                                                }}
                                            >
                                                <span>{tag}</span>
                                                <button
                                                    type="button"
                                                    aria-label={`移除 ${tag}`}
                                                    onClick={() => removeElement(tagIdx)}
                                                    className="flex size-4 cursor-pointer items-center justify-center rounded-full opacity-50 transition hover:opacity-100"
                                                >
                                                    <X className="size-3" />
                                                </button>
                                            </span>
                                        ))}

                                        {addingElement ? (
                                            <input
                                                ref={addInputRef}
                                                type="text"
                                                value={newElementText}
                                                maxLength={18}
                                                placeholder="输入元素后回车"
                                                onChange={(e) => setNewElementText(e.target.value)}
                                                onBlur={commitNewElement}
                                                onKeyDown={(e) => {
                                                    if (e.key === "Enter") {
                                                        e.preventDefault();
                                                        commitNewElement();
                                                    } else if (e.key === "Escape") {
                                                        setAddingElement(false);
                                                        setNewElementText("");
                                                    }
                                                }}
                                                className="h-[30px] w-32 rounded-full border border-neutral-400/70 bg-transparent px-3 text-xs outline-none dark:border-neutral-500"
                                                style={{ color: theme.node.text, background: inputBg }}
                                            />
                                        ) : activeLayer.elements.length < 8 ? (
                                            <button
                                                type="button"
                                                onClick={() => setAddingElement(true)}
                                                className="inline-flex h-[30px] cursor-pointer items-center gap-1 rounded-full border border-dashed px-3 text-xs transition hover:opacity-90"
                                                style={{
                                                    borderColor: isDark ? "rgba(255,255,255,0.22)" : "rgba(23,23,23,0.24)",
                                                    color: isDark ? "rgba(255,255,255,0.72)" : "#52525b",
                                                }}
                                            >
                                                <Plus className="size-3.5" />
                                                <span>添加元素</span>
                                            </button>
                                        ) : null}
                                    </div>

                                    {/* 可选补充说明 */}
                                    <input
                                        type="text"
                                        value={activeLayer.description}
                                        maxLength={160}
                                        placeholder={t("canvas.editors.layerSplitDescPlaceholder")}
                                        onChange={(e) => updateLayer(safeActiveIdx, { description: e.target.value })}
                                        className="h-[34px] w-full rounded-[9px] border border-transparent px-3 text-xs outline-none transition focus:border-neutral-400/70 dark:focus:border-neutral-500"
                                        style={{ background: inputBg, color: theme.node.text }}
                                    />
                                </div>
                            ) : null}
                        </div>

                        {/* 3. 模型与画质 */}
                        <div className="flex flex-col gap-2">
                            <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                模型与画质
                            </span>
                            <div className="flex flex-wrap items-center gap-2">
                                {config ? (
                                    <div className="min-w-[180px] flex-1">
                                        <ModelPicker
                                            modelScope="builtin"
                                            config={config}
                                            value={modelValue}
                                            onChange={(next) => {
                                                setModelValue(next);
                                                writeSmartToolPrefs("layerSplit", { model: next });
                                            }}
                                            capability="image"
                                            onMissingConfig={onMissingConfig}
                                            className="min-w-0"
                                            fullWidth
                                        />
                                    </div>
                                ) : null}
                                {resolutionItems && resolutionItems.length > 0 ? (
                                    <SlidingTabs
                                        size="sm"
                                        value={activeResolution}
                                        onChange={(next) => {
                                            setResolution(next);
                                            writeSmartToolPrefs("layerSplit", { resolution: next });
                                        }}
                                        items={resolutionItems.map((item) => ({ key: item.value, label: item.label }))}
                                    />
                                ) : null}
                            </div>
                        </div>
                    </div>
                </div>

                {/* 底栏（与头部、主体同在单一 flex-col gap-3 中，上下间距严格等距 12px） */}
                <div className="flex items-center justify-end gap-3">
                    {totalPoints != null ? (
                        <Tooltip
                            placement="top"
                            title={
                                creditsInsufficient
                                    ? `积分不足：本次需 ${totalPoints} 积分，可用 ${creditsBalance}`
                                    : totalPoints === 0
                                      ? "本次免费"
                                      : autoVisionPoints > 0
                                        ? `生图 ${perLayerPoints} × ${count} + 识图 ${autoVisionPoints} = ${totalPoints} 积分`
                                        : `生图 ${perLayerPoints} × ${count} = ${totalPoints} 积分`
                            }
                        >
                            <span
                                className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${
                                    creditsInsufficient ? "text-[#dc2626]" : totalPoints === 0 ? "opacity-55" : "opacity-75"
                                }`}
                            >
                                <CreditSymbol className="text-[12px] leading-none" />
                                <span>{totalPoints}</span>
                            </span>
                        </Tooltip>
                    ) : null}
                    <Button
                        type="primary"
                        icon={<Layers className="size-4" />}
                        disabled={!imageMeta || planning || creditsInsufficient}
                        onClick={handleSubmit}
                    >
                        {t("canvas.editors.layerSplitStart")}
                    </Button>
                </div>
            </div>
            {/* 隐藏预览灯箱：必须包在 hidden 容器内（仅给 Image 设 display:none 仍会留出 .ant-image 约 22px 隐形行高），且位于点击区外部防冒泡。 */}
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
