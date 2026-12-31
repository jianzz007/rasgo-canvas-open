import { useTranslation } from "react-i18next";

import {
    SettingsNumberBox,
    SettingsOptionTile,
    SettingsSection,
    SettingsSegmented,
    SettingsSwitchRow,
    SettingsTextarea,
    useSettingsPalette,
} from "@/components/settings-panel-primitives";
import {
    audioFormatOptions,
    audioSpeedLabel,
    audioVoiceOptions,
    normalizeAudioFormatValue,
    normalizeAudioSpeedValue,
    normalizeAudioVoiceValue,
} from "@/lib/audio-generation";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { localComfyAudioEngine, localComfyTTSEngine, type AiConfig } from "@/stores/use-config-store";

const speedOptions = ["0.75", "1", "1.25", "1.5"];

type AudioSettingKey =
    | "audioVoice"
    | "audioFormat"
    | "audioSpeed"
    | "audioInstructions"
    | "audioLyrics"
    | "audioSeconds"
    | "audioSeed";

type AudioSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: AudioSettingKey, value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function AudioSettingsPanel({
    config,
    onConfigChange,
    theme,
    showTitle = true,
    className = "w-[308px] space-y-3",
}: AudioSettingsPanelProps) {
    const { t } = useTranslation();
    const p = useSettingsPalette();

    const engine = localComfyAudioEngine(config, config.model);
    if (engine) {
        return (
            <LocalComfyAudioSettingsPanel
                config={config}
                engine={engine}
                onConfigChange={onConfigChange}
                theme={theme}
                showTitle={showTitle}
                className={className}
            />
        );
    }

    const ttsEngine = localComfyTTSEngine(config, config.model);
    if (ttsEngine) {
        return (
            <LocalTtsSettingsPanel
                config={config}
                engine={ttsEngine}
                onConfigChange={onConfigChange}
                theme={theme}
                showTitle={showTitle}
                className={className}
            />
        );
    }

    const voice = normalizeAudioVoiceValue(config.audioVoice);
    const format = normalizeAudioFormatValue(config.audioFormat);
    const speed = normalizeAudioSpeedValue(config.audioSpeed);

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.audio.title")}</div> : null}

            <SettingsSection title={t("settingsPanels.audio.voice")}>
                <div className="grid grid-cols-4 gap-[5px]">
                    {audioVoiceOptions.map((item) => (
                        <SettingsOptionTile
                            key={item.value}
                            selected={voice === item.value}
                            className="h-7 px-1.5 text-[11.5px]"
                            onClick={() => onConfigChange("audioVoice", item.value)}
                        >
                            {item.label}
                        </SettingsOptionTile>
                    ))}
                </div>
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.audio.format")}>
                <div className="grid grid-cols-3 gap-[5px]">
                    {audioFormatOptions.map((item) => (
                        <SettingsOptionTile
                            key={item.value}
                            selected={format === item.value}
                            onClick={() => onConfigChange("audioFormat", item.value)}
                        >
                            {item.label}
                        </SettingsOptionTile>
                    ))}
                </div>
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.audio.speed")} meta="0.25–4×">
                <div className="grid grid-cols-[1fr_58px] items-center gap-1.5">
                    <SettingsSegmented
                        value={speed}
                        items={speedOptions.map((value) => ({ key: value, label: audioSpeedLabel(value) }))}
                        onChange={(value) => onConfigChange("audioSpeed", value)}
                    />
                    <SettingsNumberBox
                        value={config.audioSpeed || "1"}
                        min={0.25}
                        max={4}
                        step={0.05}
                        onChange={(value) => onConfigChange("audioSpeed", value)}
                        onBlur={(value) => onConfigChange("audioSpeed", normalizeAudioSpeedValue(value))}
                    />
                </div>
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.audio.instructions")}>
                <SettingsTextarea
                    value={config.audioInstructions || ""}
                    placeholder={t("settingsPanels.audio.instructionsPlaceholder")}
                    className="h-16"
                    onChange={(value) => onConfigChange("audioInstructions", value)}
                />
            </SettingsSection>
        </div>
    );
}

/** 三个本地引擎的时长上界（与服务端 AUDIO_ENGINES.maxSeconds 同源；改一边必须同步另一边）。 */
const LOCAL_AUDIO_MAX_SECONDS: Record<"ace" | "music3" | "sfx", number> = { ace: 600, music3: 360, sfx: 47.6 };

function LocalComfyAudioSettingsPanel({
    config,
    engine,
    onConfigChange,
    showTitle = true,
    className,
}: AudioSettingsPanelProps & { engine: "ace" | "music3" | "sfx" }) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const maxSeconds = LOCAL_AUDIO_MAX_SECONDS[engine];
    const seconds = Math.max(1, Math.min(maxSeconds, Math.floor(Number(config.audioSeconds) || 60)));
    const seed = Math.floor(Number(config.audioSeed));
    const randomSeed = !Number.isFinite(seed) || seed < 0;
    const showLyrics = engine !== "sfx";

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.audio.title")}</div> : null}
            <div className="text-[11px] leading-4" style={{ color: p.faint }}>
                {t(`settingsPanels.audio.localHint_${engine}`)}
            </div>

            {showLyrics ? (
                <SettingsSection title={t("settingsPanels.audio.lyrics")}>
                    <SettingsTextarea
                        value={config.audioLyrics || ""}
                        placeholder={t("settingsPanels.audio.lyricsPlaceholder")}
                        className="h-24"
                        onChange={(value) => onConfigChange("audioLyrics", value)}
                    />
                </SettingsSection>
            ) : null}

            <SettingsSection title={t("settingsPanels.audio.duration")} meta={`1–${maxSeconds}s`}>
                <SettingsNumberBox
                    value={String(seconds)}
                    min={1}
                    max={maxSeconds}
                    suffix="s"
                    onChange={(value) => onConfigChange("audioSeconds", value)}
                    onBlur={(value) =>
                        onConfigChange("audioSeconds", String(Math.max(1, Math.min(maxSeconds, Math.floor(Number(value) || 60)))))
                    }
                />
            </SettingsSection>

            <SettingsSection title={t("settingsPanels.audio.output")}>
                <div className="space-y-1.5">
                    <SettingsSwitchRow
                        surface
                        label={t("settingsPanels.audio.seedRandom")}
                        checked={randomSeed}
                        onChange={(checked) =>
                            onConfigChange("audioSeed", checked ? "-1" : String(Math.floor(Math.random() * 2147483647)))
                        }
                    />
                    {!randomSeed ? (
                        <SettingsNumberBox
                            value={String(seed)}
                            min={0}
                            max={2147483647}
                            onChange={(value) =>
                                onConfigChange("audioSeed", String(Math.max(0, Math.min(2147483647, Math.floor(Number(value) || 0)))))
                            }
                        />
                    ) : null}
                </div>
            </SettingsSection>
        </div>
    );
}

function LocalTtsSettingsPanel({
    config,
    engine,
    onConfigChange,
    showTitle = true,
    className,
}: AudioSettingsPanelProps & { engine: "dub" | "chat" }) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const seed = Math.floor(Number(config.audioSeed));
    const randomSeed = !Number.isFinite(seed) || seed < 0;

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.audio.title")}</div> : null}
            <div className="text-[11px] leading-4" style={{ color: p.faint }}>
                {t(`settingsPanels.audio.ttsHint_${engine}`)}
            </div>

            {engine === "dub" ? (
                <SettingsSection title={t("settingsPanels.audio.emotion")}>
                    <SettingsTextarea
                        value={config.audioInstructions || ""}
                        placeholder={t("settingsPanels.audio.emotionPlaceholder")}
                        className="h-16"
                        onChange={(value) => onConfigChange("audioInstructions", value)}
                    />
                </SettingsSection>
            ) : null}

            {engine === "chat" ? (
                <SettingsSection title={t("settingsPanels.audio.output")}>
                    <SettingsSwitchRow
                        surface
                        label={t("settingsPanels.audio.seedRandom")}
                        checked={randomSeed}
                        onChange={(checked) =>
                            onConfigChange("audioSeed", checked ? "-1" : String(Math.floor(Math.random() * 2147483647)))
                        }
                    />
                </SettingsSection>
            ) : null}
        </div>
    );
}
