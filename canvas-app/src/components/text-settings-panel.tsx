import { useTranslation } from "react-i18next";

import { SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import i18n from "@/i18n";
import { type CanvasTheme } from "@/lib/canvas-theme";
import type { AiConfig, ReasoningEffort } from "@/stores/use-config-store";

const reasoningEffortOptions: ReasoningEffort[] = ["auto", "low", "medium", "high", "xhigh"];

type TextSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: "reasoningEffort", value: ReasoningEffort) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function TextSettingsPanel({
    config,
    onConfigChange,
    showTitle = true,
    className = "space-y-3",
}: TextSettingsPanelProps) {
    const { t } = useTranslation();
    const p = useSettingsPalette();

    return (
        <div className={className} style={{ color: p.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-sm font-semibold">{t("settingsPanels.text.title")}</div> : null}
            <SettingsSection title={t("settingsPanels.text.reasoning")}>
                <SettingsSegmented
                    value={config.reasoningEffort || "auto"}
                    items={reasoningEffortOptions.map((value) => ({
                        key: value,
                        label: t(`settingsPanels.common.${value}`),
                    }))}
                    onChange={(value) => onConfigChange("reasoningEffort", value)}
                />
            </SettingsSection>
        </div>
    );
}

export function reasoningEffortLabel(value: ReasoningEffort) {
    return reasoningEffortOptions.includes(value) ? i18n.t(`settingsPanels.common.${value}`) : value;
}
