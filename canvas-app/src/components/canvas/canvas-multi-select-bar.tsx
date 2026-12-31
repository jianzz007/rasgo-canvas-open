import { Tooltip } from "antd";
import {
    AlignCenterHorizontal,
    AlignCenterVertical,
    AlignEndHorizontal,
    AlignEndVertical,
    AlignHorizontalSpaceAround,
    AlignStartHorizontal,
    AlignStartVertical,
    AlignVerticalSpaceAround,
    Group,
    Waypoints,
} from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import type { CanvasAlignAxis, CanvasDistributeAxis } from "@/lib/canvas/canvas-layout";
import { useCanvasSidePanelStore } from "@/stores/use-canvas-side-panel-store";
import { useThemeStore } from "@/stores/use-theme-store";

export function CanvasMultiSelectBar({
    selectedCount,
    canBatchWire,
    onAlign,
    onDistribute,
    onGroup,
    onBatchWire,
}: {
    selectedCount: number;
    canBatchWire: boolean;
    onAlign: (axis: CanvasAlignAxis) => void;
    onDistribute: (axis: CanvasDistributeAxis) => void;
    onGroup: () => void;
    onBatchWire: () => void;
}) {
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const sidePanelOpen = useCanvasSidePanelStore((state) => state.panelOpen);
    const sidePanelWidth = useCanvasSidePanelStore((state) => state.width);

    if (selectedCount < 2) return null;

    const btnClass =
        "grid size-7 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/10";

    return (
        <div
            data-canvas-no-zoom
            className="canvas-dock-root pointer-events-none absolute bottom-[74px] z-[55] flex justify-center"
            style={{
                ["--dock-left" as string]: `${sidePanelOpen ? sidePanelWidth + 8 : 16}px`,
                left: "var(--dock-left)",
                right: 16,
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div
                className="pointer-events-auto flex h-9 max-w-full items-center gap-0.5 overflow-x-auto rounded-xl border px-1.5 backdrop-blur-xl"
                style={{
                    background: theme.toolbar.panel,
                    borderColor: theme.toolbar.border,
                    color: theme.toolbar.item,
                    boxShadow:
                        colorTheme === "dark"
                            ? "0 10px 28px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.07)"
                            : "0 8px 24px rgba(0,0,0,.10), inset 0 1px 0 rgba(255,255,255,.85)",
                }}
            >
                <span className="px-1.5 text-[11px] font-medium tabular-nums opacity-70">
                    已选 {selectedCount}
                </span>
                <div className="mx-0.5 h-4 w-px" style={{ background: theme.toolbar.border }} />

                <Tooltip title="左对齐">
                    <button type="button" aria-label="左对齐" className={btnClass} onClick={() => onAlign("left")}>
                        <AlignStartVertical className="size-3.5" />
                    </button>
                </Tooltip>
                <Tooltip title="水平居中">
                    <button type="button" aria-label="水平居中" className={btnClass} onClick={() => onAlign("centerX")}>
                        <AlignCenterVertical className="size-3.5" />
                    </button>
                </Tooltip>
                <Tooltip title="右对齐">
                    <button type="button" aria-label="右对齐" className={btnClass} onClick={() => onAlign("right")}>
                        <AlignEndVertical className="size-3.5" />
                    </button>
                </Tooltip>
                <Tooltip title="顶对齐">
                    <button type="button" aria-label="顶对齐" className={btnClass} onClick={() => onAlign("top")}>
                        <AlignStartHorizontal className="size-3.5" />
                    </button>
                </Tooltip>
                <Tooltip title="垂直居中">
                    <button type="button" aria-label="垂直居中" className={btnClass} onClick={() => onAlign("middleY")}>
                        <AlignCenterHorizontal className="size-3.5" />
                    </button>
                </Tooltip>
                <Tooltip title="底对齐">
                    <button type="button" aria-label="底对齐" className={btnClass} onClick={() => onAlign("bottom")}>
                        <AlignEndHorizontal className="size-3.5" />
                    </button>
                </Tooltip>

                {selectedCount >= 3 ? (
                    <>
                        <Tooltip title="水平均分">
                            <button type="button" aria-label="水平均分" className={btnClass} onClick={() => onDistribute("horizontal")}>
                                <AlignHorizontalSpaceAround className="size-3.5" />
                            </button>
                        </Tooltip>
                        <Tooltip title="垂直均分">
                            <button type="button" aria-label="垂直均分" className={btnClass} onClick={() => onDistribute("vertical")}>
                                <AlignVerticalSpaceAround className="size-3.5" />
                            </button>
                        </Tooltip>
                    </>
                ) : null}

                <div className="mx-0.5 h-4 w-px" style={{ background: theme.toolbar.border }} />

                {canBatchWire ? (
                    <Tooltip title="一键聚合连线到新生成节点 (Alt+L)">
                        <button
                            type="button"
                            aria-label="一键聚合连线"
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.toolbar.activeText }}
                            onClick={onBatchWire}
                        >
                            <Waypoints className="size-3.5" />
                            <span>聚合连线</span>
                        </button>
                    </Tooltip>
                ) : null}

                <Tooltip title="编组">
                    <button
                        type="button"
                        aria-label="编组"
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                        onClick={onGroup}
                    >
                        <Group className="size-3.5" />
                        <span>编组</span>
                    </button>
                </Tooltip>
            </div>
        </div>
    );
}
