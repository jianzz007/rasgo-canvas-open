import { useState } from "react";
import { Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { IMAGE_MAX_COUNT, ImageSettingsPanel, imageQualityLabel, imageSizeLabel } from "@/components/image-settings-panel";
import { findCustomImageModelSpec, formatImageResolutionLabel, specImageMaxCountForRole, specImageQualityFor, specImageSizeFor } from "@/lib/image/image-model-spec";
import { isAdminUser } from "@/services/api/auth";
import { useUserStore } from "@/stores/use-user-store";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { canvasThemes } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/use-theme-store";
import { effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";

type CanvasImageSettingsPopoverProps = {
    config: AiConfig;
    onConfigChange: (key: keyof AiConfig, value: string) => void;
    onMissingConfig?: () => void;
    onOpenChange?: (open: boolean) => void;
    buttonClassName?: string;
    getPopupContainer?: (triggerNode: HTMLElement) => HTMLElement;
    placement?: "topLeft" | "top" | "topRight" | "bottomLeft" | "bottom" | "bottomRight";
    autoAdjustOverflow?: boolean;
};

export function CanvasImageSettingsPopover({
    config,
    onConfigChange,
    onOpenChange,
    buttonClassName,
    placement = "bottomLeft",
}: CanvasImageSettingsPopoverProps) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [open, setOpen] = useState(false);
    const isAdmin = useUserStore((state) => isAdminUser(state.user));
    const customSpec = findCustomImageModelSpec(config.channels, config.model);
    const maxCount = specImageMaxCountForRole(customSpec, isAdmin, IMAGE_MAX_COUNT);
    const count = Math.max(1, Math.min(maxCount, Math.floor(Math.abs(Number(config.count)) || 1)));
    const activeSize = customSpec ? specImageSizeFor(config.size || "auto", customSpec) : config.size || "auto";
    const summaryParts: string[] = [];
    if (!customSpec || customSpec.qualities?.length) {
        const quality = customSpec ? specImageQualityFor(config.quality, customSpec) || "auto" : config.quality || "auto";
        summaryParts.push(imageQualityLabel(quality));
    }
    if (customSpec?.resolutions?.length) {
        const res = effectiveImageResolution(config, config.model);
        if (res && res !== "auto") summaryParts.push(formatImageResolutionLabel(res));
    }
    summaryParts.push(imageSizeLabel(activeSize));
    if (maxCount > 1) summaryParts.push(t("canvas.controls.images", { count }));
    const summaryText = summaryParts.join(" · ");

    const side = placement.startsWith("top") ? "top" : "bottom";
    const align = placement.endsWith("Right") ? "end" : placement === "top" || placement === "bottom" ? "center" : "start";

    const handleOpenChange = (nextOpen: boolean) => {
        setOpen(nextOpen);
        onOpenChange?.(nextOpen);
    };

    return (
        <Popover open={open} onOpenChange={handleOpenChange}>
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
                    <span className="truncate">{summaryText}</span>
                </button>
            </PopoverTrigger>
            <PopoverContent
                data-canvas-no-zoom
                side={side}
                align={align}
                sideOffset={6}
                className="canvas-image-settings-popover thin-scrollbar w-[332px] max-w-[calc(100vw-24px)] overflow-y-auto p-3"
                style={{ maxHeight: "min(520px, calc(var(--radix-popover-content-available-height) - 12px))" }}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onWheelCapture={(event) => event.stopPropagation()}
            >
                <ImageSettingsPanel config={config} model={config.model} onConfigChange={onConfigChange} theme={theme} showTitle={false} maxCount={IMAGE_MAX_COUNT} className="space-y-3" />
            </PopoverContent>
        </Popover>
    );
}
