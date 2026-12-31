import { useState } from "react";
import { Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SettingsNumberBox, SettingsSection, SettingsSegmented } from "@/components/settings-panel-primitives";
import { reasoningEffortLabel, TextSettingsPanel } from "@/components/text-settings-panel";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { canvasThemes } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/use-theme-store";
import type { AiConfig, ReasoningEffort } from "@/stores/use-config-store";

type CanvasTextSettingsPopoverProps = {
    config: AiConfig;
    onConfigChange: (key: "reasoningEffort", value: ReasoningEffort) => void;
    count?: number;
    onCountChange?: (count: number) => void;
    buttonClassName?: string;
    placement?: "topLeft" | "top" | "topRight" | "bottomLeft" | "bottom" | "bottomRight";
};

export function CanvasTextSettingsPopover({
    config,
    onConfigChange,
    count,
    onCountChange,
    buttonClassName,
    placement = "bottomLeft",
}: CanvasTextSettingsPopoverProps) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [open, setOpen] = useState(false);

    const side = placement.startsWith("top") ? "top" : "bottom";
    const align = placement.endsWith("Right") ? "end" : placement === "top" || placement === "bottom" ? "center" : "start";

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className={cn(
                        "inline-flex h-8 max-w-[180px] cursor-pointer items-center justify-start gap-1.5 rounded-full border border-transparent bg-transparent px-2.5 text-sm font-normal shadow-none transition-colors outline-none",
                        "hover:bg-black/5 dark:hover:bg-white/10",
                        "data-[state=open]:bg-black/5 dark:data-[state=open]:bg-white/10 data-[state=open]:ring-2 data-[state=open]:ring-ring/20",
                        buttonClassName,
                    )}
                    style={{ color: theme.node.text }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <Settings2 className="size-3.5 shrink-0 opacity-80" />
                    <span className="truncate">
                        {t("canvas.controls.reasoning")} · {reasoningEffortLabel(config.reasoningEffort)}
                        {onCountChange ? ` · ${t("canvas.controls.generations", { count })}` : ""}
                    </span>
                </button>
            </PopoverTrigger>
            <PopoverContent
                data-canvas-no-zoom
                side={side}
                align={align}
                sideOffset={6}
                className="thin-scrollbar w-[332px] max-w-[calc(100vw-24px)] overflow-y-auto p-3"
                style={{ maxHeight: "min(460px, calc(var(--radix-popover-content-available-height) - 12px))" }}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onWheelCapture={(event) => event.stopPropagation()}
            >
                <div className="space-y-3">
                    <TextSettingsPanel config={config} onConfigChange={onConfigChange} theme={theme} showTitle={false} />
                    {onCountChange ? (
                        <SettingsSection title={t("settingsPanels.text.count")} meta="1–15">
                            <div className="grid grid-cols-[1fr_52px] items-center gap-1.5">
                                <SettingsSegmented
                                    value={String(count || 1)}
                                    items={[1, 2, 3, 4].map((value) => ({
                                        key: String(value),
                                        label: t("canvas.controls.generations", { count: value }),
                                    }))}
                                    onChange={(value) => onCountChange(Number(value) || 1)}
                                />
                                <SettingsNumberBox
                                    value={count || 1}
                                    min={1}
                                    max={15}
                                    onChange={(raw) => {
                                        const parsed = Math.floor(Number(raw));
                                        if (!Number.isFinite(parsed) || parsed < 1) return;
                                        onCountChange(Math.min(15, parsed));
                                    }}
                                    onBlur={(raw) => {
                                        const clamped = Math.max(1, Math.min(15, Math.floor(Number(raw) || 1)));
                                        onCountChange(clamped);
                                    }}
                                />
                            </div>
                        </SettingsSection>
                    ) : null}
                </div>
            </PopoverContent>
        </Popover>
    );
}
