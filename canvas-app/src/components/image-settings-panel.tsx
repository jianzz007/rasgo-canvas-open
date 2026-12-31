import { type ReactNode, useEffect, useState } from "react";
import { ConfigProvider } from "antd";
import { useTranslation } from "react-i18next";

import {
    SettingsAlphaIcon,
    SettingsAspectTile,
    SettingsDimensionInput,
    SettingsMiniButton,
    SettingsNumberBox,
    SettingsSection,
    SettingsSegmented,
    SettingsSnapButton,
    SettingsSwitchRow,
    useSettingsPalette,
} from "@/components/settings-panel-primitives";
import i18n from "@/i18n";
import { findCustomImageModelSpec, findImageModelMeta, formatImageResolutionLabel, specImageMaxCountForRole, specImageQualityFor, specImageSizeFor } from "@/lib/image/image-model-spec";
import { isAdminUser } from "@/services/api/auth";
import { useUserStore } from "@/stores/use-user-store";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { resolveRatioSize } from "@/services/api/image";
import { effectiveImageResolution, supportsImage8k, type AiConfig } from "@/stores/use-config-store";

export const IMAGE_MAX_COUNT = 8;
const DIMENSION_STEP = 16;

const qualityOptions = [
    { value: "auto", labelKey: "auto" },
    { value: "high", labelKey: "high" },
    { value: "medium", labelKey: "medium" },
    { value: "low", labelKey: "low" },
];

const aspectOptions = [
    { value: "1:1", label: "1:1", width: 1024, height: 1024, icon: "square" },
    { value: "2:3", label: "2:3", width: 1024, height: 1536, icon: "portrait" },
    { value: "3:2", label: "3:2", width: 1536, height: 1024, icon: "landscape" },
    { value: "4:3", label: "4:3", width: 1360, height: 1024, icon: "landscape" },
    { value: "3:4", label: "3:4", width: 1024, height: 1360, icon: "portrait" },
    { value: "16:9", label: "16:9", width: 1824, height: 1024, icon: "landscape" },
    { value: "9:16", label: "9:16", width: 1024, height: 1824, icon: "portrait" },
    { value: "21:9", label: "21:9", width: 2384, height: 1024, icon: "landscape" },
    { value: "auto", label: "auto", width: 0, height: 0, icon: "auto" },
];
// 默认生图面板维持 8 项（不含 3:2），4 列 × 2 行排满。
const defaultAspectOptions = aspectOptions.filter((item) => item.value !== "3:2");

function buildCustomAspectOption(ratio: string) {
    const preset = aspectOptions.find((item) => item.value === ratio);
    if (preset) return preset;
    const m = /^(\d{1,2}):(\d{1,2})$/.exec(ratio);
    if (m && Number(m[1]) > 0 && Number(m[2]) > 0) {
        const w = Number(m[1]);
        const h = Number(m[2]);
        return { value: ratio, label: ratio, width: w, height: h, icon: w === h ? "square" : w > h ? "landscape" : "portrait" };
    }
    return { value: ratio, label: ratio, width: 0, height: 0, icon: "auto" };
}

const resolutionOptions = [
    { value: "auto", labelKey: "auto" },
    { value: "1k", label: "1K" },
    { value: "2k", label: "2K" },
    { value: "4k", label: "4K" },
];
const resolution8kOption = { value: "8k", label: "8K" };

export const imageQualityOptions = qualityOptions.map((item) => ({
    value: item.value,
    get label() {
        return i18n.t(`settingsPanels.common.${item.labelKey}`);
    },
}));
export const imageAspectOptions = defaultAspectOptions.map((item) => ({ value: item.value, label: item.label }));
export const imageResolutionOptions = resolutionOptions.map((item) => ({
    value: item.value,
    get label() {
        return item.label || i18n.t(`settingsPanels.common.${item.labelKey}`);
    },
}));
export function getImageResolutionOptions(allow8k = false) {
    return allow8k ? [...imageResolutionOptions, resolution8kOption] : imageResolutionOptions;
}

/** 按当前模型的自定义 imageSpec 返回可用分辨率选项；返回 null 表示该模型隐藏分辨率栏且请求省略 resolution。 */
export function getImageModelResolutionOptions(
    config: Pick<AiConfig, "channels" | "baseUrl" | "apiFormat" | "model" | "imageModel"> | undefined,
    modelValue?: string,
): Array<{ value: string; label: string }> | null {
    const target = (modelValue || config?.model || config?.imageModel || "").trim();
    const customSpec = findCustomImageModelSpec(config?.channels, target);
    if (customSpec) {
        if (!customSpec.resolutions || !customSpec.resolutions.length) return null;
        return customSpec.resolutions.map((res) => ({
            value: res,
            label: res === "auto" ? i18n.t("settingsPanels.common.auto") : formatImageResolutionLabel(res),
        }));
    }
    return getImageResolutionOptions(Boolean(config && supportsImage8k(config, target)));
}

/** 按当前模型的自定义 imageSpec 返回可用画质选项；返回 null 表示该模型隐藏画质栏且请求省略 quality。 */
export function getImageModelQualityOptions(
    config: Pick<AiConfig, "channels" | "baseUrl" | "apiFormat" | "model" | "imageModel"> | undefined,
    modelValue?: string,
): Array<{ value: string; label: string }> | null {
    const target = (modelValue || config?.model || config?.imageModel || "").trim();
    const customSpec = findCustomImageModelSpec(config?.channels, target);
    if (customSpec) {
        if (!customSpec.qualities || !customSpec.qualities.length) return null;
        return customSpec.qualities.map((q) => ({
            value: q,
            label: imageQualityLabel(q),
        }));
    }
    return imageQualityOptions;
}

/** 按当前模型的自定义 imageSpec 返回可用比例项列表。 */
export function getImageModelAspectItems(
    config: Pick<AiConfig, "channels" | "baseUrl" | "apiFormat" | "model" | "imageModel"> | undefined,
    modelValue?: string,
) {
    const target = (modelValue || config?.model || config?.imageModel || "").trim();
    const customSpec = findCustomImageModelSpec(config?.channels, target);
    if (customSpec && customSpec.ratios.length) {
        return customSpec.ratios.map(buildCustomAspectOption);
    }
    return defaultAspectOptions;
}

type ImageSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: "quality" | "resolution" | "size" | "count" | "background", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
    maxCount?: number;
    quickCount?: number;
    /** 隐藏张数区（首页创作卡的张数独立放在底栏，弹层里不再重复，默认显示）。 */
    showCount?: boolean;
    /** 只渲染指定分组。缺省渲染全部。 */
    sections?: Array<"quality" | "resolution" | "size" | "aspect" | "background" | "count">;
    /** 紧凑排布（与 R2-A 44/48px 网格衔接）。 */
    dense?: boolean;
    /** 当前生成用的图片模型（画布节点当前选中的模型）；不传时沿用 config.imageModel || config.model。 */
    model?: string;
};

export function ImageSettingsPanel({
    config,
    onConfigChange,
    theme,
    showTitle = true,
    className = "w-[308px] space-y-3",
    maxCount = IMAGE_MAX_COUNT,
    quickCount = 4,
    showCount = true,
    sections,
    dense = false,
    model,
}: ImageSettingsPanelProps) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const [snapDimensionToStep, setSnapDimensionToStep] = useState(true);
    const has = (name: "quality" | "resolution" | "size" | "aspect" | "background" | "count") => !sections || sections.includes(name);

    // 图片设置面板按**当前实际要出图的图片模型**判定规格（imageSpec 优先，未配时沿用内置默认）。
    const selectedModel = model?.trim() || config.imageModel || config.model;
    const customSpec = findCustomImageModelSpec(config.channels, selectedModel);
    const metaHint = findImageModelMeta(config.channels, selectedModel)?.hint;
    const modelAspectOptions = customSpec?.ratios.length ? customSpec.ratios.map(buildCustomAspectOption) : defaultAspectOptions;
    const allowCustomSize = customSpec ? customSpec.allowCustomSize !== false : true;
    const resolutionItems = getImageModelResolutionOptions(config, selectedModel);
    const qualityItems = getImageModelQualityOptions(config, selectedModel);
    const showTransparent = customSpec ? Boolean(customSpec.transparentBackground) : true;
    const isAdmin = useUserStore((state) => isAdminUser(state.user));
    const effectiveMaxCount = specImageMaxCountForRole(customSpec, isAdmin, maxCount);
    const quality = customSpec ? specImageQualityFor(config.quality, customSpec) || "auto" : config.quality || "auto";
    const resolution = effectiveImageResolution(config, selectedModel);
    const count = Math.max(1, Math.min(effectiveMaxCount, Math.floor(Math.abs(Number(config.count)) || 1)));
    const rawSize = config.size || "auto";
    const activeSize = customSpec ? specImageSizeFor(rawSize, customSpec) : rawSize;
    const transparentBackground = config.background === "transparent";

    const selectedAspect = modelAspectOptions.find((item) => item.value === activeSize);
    const isCustomSize = allowCustomSize && !selectedAspect && /^\d+x\d+$/i.test(activeSize);
    const [customOpen, setCustomOpen] = useState(isCustomSize);
    useEffect(() => {
        if (isCustomSize) setCustomOpen(true);
        else if (!allowCustomSize) setCustomOpen(false);
    }, [isCustomSize, allowCustomSize]);

    const dimensions = readSizeDimensions(activeSize, aspectFallbackDimensions(activeSize, resolution));
    const pixelBadge = activeSize === "auto" ? null : `${dimensions.width} × ${dimensions.height}`;

    const selectAspect = (value: string) => {
        setCustomOpen(false);
        onConfigChange("size", modelAspectOptions.find((item) => item.value === value)?.value || modelAspectOptions[0]?.value || "auto");
    };

    const toggleCustomSize = () => {
        if (!allowCustomSize) return;
        const nextOpen = !customOpen;
        setCustomOpen(nextOpen);
        if (nextOpen && !isCustomSize) {
            const baseW = dimensions.width || 1024;
            const baseH = dimensions.height || 1024;
            onConfigChange("size", `${alignDimension(baseW, snapDimensionToStep)}x${alignDimension(baseH, snapDimensionToStep)}`);
        }
    };

    const updateDimension = (key: "width" | "height", value: number) => {
        const next = Math.max(1, Math.floor(value || dimensions[key] || 1024));
        const width = key === "width" ? next : dimensions.width || 1024;
        const height = key === "height" ? next : dimensions.height || 1024;
        onConfigChange("size", `${alignDimension(width, snapDimensionToStep)}x${alignDimension(height, snapDimensionToStep)}`);
    };

    const clampedQuickCount = Math.min(quickCount, effectiveMaxCount, 4);
    const countTabItems = Array.from({ length: clampedQuickCount }, (_, index) => {
        const val = index + 1;
        return { key: String(val), label: t("settingsPanels.image.images", { count: val }) };
    });

    const showAspect = has("aspect");
    const showSizeOnly = has("size") && !showAspect && allowCustomSize;

    return (
        <div
            className={className}
            style={{ color: p.text }}
            onMouseDown={(event) => {
                event.stopPropagation();
                if (event.target instanceof HTMLInputElement) return;
                if (document.activeElement instanceof HTMLInputElement && event.currentTarget.contains(document.activeElement)) {
                    document.activeElement.blur();
                }
            }}
        >
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.image.title")}</div> : null}

            {metaHint ? (
                <div className="rounded-lg px-2.5 py-1.5 text-[11px] leading-4" style={{ backgroundColor: p.trackBg, color: p.muted }}>
                    {metaHint}
                </div>
            ) : null}

            {showAspect ? (
                <SettingsSection
                    title={t("settingsPanels.image.aspectRatio")}
                    badge={pixelBadge}
                    right={
                        has("size") && allowCustomSize ? (
                            <SettingsMiniButton active={customOpen || isCustomSize} onClick={toggleCustomSize}>
                                {t("settingsPanels.image.customSize", { defaultValue: "自定义" })}
                            </SettingsMiniButton>
                        ) : null
                    }
                >
                    <div className="grid grid-cols-4 gap-[5px]">
                        {modelAspectOptions.map((item) => {
                            const active = !isCustomSize && selectedAspect?.value === item.value;
                            return (
                                <SettingsAspectTile
                                    key={item.value}
                                    selected={active}
                                    label={item.value === "auto" ? t("settingsPanels.common.auto") : item.label}
                                    ratioWidth={item.width}
                                    ratioHeight={item.height}
                                    compact={dense}
                                    onClick={() => selectAspect(item.value)}
                                />
                            );
                        })}
                    </div>
                    {has("size") && allowCustomSize && customOpen ? (
                        <div className="grid grid-cols-[1fr_12px_1fr_auto] items-center gap-1.5 pt-0.5">
                            <SettingsDimensionInput
                                prefix="W"
                                value={dimensions.width || 1024}
                                onCommit={(value) => updateDimension("width", value)}
                            />
                            <span className="text-center text-[11px]" style={{ color: p.muted }}>
                                ×
                            </span>
                            <SettingsDimensionInput
                                prefix="H"
                                value={dimensions.height || 1024}
                                onCommit={(value) => updateDimension("height", value)}
                            />
                            <SettingsSnapButton
                                active={snapDimensionToStep}
                                title={t("settingsPanels.image.align16Hint")}
                                onClick={() => setSnapDimensionToStep((prev) => !prev)}
                            />
                        </div>
                    ) : null}
                </SettingsSection>
            ) : null}

            {showSizeOnly ? (
                <SettingsSection title={t("settingsPanels.image.size")}>
                    <div className="grid grid-cols-[1fr_12px_1fr_auto] items-center gap-1.5">
                        <SettingsDimensionInput
                            prefix="W"
                            value={dimensions.width}
                            disabled={activeSize === "auto"}
                            onCommit={(value) => updateDimension("width", value)}
                        />
                        <span className="text-center text-[11px]" style={{ color: p.muted }}>
                            ×
                        </span>
                        <SettingsDimensionInput
                            prefix="H"
                            value={dimensions.height}
                            disabled={activeSize === "auto"}
                            onCommit={(value) => updateDimension("height", value)}
                        />
                        <SettingsSnapButton
                            active={snapDimensionToStep}
                            title={t("settingsPanels.image.align16Hint")}
                            onClick={() => setSnapDimensionToStep((prev) => !prev)}
                        />
                    </div>
                </SettingsSection>
            ) : null}

            {has("resolution") && resolutionItems && resolutionItems.length > 0 ? (
                <SettingsSection title={t("settingsPanels.image.resolution")}>
                    <SettingsSegmented
                        value={resolution}
                        items={resolutionItems.map((item) => ({
                            key: item.value,
                            label: item.label,
                        }))}
                        onChange={(value) => onConfigChange("resolution", value)}
                    />
                </SettingsSection>
            ) : null}

            {has("quality") && qualityItems && qualityItems.length > 0 ? (
                <SettingsSection title={t("settingsPanels.image.quality")}>
                    <SettingsSegmented
                        value={quality}
                        items={qualityItems.map((item) => ({
                            key: item.value,
                            label: item.label,
                        }))}
                        onChange={(value) => onConfigChange("quality", value)}
                    />
                </SettingsSection>
            ) : null}

            {showCount && has("count") && effectiveMaxCount > 1 ? (
                <SettingsSection title={t("settingsPanels.image.count")} meta={`1–${effectiveMaxCount}`}>
                    <div className="grid grid-cols-[1fr_52px] items-center gap-1.5">
                        <SettingsSegmented
                            value={String(count)}
                            items={countTabItems}
                            onChange={(value) => onConfigChange("count", value)}
                        />
                        <SettingsNumberBox
                            value={count}
                            min={1}
                            max={effectiveMaxCount}
                            onChange={(raw) => {
                                const parsed = Math.floor(Number(raw));
                                if (!Number.isFinite(parsed) || parsed < 1) return;
                                onConfigChange("count", String(Math.min(effectiveMaxCount, parsed)));
                            }}
                            onBlur={(raw) => {
                                const clamped = Math.max(1, Math.min(effectiveMaxCount, Math.floor(Number(raw) || 1)));
                                onConfigChange("count", String(clamped));
                            }}
                        />
                    </div>
                </SettingsSection>
            ) : null}

            {has("background") && showTransparent ? (
                <SettingsSwitchRow
                    icon={<SettingsAlphaIcon />}
                    label={t("settingsPanels.image.transparent")}
                    title={t("settingsPanels.image.transparentHint")}
                    checked={transparentBackground}
                    onChange={(checked) => onConfigChange("background", checked ? "transparent" : "")}
                />
            ) : null}
        </div>
    );
}

/**
 * 宽高比 + 自定义尺寸的紧凑选择器（生图工作台专用，与画布节点参数弹层 100% 同源）。
 */
export function ImageAspectSizePicker({
    config,
    onConfigChange,
    dense = false,
    className = "space-y-2",
    model,
}: {
    config: AiConfig;
    onConfigChange: (key: "size", value: string) => void;
    theme: CanvasTheme;
    dense?: boolean;
    className?: string;
    /** 当前生成用的图片模型（不传时沿用 config.model || config.imageModel）。 */
    model?: string;
}) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const [snapDimensionToStep, setSnapDimensionToStep] = useState(true);
    const selectedModel = model?.trim() || config.model || config.imageModel;
    const customSpec = findCustomImageModelSpec(config.channels, selectedModel);
    const modelAspectOptions = customSpec?.ratios.length ? customSpec.ratios.map(buildCustomAspectOption) : defaultAspectOptions;
    const allowCustomSize = customSpec ? customSpec.allowCustomSize !== false : true;
    const rawSize = config.size || "auto";
    const size = customSpec ? specImageSizeFor(rawSize, customSpec) : rawSize;
    const isPreset = modelAspectOptions.some((option) => option.value === size);
    const [customOpen, setCustomOpen] = useState(allowCustomSize && !isPreset);
    useEffect(() => {
        if (!allowCustomSize) setCustomOpen(false);
    }, [allowCustomSize]);
    const base = isPreset ? size : "auto";
    const fallback = aspectFallbackDimensions(base, effectiveImageResolution(config, selectedModel));
    const dimensions = readSizeDimensions(isPreset ? base : size, fallback);
    const pixelBadge = size === "auto" ? null : `${dimensions.width} × ${dimensions.height}`;

    const updateDimension = (key: "width" | "height", value: number) => {
        const next = Math.max(1, Math.floor(value || dimensions[key] || 1024));
        const width = key === "width" ? next : dimensions.width || 1024;
        const height = key === "height" ? next : dimensions.height || 1024;
        onConfigChange("size", `${alignDimension(width, snapDimensionToStep)}x${alignDimension(height, snapDimensionToStep)}`);
    };

    const toggleCustom = () => {
        if (!allowCustomSize) return;
        const next = !customOpen;
        setCustomOpen(next);
        if (next && isPreset) {
            onConfigChange("size", `${alignDimension(dimensions.width || 1024, snapDimensionToStep)}x${alignDimension(dimensions.height || 1024, snapDimensionToStep)}`);
        }
    };

    return (
        <div className={className}>
            <SettingsSection
                title={t("settingsPanels.image.aspectRatio")}
                badge={pixelBadge}
                right={
                    allowCustomSize ? (
                        <SettingsMiniButton active={customOpen || !isPreset} onClick={toggleCustom}>
                            {t("settingsPanels.image.customSize", { defaultValue: "自定义" })}
                        </SettingsMiniButton>
                    ) : null
                }
            >
                <div className="grid grid-cols-4 gap-[5px]">
                    {modelAspectOptions.map((option) => (
                        <SettingsAspectTile
                            key={option.value}
                            selected={isPreset && size === option.value}
                            label={option.value === "auto" ? t("settingsPanels.common.auto") : option.label}
                            ratioWidth={option.width}
                            ratioHeight={option.height}
                            compact={dense}
                            onClick={() => {
                                setCustomOpen(false);
                                onConfigChange("size", option.value);
                            }}
                        />
                    ))}
                </div>
                {allowCustomSize && customOpen ? (
                    <div className="grid grid-cols-[1fr_12px_1fr_auto] items-center gap-1.5 pt-0.5">
                        <SettingsDimensionInput
                            prefix="W"
                            value={dimensions.width || 1024}
                            onCommit={(value) => updateDimension("width", value)}
                        />
                        <span className="text-center text-[11px]" style={{ color: p.muted }}>
                            ×
                        </span>
                        <SettingsDimensionInput
                            prefix="H"
                            value={dimensions.height || 1024}
                            onCommit={(value) => updateDimension("height", value)}
                        />
                        <SettingsSnapButton
                            active={snapDimensionToStep}
                            title={t("settingsPanels.image.align16Hint")}
                            onClick={() => setSnapDimensionToStep((prev) => !prev)}
                        />
                    </div>
                ) : null}
            </SettingsSection>
        </div>
    );
}

export function ImageSettingsTheme({ theme, children }: { theme: CanvasTheme; children: ReactNode }) {
    return (
        <ConfigProvider
            theme={{
                token: {
                    colorBgContainer: theme.toolbar.panel,
                    colorBgElevated: theme.toolbar.panel,
                    colorBorder: theme.node.stroke,
                    colorPrimary: theme.node.activeStroke,
                    colorText: theme.node.text,
                    colorTextLightSolid: theme.node.panel,
                },
                components: {
                    Button: {
                        defaultBg: theme.toolbar.panel,
                        defaultBorderColor: theme.node.stroke,
                        defaultColor: theme.node.text,
                    },
                },
            }}
        >
            {children}
        </ConfigProvider>
    );
}

export function imageQualityLabel(value: string) {
    return ["auto", "high", "medium", "low"].includes(value) ? i18n.t(`settingsPanels.common.${value}`) : value;
}

export function imageSizeLabel(size: string) {
    if (size === "auto") return i18n.t("settingsPanels.common.auto");
    return aspectOptions.find((item) => item.value === size)?.label || size;
}

/** 比例按钮上的固定尺寸只代表 auto 档，选了分辨率后要按同一套换算刷新预览的宽高。 */
function scaleAspect(option: { value: string; width: number; height: number }, resolution: string) {
    if (!option.width || !option.height || resolution === "auto") return option;
    try {
        const [width, height] = resolveRatioSize(resolution, option.value).split("x").map(Number);
        return { ...option, width, height };
    } catch {
        return option;
    }
}

function aspectFallbackDimensions(size: string, resolution: string) {
    const option = aspectOptions.find((item) => item.value === size);
    if (option) return scaleAspect(option, resolution);
    try {
        const [width, height] = resolveRatioSize(resolution, size).split("x").map(Number);
        return { width, height };
    } catch {
        return aspectOptions[0];
    }
}

function readSizeDimensions(size: string, fallback: { width: number; height: number }) {
    const match = size?.match(/^(\d+)x(\d+)$/);
    return {
        width: match ? Number(match[1]) : fallback.width,
        height: match ? Number(match[2]) : fallback.height,
    };
}

function alignDimension(value: number, enabled: boolean) {
    return enabled ? Math.ceil(value / DIMENSION_STEP) * DIMENSION_STEP : value;
}
