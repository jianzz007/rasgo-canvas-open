import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button, Modal, Slider, Switch, Tooltip } from "antd";
import { RotateCcw, Sun, WandSparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsSection } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { canvasThemes } from "@/lib/canvas-theme";
import { lightingPresets, type AiLightingParams } from "@/lib/canvas/canvas-image-edit-prompts";
import { readSmartToolPrefs, resolvePreferredImageModel, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { canvasModelsByCapability, effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

const LightingStage = lazy(() => import("./stages/lighting-stage").then((module) => ({ default: module.LightingStage })));

export type CanvasImageLightingParams = AiLightingParams & {
    /** 弹窗内显式选择的生图模型（缺省跟随节点/全局默认） */
    model?: string;
    /** 输出分辨率档位（auto / 1k / 2k / 4k） */
    resolution?: string;
};

const defaultParams: AiLightingParams = {
    azimuth: -45,
    elevation: 35,
    brightness: 50,
    lightColor: "#ffffff",
    rimLight: false,
    rimAzimuth: -180,
    rimElevation: 20,
    rimBrightness: 50,
    rimColor: "#ffffff",
    preset: "",
};

/** 精选 7 枚电影棚拍色温 / 氛围色片 + 1 枚自定义取色点 = 单行 8 颗对称排布 */
const STUDIO_GEL_SWATCHES = [
    "#ffffff",
    "#fff3dd",
    "#ffd28a",
    "#ffad69",
    "#72a7ff",
    "#52e5ec",
    "#ff67ca",
] as const;

/**
 * AI 打光弹窗（高级可视化棚拍重造版）：
 * - 严格对齐「智能分层」头部/底栏规范（无底栏左侧重置按钮，重置收于顶栏右上）；
 * - 左侧沉浸式 3D 实时阴影灯光台，底部悬浮实时主光/轮廓光遥测胶囊；
 * - 右侧为 8 张带真实径向光晕预览的氛围色卡 + 恒高「主光 / 轮廓光」双页签 + 交互式 2D 穹顶布光盘 + 电影色温色片 + 模型选择。
 */
export function CanvasNodeLightingDialog({
    dataUrl,
    open,
    onClose,
    onConfirm,
    config,
    model,
    onModelChange,
    onMissingConfig,
}: {
    dataUrl: string;
    open: boolean;
    onClose: () => void;
    onConfirm: (params: CanvasImageLightingParams) => void;
    config?: AiConfig;
    model?: string;
    onModelChange?: (model: string) => void;
    onMissingConfig?: () => void;
}) {
    const { t, i18n } = useTranslation();
    const isEn = i18n.language === "en-US";
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];

    const [params, setParams] = useState<AiLightingParams>(defaultParams);
    const [activeLightTab, setActiveLightTab] = useState<"key" | "rim">("key");
    const [localModel, setLocalModel] = useState("");
    const [resolution, setResolution] = useState<string>("auto");
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);

    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    const modelValue = model !== undefined ? model : localModel;
    const setModelValue = (next: string) => {
        if (model === undefined) setLocalModel(next);
        writeSmartToolPrefs("lighting", { model: next });
        onModelChange?.(next);
    };
    const handleResolutionChange = (next: string) => {
        setResolution(next);
        writeSmartToolPrefs("lighting", { resolution: next });
    };

    useEffect(() => {
        if (!open) return;
        const prefs = readSmartToolPrefs("lighting");
        setParams(defaultParams);
        setActiveLightTab("key");
        setResolution(sanitizeResolutionPref(prefs.resolution) || "auto");
        if (model === undefined) {
            const fallback = config?.imageModel || config?.model || "";
            const available = config ? canvasModelsByCapability(config, "image") : [];
            setLocalModel(resolvePreferredImageModel(prefs.model, available, fallback));
        }
    }, [config, dataUrl, model, open]);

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
    }, [creditsEnabled, open]);

    const effectiveModel = modelValue || config?.imageModel || config?.model || "";
    const activeResolution = config ? effectiveImageResolution(config, effectiveModel, resolution) : (resolution === "8k" ? "4k" : resolution);
    const resolutionItems = getImageModelResolutionOptions(config, effectiveModel);
    const estimatedPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveModel) return null;
        return estimatePoints(priceRules, effectiveModel, activeResolution || "auto");
    }, [creditsEnabled, effectiveModel, priceRules, activeResolution]);
    const creditsInsufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;

    const update = useCallback(<Key extends keyof AiLightingParams>(key: Key, value: AiLightingParams[Key]) => {
        setParams((current) => ({ ...current, [key]: value, ...(key === "preset" ? {} : { preset: "" }) }));
    }, []);

    const applyPreset = (id: string) => {
        const preset = lightingPresets.find((item) => item.id === id);
        if (!preset) return;
        setParams({ ...defaultParams, ...preset.settings, preset: id });
        if (!preset.settings.rimLight && activeLightTab === "rim") {
            setActiveLightTab("key");
        }
    };

    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";

    const isRimTab = activeLightTab === "rim";
    const curAzimuth = isRimTab ? params.rimAzimuth : params.azimuth;
    const curElevation = isRimTab ? params.rimElevation : params.elevation;
    const curBrightness = isRimTab ? params.rimBrightness : params.brightness;
    const curColor = isRimTab ? params.rimColor : params.lightColor;

    const handleDomeChange = (azimuth: number, elevation: number) => {
        if (isRimTab) {
            setParams((current) => ({ ...current, rimLight: true, rimAzimuth: azimuth, rimElevation: elevation, preset: "" }));
        } else {
            setParams((current) => ({ ...current, azimuth, elevation, preset: "" }));
        }
    };

    const handleSubmit = () => {
        onConfirm({
            ...params,
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(activeResolution ? { resolution: activeResolution } : {}),
        });
    };

    return (
        <Modal
            title={null}
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={880}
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
                {/* 顶栏（严格对齐智能分层，重置钮收于右上角） */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span
                            className="flex size-7 items-center justify-center rounded-lg"
                            style={{ background: subtleBtnBg, color: theme.node.text }}
                        >
                            <Sun className="size-4" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: theme.node.text }}>
                            {t("canvas.editors.lightingTitle")}
                        </span>
                    </div>
                    <div className="flex items-center gap-1">
                        <Tooltip title={t("canvas.editors.reset")}>
                            <button
                                type="button"
                                onClick={() => {
                                    setParams(defaultParams);
                                    setActiveLightTab("key");
                                }}
                                aria-label={t("canvas.editors.reset")}
                                className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                                style={{ color: theme.node.muted }}
                            >
                                <RotateCcw className="size-3.5" />
                            </button>
                        </Tooltip>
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
                </div>

                {/* 主体：左 3D 实时灯光舞台 + 右侧可视化光效色卡与 2D 穹顶布光盘 */}
                <div className="grid items-stretch gap-4 md:grid-cols-[minmax(350px,1fr)_356px]">
                    {/* 左侧沉浸式 3D 实时光影台 */}
                    <div className="relative min-h-[430px] overflow-hidden rounded-[12px] bg-[#0e0e11]">
                        <Suspense
                            fallback={
                                <div className="grid h-full min-h-[430px] place-items-center text-sm text-white/70">
                                    {t("canvas.editors.stageLoading")}
                                </div>
                            }
                        >
                            <LightingStage
                                src={dataUrl}
                                azimuth={params.azimuth}
                                elevation={params.elevation}
                                brightness={params.brightness}
                                lightColor={params.lightColor}
                                rimLight={params.rimLight}
                                rimAzimuth={params.rimAzimuth}
                                rimElevation={params.rimElevation}
                                rimBrightness={params.rimBrightness}
                                rimColor={params.rimColor}
                                onDragLight={(kind, azimuth, elevation) => {
                                    if (kind === "key") {
                                        setParams((current) => ({ ...current, azimuth, elevation, preset: "" }));
                                    } else {
                                        setParams((current) => ({ ...current, rimAzimuth: azimuth, rimElevation: elevation, preset: "" }));
                                    }
                                }}
                            />
                        </Suspense>

                        {/* 舞台内左下角实时光位遥测条 */}
                        <div
                            className="pointer-events-none absolute bottom-3 left-3 z-10 flex items-center gap-2.5 rounded-full px-3 py-1 text-[11px] font-medium tabular-nums"
                            style={{
                                backgroundColor: "rgba(18,18,20,0.72)",
                                border: "1px solid rgba(255,255,255,0.12)",
                                backdropFilter: "blur(10px)",
                                color: "#f5f5f5",
                            }}
                        >
                            <span className="inline-flex items-center gap-1.5">
                                <span
                                    className="size-2 rounded-full"
                                    style={{ backgroundColor: params.lightColor, boxShadow: `0 0 8px ${params.lightColor}` }}
                                />
                                <span>
                                    {t("canvas.editors.keyLight")} {params.brightness}%
                                </span>
                            </span>
                            {params.rimLight ? (
                                <>
                                    <span className="opacity-35">·</span>
                                    <span className="inline-flex items-center gap-1.5">
                                        <span
                                            className="size-2 rounded-full"
                                            style={{ backgroundColor: params.rimColor, boxShadow: `0 0 8px ${params.rimColor}` }}
                                        />
                                        <span>
                                            {t("canvas.editors.rimLight")} {params.rimBrightness}%
                                        </span>
                                    </span>
                                </>
                            ) : null}
                        </div>
                    </div>

                    {/* 右侧：氛围色卡 + 恒高主/轮廓光 2D 穹顶控台 + 模型选择 */}
                    <div className="flex flex-col justify-between gap-3">
                        <div className="flex flex-col gap-3">
                            {/* 1. 8 张可视化氛围光效色卡（真实径向光晕一眼看懂风格） */}
                            <div className="grid grid-cols-4 gap-1.5">
                                {lightingPresets.map((preset) => {
                                    const active = params.preset === preset.id;
                                    const s = preset.settings;
                                    const rim = "rimLight" in s && s.rimLight ? s.rimColor : null;
                                    const glowX = 50 + Math.sin((s.azimuth * Math.PI) / 180) * 28;
                                    const glowY = 50 - Math.sin((s.elevation * Math.PI) / 180) * 24;
                                    const bgStyle = rim
                                        ? `radial-gradient(circle at ${glowX}% ${glowY}%, ${s.lightColor}88 0%, transparent 62%), radial-gradient(circle at ${100 - glowX}% 72%, ${rim}88 0%, transparent 58%), #18181c`
                                        : `radial-gradient(circle at ${glowX}% ${glowY}%, ${s.lightColor}${Math.round(Math.max(30, s.brightness) * 1.4)
                                              .toString(16)
                                              .padStart(2, "0")} 0%, transparent 68%), #18181c`;
                                    return (
                                        <button
                                            key={preset.id}
                                            type="button"
                                            onClick={() => applyPreset(preset.id)}
                                            className="group relative flex h-[48px] cursor-pointer items-end overflow-hidden rounded-[9px] px-2 pb-1.5 text-left transition-all"
                                            style={{
                                                background: bgStyle,
                                                border: active
                                                    ? `1.5px solid ${isDark ? "rgba(255,255,255,0.72)" : "#171717"}`
                                                    : `1px solid ${isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.12)"}`,
                                                boxShadow: active ? `0 0 0 1px ${isDark ? "rgba(255,255,255,0.28)" : "#171717"}` : "none",
                                            }}
                                        >
                                            <span
                                                className="relative z-10 truncate text-[11px] font-medium leading-none"
                                                style={{ color: "#f5f5f5", textShadow: "0 1px 3px rgba(0,0,0,0.75)" }}
                                            >
                                                {isEn ? preset.label.en : preset.label.zh}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>

                            {/* 2. 恒高「主光 / 轮廓光」双页签（原生 SlidingTabs 260ms 平滑位移滑块）+ 2D 穹顶布光盘 */}
                            <div className="flex flex-col gap-3 rounded-[12px] p-3" style={{ background: panelBg }}>
                                <div className="flex items-center gap-2">
                                    <SlidingTabs
                                        size="sm"
                                        fullWidth
                                        className="min-w-0 flex-1"
                                        value={activeLightTab}
                                        onChange={setActiveLightTab}
                                        items={[
                                            {
                                                key: "key",
                                                label: t("canvas.editors.keyLight"),
                                                icon: (
                                                    <span
                                                        className="size-2 rounded-full border border-black/15"
                                                        style={{ backgroundColor: params.lightColor }}
                                                    />
                                                ),
                                            },
                                            {
                                                key: "rim",
                                                label: t("canvas.editors.rimLight"),
                                                icon: params.rimLight ? (
                                                    <span
                                                        className="size-2 rounded-full border border-black/15"
                                                        style={{ backgroundColor: params.rimColor }}
                                                    />
                                                ) : undefined,
                                            },
                                        ]}
                                    />
                                    <Tooltip title={t("canvas.editors.rimLight")}>
                                        <Switch
                                            size="small"
                                            checked={params.rimLight}
                                            onChange={(checked) => {
                                                update("rimLight", checked);
                                                if (checked) setActiveLightTab("rim");
                                            }}
                                        />
                                    </Tooltip>
                                </div>

                                {/* 穹顶定位盘 + 亮度与色片 */}
                                <div
                                    className={`grid grid-cols-[124px_1fr] items-center gap-3 transition-opacity ${
                                        isRimTab && !params.rimLight ? "opacity-45" : "opacity-100"
                                    }`}
                                >
                                    <LightDomePad
                                        azimuth={curAzimuth}
                                        elevation={curElevation}
                                        color={curColor}
                                        brightness={curBrightness}
                                        isDark={isDark}
                                        onChange={handleDomeChange}
                                    />

                                    <div className="flex flex-col gap-2.5">
                                        {/* 亮度滑条 */}
                                        <div className="flex flex-col gap-1">
                                            <div className="flex items-center justify-between text-xs">
                                                <span style={{ color: theme.node.muted }}>{t("canvas.editors.brightness")}</span>
                                                <span className="font-semibold tabular-nums" style={{ color: theme.node.text }}>
                                                    {curBrightness}%
                                                </span>
                                            </div>
                                            <Slider
                                                min={0}
                                                max={100}
                                                step={1}
                                                value={curBrightness}
                                                onChange={(value) => {
                                                    if (isRimTab) {
                                                        setParams((cur) => ({ ...cur, rimLight: true, rimBrightness: value, preset: "" }));
                                                    } else {
                                                        update("brightness", value);
                                                    }
                                                }}
                                                className="!my-0.5"
                                            />
                                        </div>

                                        {/* 电影色温色片 + 自定义取色圆点 */}
                                        <div className="flex flex-col gap-1.5">
                                            <span className="text-xs" style={{ color: theme.node.muted }}>
                                                {t("canvas.editors.keyColor")}
                                            </span>
                                            <div className="flex items-center justify-between gap-1">
                                                {STUDIO_GEL_SWATCHES.map((swatch) => {
                                                    const selected = curColor.toLowerCase() === swatch.toLowerCase();
                                                    return (
                                                        <button
                                                            key={swatch}
                                                            type="button"
                                                            onClick={() => {
                                                                if (isRimTab) {
                                                                    setParams((cur) => ({ ...cur, rimLight: true, rimColor: swatch, preset: "" }));
                                                                } else {
                                                                    update("lightColor", swatch);
                                                                }
                                                            }}
                                                            aria-label={swatch}
                                                            className="size-5 cursor-pointer rounded-full transition-transform hover:scale-110"
                                                            style={{
                                                                backgroundColor: swatch,
                                                                border: selected
                                                                    ? `2px solid ${isDark ? "#fafafa" : "#171717"}`
                                                                    : "1px solid rgba(128,128,128,0.35)",
                                                                boxShadow: selected ? `0 0 8px ${swatch}88` : "none",
                                                            }}
                                                        />
                                                    );
                                                })}
                                                <label
                                                    className="relative flex size-5 cursor-pointer items-center justify-center overflow-hidden rounded-full transition-transform hover:scale-110"
                                                    style={{
                                                        background: "conic-gradient(#ff67ca, #ffd28a, #52e5ec, #72a7ff, #ff67ca)",
                                                        border: "1px solid rgba(255,255,255,0.28)",
                                                    }}
                                                >
                                                    <input
                                                        type="color"
                                                        value={curColor}
                                                        onChange={(e) => {
                                                            const next = e.target.value;
                                                            if (isRimTab) {
                                                                setParams((cur) => ({ ...cur, rimLight: true, rimColor: next, preset: "" }));
                                                            } else {
                                                                update("lightColor", next);
                                                            }
                                                        }}
                                                        className="absolute inset-0 cursor-pointer opacity-0"
                                                    />
                                                </label>
                                            </div>
                                        </div>

                                        {/* 角度数值简报 */}
                                        <div className="flex items-center justify-between text-[11px] tabular-nums" style={{ color: theme.node.muted }}>
                                            <span>
                                                {t("canvas.editors.azimuth")} {curAzimuth}°
                                            </span>
                                            <span>
                                                {t("canvas.editors.elevation")} {curElevation}°
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* 3. 模型与画质（与智能分层统一：模型选择 + 自动/1K/2K/4K 滑块） */}
                        <SettingsSection title={isEn ? "Model & Resolution" : "模型与画质"}>
                            <div className="flex flex-col gap-2">
                                {config ? (
                                    <ModelPicker
                                        modelScope="builtin"
                                        config={config}
                                        value={effectiveModel}
                                        onChange={setModelValue}
                                        capability="image"
                                        onMissingConfig={onMissingConfig}
                                        className="min-w-0"
                                        fullWidth
                                    />
                                ) : null}
                                {resolutionItems && resolutionItems.length > 0 ? (
                                    <SlidingTabs
                                        size="sm"
                                        fullWidth
                                        value={activeResolution}
                                        onChange={handleResolutionChange}
                                        items={resolutionItems.map((item) => ({ key: item.value, label: item.label }))}
                                    />
                                ) : null}
                            </div>
                        </SettingsSection>
                    </div>
                </div>

                {/* 底栏（严格对齐智能分层：右对齐积分徽标 + 32px 中号主按钮） */}
                <div className="flex items-center justify-end gap-3">
                    {estimatedPoints != null ? (
                        <Tooltip
                            placement="top"
                            title={
                                creditsInsufficient
                                    ? `积分不足：本次需 ${estimatedPoints} 积分，可用 ${creditsBalance}`
                                    : estimatedPoints === 0
                                      ? "本次免费"
                                      : `本次预计消耗 ${estimatedPoints} 积分`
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
                        icon={<WandSparkles className="size-4" />}
                        disabled={creditsInsufficient}
                        onClick={handleSubmit}
                    >
                        {t("canvas.editors.aiGenerate")}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}

/** 交互式 2D 棚拍穹顶布光盘：拖动发光灯球同步调节方位角（周向）与仰角（径向） */
function LightDomePad({
    azimuth,
    elevation,
    color,
    brightness,
    isDark,
    onChange,
}: {
    azimuth: number;
    elevation: number;
    color: string;
    brightness: number;
    isDark: boolean;
    onChange: (azimuth: number, elevation: number) => void;
}) {
    const padRef = useRef<HTMLDivElement>(null);
    const draggingRef = useRef(false);

    const cx = 62;
    const cy = 62;
    const maxR = 48;
    // 仰角 90° 在圆心正顶，0° 在外圈约 75%，-90° 在最外缘
    const normR = Math.max(0.08, Math.min(1, (90 - elevation) / 140));
    const r = normR * maxR;
    // azimuth 0° 在正下方（相机侧），+90° 在正右方，-90° 在正左方，±180° 在正上方（背光）
    const rad = ((90 - azimuth) * Math.PI) / 180;
    const orbX = cx + Math.cos(rad) * r;
    const orbY = cy + Math.sin(rad) * r;

    const updateFromPointer = (clientX: number, clientY: number) => {
        const rect = padRef.current?.getBoundingClientRect();
        if (!rect) return;
        const dx = clientX - (rect.left + rect.width / 2);
        const dy = clientY - (rect.top + rect.height / 2);
        const dist = Math.min(maxR, Math.hypot(dx, dy));
        const degFromBottomCCW = 90 - (Math.atan2(dy, dx) * 180) / Math.PI;
        let nextAzimuth = Math.round(degFromBottomCCW);
        while (nextAzimuth > 180) nextAzimuth -= 360;
        while (nextAzimuth < -180) nextAzimuth += 360;
        const nextElevation = Math.max(-60, Math.min(85, Math.round(90 - (dist / maxR) * 130)));
        onChange(nextAzimuth, nextElevation);
    };

    const glowAlpha = Math.max(0.22, Math.min(0.75, brightness / 110));

    return (
        <div
            ref={padRef}
            onPointerDown={(e: ReactPointerEvent<HTMLDivElement>) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                draggingRef.current = true;
                updateFromPointer(e.clientX, e.clientY);
            }}
            onPointerMove={(e) => {
                if (draggingRef.current) updateFromPointer(e.clientX, e.clientY);
            }}
            onPointerUp={() => {
                draggingRef.current = false;
            }}
            onPointerCancel={() => {
                draggingRef.current = false;
            }}
            className="relative size-[124px] cursor-grab select-none touch-none overflow-hidden rounded-full active:cursor-grabbing"
            style={{
                background: `radial-gradient(circle at ${(orbX / 124) * 100}% ${(orbY / 124) * 100}%, ${color}${Math.round(glowAlpha * 255)
                    .toString(16)
                    .padStart(2, "0")} 0%, transparent 62%), ${isDark ? "#131316" : "#1c1c21"}`,
                border: `1px solid ${isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.14)"}`,
            }}
        >
            <svg viewBox="0 0 124 124" className="size-full">
                <circle cx={cx} cy={cy} r={maxR} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="1" />
                <circle cx={cx} cy={cy} r={maxR * 0.56} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="1" strokeDasharray="2.5 2.5" />
                <line x1={cx} y1={14} x2={cx} y2={110} stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
                <line x1={14} y1={cy} x2={110} y2={cy} stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
                <line x1={orbX} y1={orbY} x2={cx} y2={cy} stroke={color} strokeOpacity="0.45" strokeWidth="1.2" strokeDasharray="3 3" />
                {/* 中心主体小点 */}
                <circle cx={cx} cy={cy} r={4} fill="rgba(255,255,255,0.3)" />
                {/* 可拖动发光灯球 */}
                <circle cx={orbX} cy={orbY} r={12} fill={color} fillOpacity={0.22} />
                <circle cx={orbX} cy={orbY} r={6.5} fill={color} stroke="#ffffff" strokeWidth="1.8" />
            </svg>
        </div>
    );
}
