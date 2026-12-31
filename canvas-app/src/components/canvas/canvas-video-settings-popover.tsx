import { useState } from "react";
import { Settings2 } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { VideoSettingsPanel, videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@/components/video-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/use-theme-store";
import type { AiConfig } from "@/stores/use-config-store";

type CanvasVideoSettingsPopoverProps = {
    config: AiConfig;
    onConfigChange: (key: keyof AiConfig, value: string) => void;
    buttonClassName?: string;
    placement?: "topLeft" | "top" | "topRight" | "bottomLeft" | "bottom" | "bottomRight";
};

export function CanvasVideoSettingsPopover({
    config,
    onConfigChange,
    buttonClassName,
    placement = "bottomLeft",
}: CanvasVideoSettingsPopoverProps) {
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
                        {videoResolutionLabel(config.vquality, config.model || config.videoModel)} · {videoSizeLabel(config.size, config.model || config.videoModel)} · {videoSecondsLabel(config.videoSeconds, config.model || config.videoModel)}
                    </span>
                </button>
            </PopoverTrigger>
            <PopoverContent
                data-canvas-no-zoom
                side={side}
                align={align}
                sideOffset={6}
                className="canvas-image-settings-popover thin-scrollbar w-[332px] max-w-[calc(100vw-24px)] overflow-y-auto p-3"
                style={{ maxHeight: "min(560px, calc(var(--radix-popover-content-available-height) - 12px))" }}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onWheelCapture={(event) => event.stopPropagation()}
            >
                <VideoSettingsPanel config={config} onConfigChange={(key, value) => onConfigChange(key, value)} theme={theme} showTitle={false} className="space-y-3" />
            </PopoverContent>
        </Popover>
    );
}
