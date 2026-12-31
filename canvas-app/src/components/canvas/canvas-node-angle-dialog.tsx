import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button, Modal, Slider, Tooltip } from "antd";
import { Camera, Orbit, RotateCcw, WandSparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsOptionTile, SettingsSection, SettingsSegmented } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { canvasThemes } from "@/lib/canvas-theme";
import { aiAngleShotLabel } from "@/lib/canvas/canvas-image-edit-prompts";
import { readSmartToolPrefs, resolvePreferredImageModel, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { canvasModelsByCapability, effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

const AngleStage = lazy(() => import("./stages/angle-stage").then((module) => ({ default: module.AngleStage })));

export type CanvasImageAngleParams = {
    horizontalAngle: number;
    pitchAngle: number;
    cameraDistance: number;
    wideAngle: boolean;
    /** 弹窗内显式选择的生图模型（缺省跟随节点/全局默认） */
    model?: string;
    /** 输出分辨率档位（auto / 1k / 2k / 4k） */
    resolution?: string;
};

const defaultParams: CanvasImageAngleParams = {
    horizontalAngle: 0,
    pitchAngle: 0,
    cameraDistance: 4.8,
    wideAngle: false,
};

/** 8 向标准机位刻度（0° = 正面在罗盘正下方，顺时针为左、逆时针为右，与物理机位一致） */
const COMPASS_STOPS = [
    { angle: 0, zh: "正", en: "F" },
    { angle: 45, zh: "右前", en: "RF" },
    { angle: 90, zh: "右", en: "R" },
    { angle: 135, zh: "右后", en: "RB" },
    { angle: 180, zh: "背", en: "B" },
    { angle: -135, zh: "左后", en: "LB" },
    { angle: -90, zh: "左", en: "L" },
    { angle: -45, zh: "左前", en: "LF" },
] as const;

const PITCH_STOPS = [
    { angle: 60, zh: "俯拍", en: "High" },
    { angle: 0, zh: "平视", en: "Eye" },
    { angle: -60, zh: "仰拍", en: "Low" },
] as const;

const SHOT_STOPS = [
    { distance: 2.4, key: "close", zh: "特写", en: "Close" },
    { distance: 4.8, key: "medium", zh: "中景", en: "Mid" },
    { distance: 7.8, key: "far", zh: "远景", en: "Far" },
] as const;

/**
 * AI 多角度弹窗（高级可视化重造版）：
 * - 严格对齐「智能分层」头部/底栏规范（无底栏左侧重置按钮，重置收于顶栏右上）；
 * - 左侧沉浸式 3D 实时舞台内嵌磨砂 HUD（自由观察 / 机位取景 + 实时机位遥测）；
 * - 右侧用「360° 交互式俯视机位罗盘 + 竖向俯仰仪 + 景别可视化预设 + 模型选择」取代干瘪表单。
 */
export function CanvasNodeAngleDialog({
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
    onConfirm: (params: CanvasImageAngleParams) => void;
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

    const [params, setParams] = useState<CanvasImageAngleParams>(defaultParams);
    const [viewMode, setViewMode] = useState<"orbit" | "camera">("orbit");
    const [aspectRatio, setAspectRatio] = useState(1);
    const [localModel, setLocalModel] = useState("");
    const [resolution, setResolution] = useState<string>("auto");
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);

    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    const modelValue = model !== undefined ? model : localModel;
    const setModelValue = (next: string) => {
        if (model === undefined) setLocalModel(next);
        writeSmartToolPrefs("angle", { model: next });
        onModelChange?.(next);
    };
    const handleResolutionChange = (next: string) => {
        setResolution(next);
        writeSmartToolPrefs("angle", { resolution: next });
    };

    useEffect(() => {
        if (!open) return;
        const prefs = readSmartToolPrefs("angle");
        setParams(defaultParams);
        setViewMode("orbit");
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

    const update = useCallback(<Key extends keyof CanvasImageAngleParams>(key: Key, value: CanvasImageAngleParams[Key]) => {
        setParams((current) => ({ ...current, [key]: value }));
    }, []);

    const currentShot = aiAngleShotLabel(params.cameraDistance);
    const shotText = isEn
        ? currentShot === "close"
            ? "Close"
            : currentShot === "far"
              ? "Far"
              : "Mid"
        : currentShot === "close"
          ? "特写"
          : currentShot === "far"
            ? "远景"
            : "中景";

    const trackBg = isDark ? "rgba(255,255,255,0.045)" : "#f3f4f6";
    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";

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
                {/* 顶栏（严格对齐智能分层，重置钮收在右上角） */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span
                            className="flex size-7 items-center justify-center rounded-lg"
                            style={{ background: subtleBtnBg, color: theme.node.text }}
                        >
                            <Orbit className="size-4" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: theme.node.text }}>
                            {t("canvas.editors.angleTitle")}
                        </span>
                    </div>
                    <div className="flex items-center gap-1">
                        <Tooltip title={t("canvas.editors.reset")}>
                            <button
                                type="button"
                                onClick={() => setParams(defaultParams)}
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

                {/* 主体：左 3D 实时舞台（内嵌磨砂 HUD） + 右 360° 机位罗盘与俯仰控台 */}
                <div className="grid items-stretch gap-4 md:grid-cols-[minmax(360px,1fr)_336px]">
                    {/* 左侧沉浸式 3D 舞台 */}
                    <div className="relative min-h-[416px] overflow-hidden rounded-[12px] bg-[#0e0e11]">
                        <Suspense
                            fallback={
                                <div className="grid h-full min-h-[416px] place-items-center text-sm text-white/70">
                                    <div className="flex flex-col items-center gap-3">
                                        <img
                                            src={dataUrl}
                                            alt=""
                                            className="max-h-40 rounded object-contain"
                                            draggable={false}
                                            style={{ transform: previewTransform(params) }}
                                        />
                                        {t("canvas.editors.stageLoading")}
                                    </div>
                                </div>
                            }
                        >
                            <AngleStage
                                src={dataUrl}
                                azimuth={-params.horizontalAngle}
                                elevation={params.pitchAngle}
                                distance={params.cameraDistance}
                                lens={params.wideAngle ? "wide" : "standard"}
                                viewMode={viewMode}
                                onChangeAzimuth={(azimuth) => update("horizontalAngle", -azimuth)}
                                onChangeElevation={(elevation) => update("pitchAngle", elevation)}
                                onChangeDistance={(distance) => update("cameraDistance", distance)}
                                onAspectRatio={setAspectRatio}
                            />
                        </Suspense>

                        {/* 舞台内左上角悬浮磨砂 HUD：自由观察 / 机位取景（带 260ms 平滑位移滑块） */}
                        <div
                            className="absolute left-3 top-3 z-10 rounded-[8px]"
                            style={{
                                backgroundColor: "rgba(18,18,20,0.74)",
                                border: "1px solid rgba(255,255,255,0.12)",
                                backdropFilter: "blur(10px)",
                            }}
                        >
                            <SlidingTabs
                                size="sm"
                                tone="dark"
                                value={viewMode}
                                onChange={setViewMode}
                                items={[
                                    { key: "orbit", label: t("canvas.editors.stageViewOrbit") },
                                    { key: "camera", label: t("canvas.editors.stageViewCamera") },
                                ]}
                            />
                        </div>

                        {/* 舞台内左下角实时机位遥测胶囊 */}
                        <div
                            className="pointer-events-none absolute bottom-3 left-3 z-10 flex items-center gap-2 rounded-full px-3 py-1 text-[11px] font-medium tabular-nums"
                            style={{
                                backgroundColor: "rgba(18,18,20,0.72)",
                                border: "1px solid rgba(255,255,255,0.12)",
                                backdropFilter: "blur(10px)",
                                color: "#f5f5f5",
                            }}
                        >
                            <Camera className="size-3 opacity-75" />
                            <span>
                                {params.horizontalAngle > 0 ? `+${params.horizontalAngle}°` : `${params.horizontalAngle}°`}
                            </span>
                            <span className="opacity-35">·</span>
                            <span>{params.pitchAngle > 0 ? `+${params.pitchAngle}°` : `${params.pitchAngle}°`}</span>
                            <span className="opacity-35">·</span>
                            <span>{shotText}</span>
                        </div>
                    </div>

                    {/* 右侧：纯可视化交互控台 */}
                    <div className="flex flex-col justify-between gap-3">
                        <div className="flex flex-col gap-3">
                            {/* 1. 360° 俯视方位罗盘 + 竖向俯仰仪 */}
                            <div
                                className="grid grid-cols-[1fr_104px] items-center gap-3 rounded-[12px] p-3"
                                style={{ background: panelBg }}
                            >
                                <CameraOrbitCompass
                                    angle={params.horizontalAngle}
                                    isDark={isDark}
                                    isEn={isEn}
                                    onChange={(next) => update("horizontalAngle", next)}
                                />
                                <CameraPitchRail
                                    pitch={params.pitchAngle}
                                    isDark={isDark}
                                    isEn={isEn}
                                    trackBg={trackBg}
                                    mutedColor={theme.node.muted}
                                    textColor={theme.node.text}
                                    onChange={(next) => update("pitchAngle", next)}
                                />
                            </div>

                            {/* 2. 景别与广角（原生 SlidingTabs 260ms 平滑位移滑块） */}
                            <div className="flex flex-col gap-2.5 rounded-[12px] p-3" style={{ background: panelBg }}>
                                <div className="flex items-center justify-between">
                                    <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                        {t("canvas.editors.distance")}
                                    </span>
                                    <span className="text-xs font-semibold tabular-nums" style={{ color: theme.node.text }}>
                                        {params.cameraDistance.toFixed(1)}
                                    </span>
                                </div>
                                <SettingsSegmented
                                    value={currentShot}
                                    onChange={(key) => {
                                        const found = SHOT_STOPS.find((s) => s.key === key);
                                        if (found) update("cameraDistance", found.distance);
                                    }}
                                    items={SHOT_STOPS.map((stop) => ({
                                        key: stop.key,
                                        label: isEn ? stop.en : stop.zh,
                                    }))}
                                />
                                <Slider
                                    min={1}
                                    max={10}
                                    step={0.1}
                                    value={params.cameraDistance}
                                    onChange={(value) => update("cameraDistance", value)}
                                    className="!my-0.5"
                                />
                                <div className="flex items-center justify-between pt-0.5">
                                    <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                        {t("canvas.editors.lens")}
                                    </span>
                                    <SlidingTabs
                                        size="sm"
                                        value={params.wideAngle ? "wide" : "standard"}
                                        onChange={(v) => update("wideAngle", v === "wide")}
                                        items={[
                                            { key: "standard", label: t("canvas.editors.standard") },
                                            { key: "wide", label: t("canvas.editors.wide") },
                                        ]}
                                    />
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

                        <div className="hidden" aria-hidden="true">
                            {aspectRatio}
                        </div>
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

/** 交互式 360° 俯视机位罗盘：可点击 8 向机位点，也可在圆盘上按住拖拽无级微调水平角度 */
function CameraOrbitCompass({
    angle,
    isDark,
    isEn,
    onChange,
}: {
    angle: number;
    isDark: boolean;
    isEn: boolean;
    onChange: (next: number) => void;
}) {
    const dialRef = useRef<HTMLDivElement>(null);
    const draggingRef = useRef(false);

    // 坐标系映射：0°（正面）在正下方 (cx, cy+R)，+90°（右侧）在正右方 (cx+R, cy)，180°（背面）在正上方
    const rad = ((90 - angle) * Math.PI) / 180;
    const cx = 84;
    const cy = 84;
    const radius = 54;
    const puckX = cx + Math.cos(rad) * radius;
    const puckY = cy + Math.sin(rad) * radius;

    // 相机视锥扇形（指向中心主体）
    const beamAngle = Math.atan2(cy - puckY, cx - puckX);
    const spread = 0.34;
    const beamLen = 36;
    const b1x = puckX + Math.cos(beamAngle - spread) * beamLen;
    const b1y = puckY + Math.sin(beamAngle - spread) * beamLen;
    const b2x = puckX + Math.cos(beamAngle + spread) * beamLen;
    const b2y = puckY + Math.sin(beamAngle + spread) * beamLen;

    const updateFromPointer = (clientX: number, clientY: number) => {
        const rect = dialRef.current?.getBoundingClientRect();
        if (!rect) return;
        const dx = clientX - (rect.left + rect.width / 2);
        const dy = clientY - (rect.top + rect.height / 2);
        // atan2(dy, dx): 正下方 dy>0, dx=0 -> +90°; 正右方 dx>0, dy=0 -> 0°
        const degFromBottomCCW = 90 - (Math.atan2(dy, dx) * 180) / Math.PI;
        let normalized = Math.round(degFromBottomCCW);
        while (normalized > 180) normalized -= 360;
        while (normalized < -180) normalized += 360;
        onChange(normalized);
    };

    const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        draggingRef.current = true;
        updateFromPointer(event.clientX, event.clientY);
    };
    const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (!draggingRef.current) return;
        updateFromPointer(event.clientX, event.clientY);
    };
    const handlePointerUp = () => {
        draggingRef.current = false;
    };

    const ringStroke = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.11)";
    const axisStroke = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)";
    const activeFill = isDark ? "#fafafa" : "#171717";
    const activeText = isDark ? "#141416" : "#ffffff";

    return (
        <div className="flex flex-col items-center gap-1.5">
            <div
                ref={dialRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                className="relative size-[168px] cursor-grab select-none touch-none active:cursor-grabbing"
            >
                <svg viewBox="0 0 168 168" className="size-full overflow-visible">
                    <defs>
                        <linearGradient id="angle-beam-grad" x1="0" y1="0" x2="1" y2="1">
                            <stop offset="0%" stopColor={activeFill} stopOpacity="0.34" />
                            <stop offset="100%" stopColor={activeFill} stopOpacity="0.02" />
                        </linearGradient>
                    </defs>
                    {/* 外环与辅助同心环 */}
                    <circle cx={cx} cy={cy} r={radius} fill="none" stroke={ringStroke} strokeWidth="1.25" />
                    <circle cx={cx} cy={cy} r={28} fill="none" stroke={axisStroke} strokeWidth="1" strokeDasharray="2.5 2.5" />
                    <line x1={cx} y1={cy - radius} x2={cx} y2={cy + radius} stroke={axisStroke} strokeWidth="1" />
                    <line x1={cx - radius} y1={cy} x2={cx + radius} y2={cy} stroke={axisStroke} strokeWidth="1" />

                    {/* 相机视锥扇形 */}
                    <path d={`M ${puckX} ${puckY} L ${b1x} ${b1y} L ${b2x} ${b2y} Z`} fill="url(#angle-beam-grad)" />
                    <line x1={puckX} y1={puckY} x2={cx} y2={cy} stroke={activeFill} strokeOpacity="0.45" strokeWidth="1.2" strokeDasharray="3 3" />

                    {/* 中心主体图标框 */}
                    <rect
                        x={cx - 10}
                        y={cy - 10}
                        width={20}
                        height={20}
                        rx={5}
                        fill={isDark ? "#26262b" : "#e7e7ea"}
                        stroke={ringStroke}
                        strokeWidth="1"
                    />
                    <circle cx={cx} cy={cy} r={3} fill={isDark ? "#a1a1a1" : "#737373"} />

                    {/* 8 向快捷刻度点 */}
                    {COMPASS_STOPS.map((stop) => {
                        const sr = ((90 - stop.angle) * Math.PI) / 180;
                        const sx = cx + Math.cos(sr) * radius;
                        const sy = cy + Math.sin(sr) * radius;
                        const lx = cx + Math.cos(sr) * (radius + 17);
                        const ly = cy + Math.sin(sr) * (radius + 17);
                        const active = Math.abs(stop.angle - angle) <= 10 || (stop.angle === 180 && Math.abs(angle) >= 170);
                        return (
                            <g
                                key={stop.angle}
                                className="cursor-pointer"
                                onPointerDown={(e) => {
                                    e.stopPropagation();
                                    onChange(stop.angle);
                                }}
                            >
                                <circle
                                    cx={sx}
                                    cy={sy}
                                    r={active ? 3.5 : 2.2}
                                    fill={active ? activeFill : isDark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.24)"}
                                />
                                <text
                                    x={lx}
                                    y={ly}
                                    textAnchor="middle"
                                    dominantBaseline="central"
                                    fontSize="9.5"
                                    fontWeight={active ? 600 : 500}
                                    fill={active ? activeFill : isDark ? "#8b8b92" : "#737373"}
                                >
                                    {isEn ? stop.en : stop.zh}
                                </text>
                            </g>
                        );
                    })}

                    {/* 当前可拖相机手柄 */}
                    <circle
                        cx={puckX}
                        cy={puckY}
                        r={10.5}
                        fill={activeFill}
                        stroke={isDark ? "#1b1b1e" : "#ffffff"}
                        strokeWidth="2"
                    />
                    <circle cx={puckX} cy={puckY} r={3} fill={activeText} />
                </svg>
            </div>
            <span className="text-[11px] font-medium tabular-nums" style={{ color: isDark ? "#a1a1a1" : "#737373" }}>
                {isEn ? "Azimuth" : "水平"} {angle > 0 ? `+${angle}°` : `${angle}°`}
            </span>
        </div>
    );
}

/** 竖向俯仰仪：3 档快捷点击（俯拍 / 平视 / 仰拍）+ 可拖拽俯仰标尺 */
function CameraPitchRail({
    pitch,
    isDark,
    isEn,
    trackBg,
    mutedColor,
    textColor,
    onChange,
}: {
    pitch: number;
    isDark: boolean;
    isEn: boolean;
    trackBg: string;
    mutedColor: string;
    textColor: string;
    onChange: (next: number) => void;
}) {
    const railRef = useRef<HTMLDivElement>(null);
    const draggingRef = useRef(false);

    const pct = ((80 - pitch) / 160) * 100;

    const updateFromPointer = (clientY: number) => {
        const rect = railRef.current?.getBoundingClientRect();
        if (!rect || rect.height <= 0) return;
        const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
        onChange(Math.round(80 - ratio * 160));
    };

    return (
        <div className="flex h-[168px] flex-col items-center justify-between">
            <div className="flex w-full flex-1 items-center gap-2.5">
                {/* 竖向拖拽标尺 */}
                <div
                    ref={railRef}
                    onPointerDown={(e) => {
                        e.currentTarget.setPointerCapture(e.pointerId);
                        draggingRef.current = true;
                        updateFromPointer(e.clientY);
                    }}
                    onPointerMove={(e) => {
                        if (draggingRef.current) updateFromPointer(e.clientY);
                    }}
                    onPointerUp={() => {
                        draggingRef.current = false;
                    }}
                    onPointerCancel={() => {
                        draggingRef.current = false;
                    }}
                    className="relative h-[138px] w-7 cursor-ns-resize select-none touch-none rounded-full"
                    style={{ background: trackBg }}
                >
                    <div
                        className="absolute inset-x-2 top-1/2 h-[1px]"
                        style={{ backgroundColor: isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)" }}
                    />
                    <div
                        className="absolute left-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full shadow"
                        style={{
                            top: `${Math.max(8, Math.min(92, pct))}%`,
                            backgroundColor: isDark ? "#fafafa" : "#171717",
                            border: `2px solid ${isDark ? "#1b1b1e" : "#ffffff"}`,
                        }}
                    />
                </div>

                {/* 俯拍 / 平视 / 仰拍快捷钮（对齐 SettingsOptionTile 柔灰高亮） */}
                <div className="flex h-[138px] flex-1 flex-col justify-between">
                    {PITCH_STOPS.map((stop) => {
                        const active = Math.abs(pitch - stop.angle) <= 12;
                        return (
                            <SettingsOptionTile
                                key={stop.angle}
                                selected={active}
                                onClick={() => onChange(stop.angle)}
                                className="!h-7 !px-2 !text-[11px]"
                            >
                                {isEn ? stop.en : stop.zh}
                            </SettingsOptionTile>
                        );
                    })}
                </div>
            </div>

            <span className="text-[11px] font-medium tabular-nums" style={{ color: mutedColor }}>
                {isEn ? "Pitch" : "俯仰"}{" "}
                <strong style={{ color: textColor }}>{pitch > 0 ? `+${pitch}°` : `${pitch}°`}</strong>
            </span>
        </div>
    );
}

function previewTransform(params: CanvasImageAngleParams) {
    const scale = 1.08 - params.cameraDistance * 0.035 + (params.wideAngle ? -0.08 : 0);
    return `perspective(520px) rotateY(${params.horizontalAngle * -0.45}deg) rotateX(${params.pitchAngle * 0.35}deg) scale(${Math.max(0.72, Math.min(1.08, scale))})`;
}
