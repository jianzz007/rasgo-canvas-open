import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
    SettingsAspectTile,
    SettingsDimensionInput,
    SettingsMiniButton,
    SettingsNumberBox,
    SettingsOptionTile,
    SettingsSection,
    SettingsSegmented,
    SettingsSwitchRow,
    useSettingsPalette,
} from "@/components/settings-panel-primitives";
import i18n from "@/i18n";
import { type CanvasTheme } from "@/lib/canvas-theme";
import {
    grokPreviewDurationOptions,
    isGrokImagineVideoModel,
    isGrokPreviewVideoModel,
    normalizeGrokPreviewSeconds,
} from "@/lib/grok-video";
import {
    boolConfig,
    isSeedanceFastModel,
    isSeedanceVideoConfig,
    normalizeSeedanceDuration,
    normalizeSeedanceRatio,
    normalizeSeedanceResolution,
    seedanceDurationOptions,
    seedancePixelLabel,
    seedanceRatioOptions,
    seedanceResolutionOptions,
} from "@/lib/seedance-video";
import { isMinimaxH3VideoModel } from "@/lib/video/minimax-h3-video";
import { isVendorCH3VideoModel, vendorCQualityFor } from "@/lib/video/vendorC-h3-video";
import {
    getVendorAModelSpec,
    isKlingPreviewVideoModel,
    isVendorASpecVideoModel,
    vendorADurationFor,
    vendorARatioFor,
    vendorAResolutionFor,
} from "@/lib/video/vendorA-video";
import {
    vendorBDurationFor,
    vendorBRatioFor,
    vendorBResolutionFor,
    getVendorBModelSpec,
    isVendorBSpecVideoModel,
} from "@/lib/video/vendorB-video";
import {
    findCustomVideoModelSpec,
    findVideoModelMeta,
    specDurationFor,
    specRatioFor,
    specResolutionFor,
    type VideoModelSpec,
} from "@/lib/video/video-model-spec";
import { isLocalComfyVideo, modelMatchesCapability, modelOptionName, useConfigStore, type AiConfig } from "@/stores/use-config-store";

const resolutionOptions = [
    { value: "360", label: "360p" },
    { value: "480", label: "480p" },
    { value: "540", label: "540p" },
    { value: "720", label: "720p" },
    { value: "1080", label: "1080p" },
    { value: "1440", label: "1440p" },
    { value: "2160", label: "2160p" },
];

// Grok Imagine Video 官方只接受 480p / 720p。
const grokResolutionOptions = [
    { value: "480", label: "480p" },
    { value: "720", label: "720p" },
];

// vendorC（WeNew）的 H3 只有 768p / 1080p 两档：它的「720p」实际输出 1344×768。
const vendorCResolutionOptions = [
    { value: "720", label: "768p" },
    { value: "1080", label: "1080p" },
];

const sizeOptions = [
    { value: "1280x720", labelKey: "landscape", width: 1280, height: 720 },
    { value: "720x1280", labelKey: "portrait", width: 720, height: 1280 },
    { value: "1024x1024", labelKey: "square", width: 1024, height: 1024 },
    { value: "1792x1024", labelKey: "widescreen", width: 1792, height: 1024 },
    { value: "1024x1792", labelKey: "tall", width: 1024, height: 1792 },
    { value: "auto", labelKey: "auto", width: 0, height: 0 },
];

const secondOptions = [6, 10, 12, 16, 20];
const vendorCSecondOptions = [5, 10, 15];

export const videoResolutionOptions = resolutionOptions.map((item) => ({ value: item.value, label: item.label }));
export const videoSizeOptions = sizeOptions.map((item) => ({
    value: item.value,
    get label() {
        return i18n.t(`settingsPanels.video.sizes.${item.labelKey}`);
    },
}));
export const videoSecondOptions = secondOptions.map((value) => String(value));

type VideoSettingsPanelProps = {
    config: AiConfig;
    /** 当前生成用的视频模型；工作台里它和 config.model 不同，必须显式传入。 */
    model?: string;
    onConfigChange: (
        key:
            | "vquality"
            | "size"
            | "videoSeconds"
            | "videoGenerateAudio"
            | "videoWatermark"
            | "videoVeda"
            | "videoTier"
            | "videoSeed"
            | "videoRefMode"
            | "videoMartialArts"
            | "videoMotionSpeed",
        value: string,
    ) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function VideoSettingsPanel(props: VideoSettingsPanelProps) {
    const { config, model: selectedModel } = props;
    const rawModel = localVideoModelValue(config, selectedModel);
    const model = resolveVideoSettingsModel(config, selectedModel);

    if (isLocalComfyVideo(config, rawModel)) {
        return <LocalComfyVideoSettingsPanel {...props} />;
    }
    const customSpec = findCustomVideoModelSpec(config.channels, rawModel || model);
    if (customSpec) {
        return <CustomSpecVideoSettingsPanel {...props} spec={customSpec} />;
    }
    const metaHint = findVideoModelMeta(config.channels, rawModel || model)?.hint;
    const panel = isSeedanceVideoConfig({ ...config, model }) ? (
        <SeedanceVideoSettingsPanel {...props} />
    ) : isVendorASpecVideoModel(model) ? (
        <VendorASpecVideoSettingsPanel {...props} modelName={model} />
    ) : isVendorBSpecVideoModel(model) ? (
        <VendorBSpecVideoSettingsPanel {...props} modelName={model} />
    ) : (
        <CloudVideoSettingsPanel {...props} modelName={model} />
    );
    if (!metaHint) return panel;
    return (
        <div className="space-y-2">
            <VideoMetaHint text={metaHint} />
            {panel}
        </div>
    );
}

function VideoMetaHint({ text }: { text: string }) {
    const p = useSettingsPalette();
    return (
        <div className="text-[11px] leading-4" style={{ color: p.faint }}>
            {text}
        </div>
    );
}

/** 管理员在渠道模型配置中自定义的通用规格面板：一处配置，工作台/画布/composer 同源渲染。 */
function CustomSpecVideoSettingsPanel({
    config,
    onConfigChange,
    showTitle = true,
    className = "w-[308px] space-y-3",
    spec,
}: VideoSettingsPanelProps & { spec: VideoModelSpec }) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const ratio = specRatioFor(config.size || "", spec);
    const resolvedRes = specResolutionFor(config.vquality || "", spec);
    const resolution = resolvedRes ? normalizeVideoResolutionValue(resolvedRes) : "";
    const durationVal = specDurationFor(config.videoSeconds || "", spec);
    const generateAudio = boolConfig(config.videoGenerateAudio, spec.generateAudio?.default ?? true);
    const refMode = config.videoRefMode === "fl" ? "fl" : config.videoRefMode === "ref" ? "ref" : spec.refs?.defaultRefMode || "ref";
    const seed = Math.floor(Number(config.videoSeed));
    const randomSeed = !Number.isFinite(seed) || seed < 0;
    const martialArts = config.videoMartialArts === "true";

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.video.title")}</div> : null}
            {spec.hint ? (
                <div className="text-[11px] leading-4" style={{ color: p.faint }}>
                    {spec.hint}
                </div>
            ) : null}

            <SettingsSection title={t("settingsPanels.video.ratio")}>
                <div className="grid grid-cols-3 gap-[5px]">
                    {spec.ratios.map((value) => {
                        const preview = ratioPreview(value);
                        const label = value === "adaptive" || value === "auto" ? t("settingsPanels.video.adaptive") : value;
                        return (
                            <SettingsAspectTile
                                key={value}
                                selected={ratio === value}
                                label={label}
                                ratioWidth={preview.width}
                                ratioHeight={preview.height}
                                compact
                                onClick={() => onConfigChange("size", value)}
                            />
                        );
                    })}
                </div>
            </SettingsSection>

            {spec.refs?.refModeSwitch ? (
                <SettingsSection
                    title={t("settingsPanels.video.refMode")}
                    hint={t(refMode === "fl" ? "settingsPanels.video.refModeFlHint" : "settingsPanels.video.refModeRefHint")}
                >
                    <SettingsSegmented
                        value={refMode}
                        items={[
                            { key: "ref", label: t("settingsPanels.video.refModeRef") },
                            { key: "fl", label: t("settingsPanels.video.refModeFl") },
                        ]}
                        onChange={(value) => onConfigChange("videoRefMode", value)}
                    />
                </SettingsSection>
            ) : null}

            {spec.resolutions && spec.resolutions.length > 0 ? (
                <SettingsSection title={t("settingsPanels.video.quality")}>
                    <SettingsSegmented
                        value={resolution}
                        items={spec.resolutions.map((value) => ({ key: normalizeVideoResolutionValue(value), label: value }))}
                        onChange={(value) => onConfigChange("vquality", value)}
                    />
                </SettingsSection>
            ) : null}

            {spec.duration.mode === "enum" ? (
                <SettingsSection title={t("settingsPanels.video.duration")}>
                    <div className="grid grid-cols-4 gap-[5px]">
                        {spec.duration.options.map((opt) => {
                            const valStr = opt === "auto" ? "-1" : String(opt);
                            const isSelected = durationVal === opt;
                            return (
                                <SettingsOptionTile
                                    key={String(opt)}
                                    selected={isSelected}
                                    onClick={() => onConfigChange("videoSeconds", valStr)}
                                >
                                    {opt === "auto" ? t("settingsPanels.video.smart") : `${opt}s`}
                                </SettingsOptionTile>
                            );
                        })}
                    </div>
                </SettingsSection>
            ) : (
                <SettingsSection title={t("settingsPanels.video.duration")} meta={`${spec.duration.min}–${spec.duration.max}s`}>
                    <SettingsNumberBox
                        value={typeof durationVal === "number" ? durationVal : spec.duration.min}
                        min={spec.duration.min}
                        max={spec.duration.max}
                        step={1}
                        suffix="s"
                        onChange={(value) => onConfigChange("videoSeconds", value)}
                        onBlur={(value) => onConfigChange("videoSeconds", String(specDurationFor(value, spec)))}
                    />
                </SettingsSection>
            )}

            {spec.generateAudio?.enabled ? (
                <SettingsSwitchRow
                    label={t("settingsPanels.video.generateAudio")}
                    checked={generateAudio}
                    onChange={(checked) => onConfigChange("videoGenerateAudio", checked ? "true" : "false")}
                />
            ) : null}

            {spec.advanced?.seed || spec.advanced?.martialArts || spec.advanced?.motionSpeed ? (
                <SettingsSection title={t("settingsPanels.video.advanced")}>
                    <div className="space-y-1.5">
                        {spec.advanced?.seed ? (
                            <>
                                <SettingsSwitchRow
                                    surface
                                    label={t("settingsPanels.video.seedRandom")}
                                    checked={randomSeed}
                                    onChange={(checked) => onConfigChange("videoSeed", checked ? "-1" : String(Math.floor(Math.random() * 2147483647)))}
                                />
                                {!randomSeed ? (
                                    <SettingsNumberBox
                                        value={seed}
                                        min={0}
                                        max={9007199254740991}
                                        onChange={(value) => onConfigChange("videoSeed", String(Math.max(0, Math.min(9007199254740991, Math.floor(Number(value) || 0)))))}
                                    />
                                ) : null}
                            </>
                        ) : null}
                        {spec.advanced?.martialArts ? (
                            <SettingsSwitchRow
                                surface
                                label={t("settingsPanels.video.martialArts")}
                                checked={martialArts}
                                onChange={(checked) => onConfigChange("videoMartialArts", String(checked))}
                            />
                        ) : null}
                        {spec.advanced?.motionSpeed && martialArts ? (
                            <div className="flex items-center gap-2">
                                <span className="shrink-0 text-[11px]" style={{ color: p.faint }}>
                                    {t("settingsPanels.video.motionSpeed")}
                                </span>
                                <SettingsNumberBox
                                    value={config.videoMotionSpeed || String(spec.advanced.motionSpeed.min)}
                                    min={spec.advanced.motionSpeed.min}
                                    max={spec.advanced.motionSpeed.max}
                                    step={spec.advanced.motionSpeed.step}
                                    onChange={(value) => onConfigChange("videoMotionSpeed", value)}
                                />
                            </div>
                        ) : null}
                    </div>
                </SettingsSection>
            ) : null}
        </div>
    );
}

/** 坤肉AI 固定规格模型（可灵 V4.5 Preview、HappyWan Deal 720p）：比例、固定清晰度、整数时长均取渠道规格。 */
function VendorASpecVideoSettingsPanel({
    config,
    onConfigChange,
    showTitle = true,
    className = "w-[308px] space-y-3",
    modelName,
}: VideoSettingsPanelProps & { modelName: string }) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const spec = getVendorAModelSpec(modelName);
    const ratio = vendorARatioFor(config.size || "", spec.ratios) ?? spec.ratios[0];
    const resolution = normalizeVideoResolutionValue(vendorAResolutionFor(config.vquality, spec));
    const seconds = vendorADurationFor(config.videoSeconds, spec);

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.video.title")}</div> : null}
            {isKlingPreviewVideoModel(modelName) ? (
                <div className="text-[11px] leading-4" style={{ color: p.faint }}>
                    {t("settingsPanels.video.klingPreviewHint")}
                </div>
            ) : null}

            <SettingsSection title={t("settingsPanels.video.ratio")}>
                <div className="grid grid-cols-3 gap-[5px]">
                    {spec.ratios.map((value) => {
                        const preview = ratioPreview(value);
                        return (
                            <SettingsAspectTile
                                key={value}
                                selected={ratio === value}
                                label={value}
                                ratioWidth={preview.width}
                                ratioHeight={preview.height}
                                compact
                                onClick={() => onConfigChange("size", value)}
                            />
                        );
                    })}
                </div>
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.video.quality")}>
                <SettingsSegmented
                    value={resolution}
                    items={spec.resolutions.map((value) => ({ key: normalizeVideoResolutionValue(value), label: value }))}
                    onChange={(value) => onConfigChange("vquality", value)}
                />
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.video.duration")} meta={`${spec.minSeconds}–${spec.maxSeconds}s`}>
                <SettingsNumberBox
                    value={seconds}
                    min={spec.minSeconds}
                    max={spec.maxSeconds}
                    step={1}
                    suffix="s"
                    onChange={(value) => onConfigChange("videoSeconds", value)}
                    onBlur={(value) => onConfigChange("videoSeconds", String(vendorADurationFor(value, spec)))}
                />
            </SettingsSection>
        </div>
    );
}

/** 大趴菜API 规格模型（seedance-2.5-plus-9：720p / 5–30s；seedance-2.6-flash-2：720p / 4–30s；HappyWan：480p/720p/1080p / 2–45s）。 */
function VendorBSpecVideoSettingsPanel({
    config,
    onConfigChange,
    showTitle = true,
    className = "w-[308px] space-y-3",
    modelName,
}: VideoSettingsPanelProps & { modelName: string }) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const spec = getVendorBModelSpec(modelName);
    const ratio = vendorBRatioFor(config.size || "", spec.ratios);
    const resolution = normalizeVideoResolutionValue(vendorBResolutionFor(config.vquality, spec) || spec.defaultResolution || "720p");
    const seconds = vendorBDurationFor(config.videoSeconds, spec);
    const resolutions = spec.resolutions ?? [];

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.video.title")}</div> : null}

            <SettingsSection title={t("settingsPanels.video.ratio")}>
                <div className="grid grid-cols-3 gap-[5px]">
                    {spec.ratios.map((value) => {
                        const preview = ratioPreview(value);
                        return (
                            <SettingsAspectTile
                                key={value}
                                selected={ratio === value}
                                label={value}
                                ratioWidth={preview.width}
                                ratioHeight={preview.height}
                                compact
                                onClick={() => onConfigChange("size", value)}
                            />
                        );
                    })}
                </div>
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.video.quality")}>
                <SettingsSegmented
                    value={resolution}
                    items={resolutions.map((value) => ({ key: normalizeVideoResolutionValue(value), label: value }))}
                    onChange={(value) => onConfigChange("vquality", value)}
                />
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.video.duration")} meta={`${spec.minSeconds}–${spec.maxSeconds}s`}>
                <SettingsNumberBox
                    value={seconds}
                    min={spec.minSeconds}
                    max={spec.maxSeconds}
                    step={1}
                    suffix="s"
                    onChange={(value) => onConfigChange("videoSeconds", value)}
                    onBlur={(value) => onConfigChange("videoSeconds", String(vendorBDurationFor(value, spec)))}
                />
            </SettingsSection>
        </div>
    );
}

function CloudVideoSettingsPanel({
    config,
    modelName: model,
    onConfigChange,
    showTitle = true,
    className = "w-[308px] space-y-3",
}: VideoSettingsPanelProps & { modelName: string }) {
    const { t } = useTranslation();
    const p = useSettingsPalette();

    const isGrokPreview = isGrokPreviewVideoModel(model);
    const isVendorCH3 = isVendorCH3VideoModel(model);
    const showRefMode = isMinimaxH3VideoModel(model) || isVendorCH3;
    const refMode = config.videoRefMode === "fl" ? "fl" : "ref";
    const seconds = isGrokPreview ? normalizeGrokPreviewSeconds(config.videoSeconds, model) : config.videoSeconds || "6";
    const size = normalizeVideoSizeValue(config.size);
    const dimensions = readSizeDimensions(size);
    const currentResolutionOptions = videoResolutionOptionsForModel(model);
    const resolution = normalizeVideoResolutionForModel(config.vquality, model);
    const showResolutionInput = !isGrokImagineVideoModel(model) && !isVendorCH3;
    const currentSizeOptions = isGrokPreview ? sizeOptions.filter((item) => item.value !== "auto") : sizeOptions;
    const currentSecondOptions = isGrokPreview
        ? grokPreviewDurationOptions
        : isVendorCH3
          ? vendorCSecondOptions
          : secondOptions;
    const maxSeconds = isGrokPreview || isVendorCH3 ? 15 : 20;

    const isPresetSize = currentSizeOptions.some((item) => item.value === size);
    const [customSizeOpen, setCustomSizeOpen] = useState(!isPresetSize && size !== "auto");
    useEffect(() => {
        if (!isPresetSize && size !== "auto") setCustomSizeOpen(true);
    }, [isPresetSize, size]);

    const sizeBadge = size === "auto" ? null : `${dimensions.width} × ${dimensions.height}`;

    const updateDimension = (key: "width" | "height", value: number) => {
        const next = Math.max(1, Math.floor(value || dimensions[key] || 720));
        onConfigChange(
            "size",
            `${key === "width" ? next : dimensions.width || 1280}x${key === "height" ? next : dimensions.height || 720}`,
        );
    };

    const toggleCustomSize = () => {
        const next = !customSizeOpen;
        setCustomSizeOpen(next);
        if (next && size === "auto") {
            onConfigChange("size", "1280x720");
        }
    };

    const useCompactResolutionBar = currentResolutionOptions.length <= 3 && !showResolutionInput;
    const useCompactSecondBar = currentSecondOptions.length <= 3;

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.video.title")}</div> : null}

            <SettingsSection
                title={t("settingsPanels.video.size")}
                badge={sizeBadge}
                right={
                    <SettingsMiniButton active={customSizeOpen || !isPresetSize} onClick={toggleCustomSize}>
                        {t("settingsPanels.image.customSize", { defaultValue: "自定义" })}
                    </SettingsMiniButton>
                }
            >
                <div className="grid grid-cols-3 gap-[5px]">
                    {currentSizeOptions.map((item) => (
                        <SettingsAspectTile
                            key={item.value}
                            selected={size === item.value}
                            label={t(`settingsPanels.video.sizes.${item.labelKey}`)}
                            ratioWidth={item.width}
                            ratioHeight={item.height}
                            compact
                            onClick={() => {
                                setCustomSizeOpen(false);
                                onConfigChange("size", item.value);
                            }}
                        />
                    ))}
                </div>
                {customSizeOpen ? (
                    <div className="grid grid-cols-[1fr_12px_1fr] items-center gap-1.5 pt-0.5">
                        <SettingsDimensionInput
                            prefix="W"
                            value={dimensions.width || 1280}
                            onCommit={(value) => updateDimension("width", value)}
                        />
                        <span className="text-center text-[11px]" style={{ color: p.muted }}>
                            ×
                        </span>
                        <SettingsDimensionInput
                            prefix="H"
                            value={dimensions.height || 720}
                            onCommit={(value) => updateDimension("height", value)}
                        />
                    </div>
                ) : null}
            </SettingsSection>

            {showRefMode ? (
                <SettingsSection
                    title={t("settingsPanels.video.refMode")}
                    hint={t(refMode === "fl" ? "settingsPanels.video.refModeFlHint" : "settingsPanels.video.refModeRefHint")}
                >
                    <SettingsSegmented
                        value={refMode}
                        items={[
                            { key: "ref", label: t("settingsPanels.video.refModeRef") },
                            { key: "fl", label: t("settingsPanels.video.refModeFl") },
                        ]}
                        onChange={(value) => onConfigChange("videoRefMode", value)}
                    />
                </SettingsSection>
            ) : null}

            {isGrokPreview ? null : (
                <SettingsSection title={t("settingsPanels.video.quality")}>
                    {useCompactResolutionBar ? (
                        <SettingsSegmented
                            value={resolution}
                            items={currentResolutionOptions.map((item) => ({ key: item.value, label: item.label }))}
                            onChange={(value) => onConfigChange("vquality", value)}
                        />
                    ) : (
                        <div className="grid grid-cols-4 gap-[5px]">
                            {currentResolutionOptions.map((item) => (
                                <SettingsOptionTile
                                    key={item.value}
                                    selected={resolution === item.value}
                                    onClick={() => onConfigChange("vquality", item.value)}
                                >
                                    {item.label}
                                </SettingsOptionTile>
                            ))}
                            {showResolutionInput ? (
                                <SettingsNumberBox
                                    value={resolution}
                                    min={1}
                                    suffix="p"
                                    onChange={(value) => onConfigChange("vquality", value)}
                                />
                            ) : null}
                        </div>
                    )}
                </SettingsSection>
            )}

            <SettingsSection title={t("settingsPanels.video.seconds")} meta={`1–${maxSeconds}s`}>
                {useCompactSecondBar ? (
                    <div className="grid grid-cols-[1fr_62px] items-center gap-1.5">
                        <SettingsSegmented
                            value={seconds}
                            items={currentSecondOptions.map((val) => ({ key: String(val), label: `${val}s` }))}
                            onChange={(value) => onConfigChange("videoSeconds", value)}
                        />
                        <SettingsNumberBox
                            value={seconds}
                            min={1}
                            max={maxSeconds}
                            suffix="s"
                            onChange={(value) => onConfigChange("videoSeconds", value)}
                        />
                    </div>
                ) : (
                    <div className="grid grid-cols-3 gap-[5px]">
                        {currentSecondOptions.map((value) => (
                            <SettingsOptionTile
                                key={value}
                                selected={seconds === String(value)}
                                onClick={() => onConfigChange("videoSeconds", String(value))}
                            >
                                {value}s
                            </SettingsOptionTile>
                        ))}
                        <SettingsNumberBox
                            value={seconds}
                            min={1}
                            max={maxSeconds}
                            suffix="s"
                            onChange={(value) => onConfigChange("videoSeconds", value)}
                        />
                    </div>
                )}
            </SettingsSection>
        </div>
    );
}

function SeedanceVideoSettingsPanel({
    config,
    model: selectedModel,
    onConfigChange,
    showTitle,
    className,
}: VideoSettingsPanelProps) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const model = resolveVideoSettingsModel(config, selectedModel);
    const resolution = normalizeSeedanceResolution(config.vquality, model);
    const ratio = normalizeSeedanceRatio(config.size);
    const duration = normalizeSeedanceDuration(config.videoSeconds);
    const generateAudio = boolConfig(config.videoGenerateAudio, true);
    const isFast = isSeedanceFastModel(model);

    const pixelBadge =
        ratio === "adaptive" ? null : seedancePixelLabel(resolution, ratio).replace("x", " × ");

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.video.title")}</div> : null}

            <SettingsSection title={t("settingsPanels.video.ratio")} badge={pixelBadge}>
                <div className="grid grid-cols-4 gap-[5px]">
                    {seedanceRatioOptions.map((item) => {
                        const preview = ratioPreview(item.value);
                        const isAdaptive = item.value === "adaptive";
                        return (
                            <SettingsAspectTile
                                key={item.value}
                                selected={ratio === item.value}
                                label={isAdaptive ? t("settingsPanels.video.adaptive") : item.value}
                                ratioWidth={preview.width}
                                ratioHeight={preview.height}
                                compact
                                className={isAdaptive ? "col-span-2" : undefined}
                                onClick={() => onConfigChange("size", item.value)}
                            />
                        );
                    })}
                </div>
            </SettingsSection>

            <SettingsSection
                title={t("settingsPanels.video.resolution")}
                hint={isFast ? "fast 模型上限 720p" : undefined}
            >
                <SettingsSegmented
                    value={resolution}
                    items={seedanceResolutionOptions.map((item) => ({
                        key: item.value,
                        label: item.label,
                        disabled: item.value === "1080p" && isFast,
                    }))}
                    onChange={(value) => onConfigChange("vquality", value)}
                />
            </SettingsSection>

            <SettingsSection
                title={t("settingsPanels.video.duration")}
                badge={duration === -1 ? t("settingsPanels.video.smart") : `${duration}s`}
            >
                <div className="grid grid-cols-4 gap-[5px]">
                    {seedanceDurationOptions.map((value) => (
                        <SettingsOptionTile
                            key={value}
                            selected={duration === value}
                            onClick={() => onConfigChange("videoSeconds", String(value))}
                        >
                            {value === -1 ? t("settingsPanels.video.smart") : `${value}s`}
                        </SettingsOptionTile>
                    ))}
                </div>
            </SettingsSection>

            {/* 按用户拍板：移除「添加水印」开关，仅保留「生成声音」 */}
            <SettingsSwitchRow
                label={t("settingsPanels.video.generateAudio")}
                checked={generateAudio}
                onChange={(checked) => onConfigChange("videoGenerateAudio", String(checked))}
            />
        </div>
    );
}

/** 与 resolveVideoSettingsModel 同源，但保留「渠道::模型」原值 —— 判渠道只能用带前缀的那份。 */
function localVideoModelValue(config: AiConfig, selectedModel?: string) {
    if (selectedModel?.trim()) return selectedModel.trim();
    return modelMatchesCapability(config, config.model, "video") ? config.model : config.videoModel;
}

const LOCAL_VIDEO_PLANS = [
    { size: "1280x720", aspect: 1344 / 768, labelKey: "planLandscape", tiers: ["1344×768", "896×512", "672×384"] },
    { size: "720x1280", aspect: 768 / 1344, labelKey: "planPortrait", tiers: ["768×1344", "512×896", "384×672"] },
    { size: "1024x1024", aspect: 1, labelKey: "planSquare", tiers: ["768×768", "512×512", "384×384"] },
    { size: "1024x768", aspect: 1024 / 768, labelKey: "planFourThree", tiers: ["1024×768", "768×576", "512×384"] },
];
const LOCAL_VIDEO_QUALITY = ["720", "540", "360"];
const LOCAL_VIDEO_REF_MODES = [
    { value: "fl", labelKey: "refModeFl" },
    { value: "ref", labelKey: "refModeRef" },
];
const LOCAL_VIDEO_SECONDS = [5, 10, 14];
const LOCAL_VIDEO_MAX_SECONDS = 15;
const LOCAL_VIDEO_FPS = 24;
const LOCAL_VIDEO_TIERS = [
    { value: "speed", labelKey: "tierSpeed" },
    { value: "balanced", labelKey: "tierBalanced" },
    { value: "quality", labelKey: "tierQuality" },
];

function nearestLocalPlanSize(value: string) {
    const matched = /^(\d+)\s*[:x]\s*(\d+)$/i.exec(String(value || "").trim());
    if (!matched) return LOCAL_VIDEO_PLANS[0].size;
    const aspect = Number(matched[1]) / Number(matched[2]);
    if (!Number.isFinite(aspect) || aspect <= 0) return LOCAL_VIDEO_PLANS[0].size;
    const distance = (item: { aspect: number }) => Math.abs(Math.log(aspect / item.aspect));
    return LOCAL_VIDEO_PLANS.reduce((best, item) => (distance(item) < distance(best) ? item : best), LOCAL_VIDEO_PLANS[0]).size;
}

function localVideoSeconds(value: string) {
    return Math.max(1, Math.min(LOCAL_VIDEO_MAX_SECONDS, Math.floor(Number(value) || 5)));
}

function localVideoFrames(seconds: number) {
    const k = Math.max(0, Math.ceil((seconds * LOCAL_VIDEO_FPS - 5) / 17));
    return Math.min(k * 17 + 5, 362);
}

/** 本地 MiniMax-H3 的设置面板（同样按 R2-A 纯扁平规范重构）。 */
function LocalComfyVideoSettingsPanel({ config, onConfigChange, showTitle = true, className }: VideoSettingsPanelProps) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const normalized = normalizeVideoSizeValue(config.size);
    const planSize = LOCAL_VIDEO_PLANS.some((item) => item.size === normalized) ? normalized : nearestLocalPlanSize(normalized);
    const plan = LOCAL_VIDEO_PLANS.find((item) => item.size === planSize) || LOCAL_VIDEO_PLANS[0];
    const quality = LOCAL_VIDEO_QUALITY.includes(config.vquality) ? config.vquality : "720";
    const tierIndex = LOCAL_VIDEO_QUALITY.indexOf(quality);
    const refMode = config.videoRefMode === "ref" ? "ref" : "fl";
    const tier = config.videoTier === "balanced" || config.videoTier === "quality" ? config.videoTier : "speed";
    const seconds = localVideoSeconds(config.videoSeconds);
    const actualSeconds = (localVideoFrames(seconds) / LOCAL_VIDEO_FPS).toFixed(1);
    const onPlan = LOCAL_VIDEO_SECONDS.includes(seconds);
    const seed = Math.floor(Number(config.videoSeed));
    const randomSeed = !Number.isFinite(seed) || seed < 0;

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.video.title")}</div> : null}

            <SettingsSection
                title={t("settingsPanels.video.size")}
                badge={plan.tiers[tierIndex]}
                hint={tierIndex === 0 ? undefined : t("settingsPanels.video.tierOffPlan")}
            >
                <SettingsSegmented
                    value={planSize}
                    items={LOCAL_VIDEO_PLANS.map((item) => ({
                        key: item.size,
                        label: t(`settingsPanels.video.${item.labelKey}`),
                    }))}
                    onChange={(value) => onConfigChange("size", value)}
                />
            </SettingsSection>

            <SettingsSection
                title={t("settingsPanels.video.refMode")}
                hint={t(refMode === "ref" ? "settingsPanels.video.refModeRefHint" : "settingsPanels.video.refModeFlHint")}
            >
                <SettingsSegmented
                    value={refMode}
                    items={LOCAL_VIDEO_REF_MODES.map((item) => ({
                        key: item.value,
                        label: t(`settingsPanels.video.${item.labelKey}`),
                    }))}
                    onChange={(value) => onConfigChange("videoRefMode", value)}
                />
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.video.quality")}>
                <SettingsSegmented
                    value={quality}
                    items={LOCAL_VIDEO_QUALITY.map((value) => ({
                        key: value,
                        label: videoResolutionLabel(value),
                    }))}
                    onChange={(value) => onConfigChange("vquality", value)}
                />
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.video.tier")} hint={t(`settingsPanels.video.tierHint_${tier}`)}>
                <SettingsSegmented
                    value={tier}
                    items={LOCAL_VIDEO_TIERS.map((item) => ({
                        key: item.value,
                        label: t(`settingsPanels.video.${item.labelKey}`),
                    }))}
                    onChange={(value) => onConfigChange("videoTier", value)}
                />
            </SettingsSection>

            <SettingsSection
                title={t("settingsPanels.video.duration")}
                hint={onPlan ? undefined : t("settingsPanels.video.localOffPlan", { want: seconds, actual: actualSeconds })}
            >
                <div className="grid grid-cols-[1fr_62px] items-center gap-1.5">
                    <SettingsSegmented
                        value={String(seconds)}
                        items={LOCAL_VIDEO_SECONDS.map((value) => ({ key: String(value), label: `${value}s` }))}
                        onChange={(value) => onConfigChange("videoSeconds", value)}
                    />
                    <SettingsNumberBox
                        value={seconds}
                        min={1}
                        max={LOCAL_VIDEO_MAX_SECONDS}
                        suffix="s"
                        onChange={(value) => onConfigChange("videoSeconds", String(localVideoSeconds(value)))}
                    />
                </div>
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.video.output")} hint={t("settingsPanels.video.localBusy")}>
                <div className="space-y-1.5">
                    <SettingsSwitchRow
                        surface
                        label={t("settingsPanels.video.generateAudio")}
                        checked={boolConfig(config.videoGenerateAudio, true)}
                        onChange={(checked) => onConfigChange("videoGenerateAudio", String(checked))}
                    />
                    <SettingsSwitchRow
                        surface
                        label={
                            tier === "speed"
                                ? t("settingsPanels.video.veda")
                                : `${t("settingsPanels.video.veda")} · ${t("settingsPanels.video.vedaSpeedOnly")}`
                        }
                        checked={tier === "speed" ? boolConfig(config.videoVeda, true) : false}
                        disabled={tier !== "speed"}
                        onChange={(checked) => onConfigChange("videoVeda", String(checked))}
                    />
                    <SettingsSwitchRow
                        surface
                        label={t("settingsPanels.video.seedRandom")}
                        checked={randomSeed}
                        onChange={(checked) =>
                            onConfigChange("videoSeed", checked ? "-1" : String(Math.floor(Math.random() * 2147483647)))
                        }
                    />
                    {!randomSeed ? (
                        <SettingsNumberBox
                            value={seed}
                            min={0}
                            max={2147483647}
                            onChange={(value) =>
                                onConfigChange("videoSeed", String(Math.max(0, Math.min(2147483647, Math.floor(Number(value) || 0)))))
                            }
                        />
                    ) : null}
                </div>
            </SettingsSection>
        </div>
    );
}

export function videoResolutionLabel(value: string, model = "") {
    const customSpec = findCustomVideoModelSpec(useConfigStore.getState().config.channels, model);
    if (customSpec) {
        const res = specResolutionFor(value, customSpec);
        return res || i18n.t("settingsPanels.video.adaptive");
    }
    if (isVendorASpecVideoModel(model)) return getVendorAModelSpec(model).defaultResolution;
    if (isVendorBSpecVideoModel(model)) {
        const spec = getVendorBModelSpec(model);
        if (spec.resolutions?.length === 1) return spec.resolutions[0];
        return `${normalizeVideoResolutionValue(value)}p`;
    }
    return `${normalizeVideoResolutionValue(value)}p`;
}

export function videoSizeLabel(value: string, model = "") {
    const customSpec = findCustomVideoModelSpec(useConfigStore.getState().config.channels, model);
    if (customSpec) {
        const ratio = specRatioFor(value, customSpec);
        return ratio === "adaptive" || ratio === "auto" ? i18n.t("settingsPanels.video.adaptive") : ratio;
    }
    if (isVendorASpecVideoModel(model)) {
        const spec = getVendorAModelSpec(model);
        return vendorARatioFor(value, spec.ratios) ?? spec.ratios[0];
    }
    if (isVendorBSpecVideoModel(model)) return vendorBRatioFor(value, getVendorBModelSpec(model).ratios);
    if (value === "adaptive" || value === "auto") return i18n.t("settingsPanels.video.adaptive");
    const size = normalizeVideoSizeValue(value);
    const option = sizeOptions.find((item) => item.value === size);
    return option ? i18n.t(`settingsPanels.video.sizes.${option.labelKey}`) : size;
}

export function videoSecondsLabel(value: string, model = "") {
    const customSpec = findCustomVideoModelSpec(useConfigStore.getState().config.channels, model);
    if (customSpec) {
        const dur = specDurationFor(value, customSpec);
        return dur === "auto" ? i18n.t("settingsPanels.video.smart") : `${dur}s`;
    }
    if (isVendorASpecVideoModel(model)) {
        return `${vendorADurationFor(value, getVendorAModelSpec(model))}s`;
    }
    if (isVendorBSpecVideoModel(model)) return `${vendorBDurationFor(value, getVendorBModelSpec(model))}s`;
    if (String(value).trim() === "-1") return i18n.t("settingsPanels.video.smart");
    return `${value || "6"}s`;
}

export function normalizeVideoSizeValue(value: string) {
    if (value === "auto") return "auto";
    if (/^\d+x\d+$/.test(value || "")) return value;
    return ["9:16", "2:3", "3:4"].includes(value) ? "720x1280" : "1280x720";
}

function resolveVideoSettingsModel(config: AiConfig, selectedModel?: string) {
    if (selectedModel?.trim()) return modelOptionName(selectedModel);
    return modelOptionName(modelMatchesCapability(config, config.model, "video") ? config.model : config.videoModel);
}

function videoResolutionOptionsForModel(model: string) {
    if (isVendorCH3VideoModel(model)) return vendorCResolutionOptions;
    return isGrokImagineVideoModel(model) ? grokResolutionOptions : resolutionOptions;
}

function normalizeVideoResolutionForModel(value: string, model: string) {
    const resolution = normalizeVideoResolutionValue(value);
    if (isVendorCH3VideoModel(model)) return vendorCQualityFor(value) === "1080p" ? "1080" : "720";
    if (!isGrokImagineVideoModel(model)) return resolution;
    return resolution === "480" ? "480" : "720";
}

export function normalizeVideoResolutionValue(value: string) {
    const normalized = String(value || "")
        .trim()
        .toLowerCase();
    if (normalized === "480p" || normalized === "low") return "480";
    if (normalized === "720p" || normalized === "auto" || normalized === "high" || normalized === "medium" || normalized === "hd") {
        return "720";
    }
    if (normalized === "fhd") return "1080";
    if (normalized === "2k" || normalized === "qhd") return "1440";
    if (normalized === "4k" || normalized === "uhd") return "2160";
    const resolution = normalized.replace(/p$/i, "");
    return /^\d+$/.test(resolution) ? resolution : "720";
}

function readSizeDimensions(size: string) {
    if (size === "auto") return { width: 0, height: 0 };
    const match = size.match(/^(\d+)x(\d+)$/);
    return { width: Number(match?.[1]) || 1280, height: Number(match?.[2]) || 720 };
}

function ratioPreview(ratio: string) {
    if (ratio === "9:16") return { width: 9, height: 16 };
    if (ratio === "1:1") return { width: 1, height: 1 };
    if (ratio === "4:3") return { width: 4, height: 3 };
    if (ratio === "3:4") return { width: 3, height: 4 };
    if (ratio === "21:9") return { width: 21, height: 9 };
    if (ratio === "adaptive") return { width: 0, height: 0 };
    return { width: 16, height: 9 };
}
