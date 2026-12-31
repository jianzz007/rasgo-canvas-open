import { useEffect, useLayoutEffect, useRef } from "react";
import { ImageIcon, List, Music2, Settings2, Video, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import type { ViewportChannel } from "@/lib/canvas/canvas-viewport-engine";
import { useThemeStore } from "@/stores/use-theme-store";
import { listNodeDefinitions, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type ConnectionHandle, type Position, type ViewportTransform } from "@/types/canvas";

type ViewportSize = { width: number; height: number };

const MENU_WIDTH = 280;
const MENU_EDGE_MARGIN = 12;

function clampScreenPosition(rawX: number, rawY: number, menuHeight: number, viewportSize?: ViewportSize) {
    const vw = viewportSize?.width || 0;
    const vh = viewportSize?.height || 0;
    const x = vw > MENU_WIDTH + MENU_EDGE_MARGIN * 2 ? Math.min(vw - MENU_WIDTH - MENU_EDGE_MARGIN, Math.max(MENU_EDGE_MARGIN, rawX)) : Math.max(MENU_EDGE_MARGIN, rawX);
    const y = vh > 120 ? Math.min(Math.max(MENU_EDGE_MARGIN, vh - menuHeight - MENU_EDGE_MARGIN), Math.max(MENU_EDGE_MARGIN, rawY)) : Math.max(MENU_EDGE_MARGIN, rawY);
    return { x, y };
}

function useScreenAnchoredMenu(
    ref: React.RefObject<HTMLDivElement | null>,
    worldPosition: Position,
    onClose: () => void,
    viewport?: ViewportTransform,
    viewportChannel?: ViewportChannel,
    viewportSize?: ViewportSize,
) {
    const posRef = useRef(worldPosition);
    posRef.current = worldPosition;
    const sizeRef = useRef(viewportSize);
    sizeRef.current = viewportSize;
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    // 瞬时弹出菜单：打开后若用户开始缩放/平移画布，或按下 Esc，立即关闭（避免追着旧坐标漂浮）。
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onCloseRef.current();
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, []);

    useLayoutEffect(() => {
        const el = ref.current;
        const liveVp = viewportChannel?.get() ?? viewport;
        if (el && liveVp) {
            const rawX = liveVp.x + posRef.current.x * liveVp.k;
            const rawY = liveVp.y + posRef.current.y * liveVp.k;
            const { x, y } = clampScreenPosition(rawX, rawY, el.offsetHeight || 260, sizeRef.current);
            el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        }
        if (!viewportChannel) return;
        const initialVp = viewportChannel.get();
        return viewportChannel.subscribe((vp) => {
            if (
                Math.abs(vp.k - initialVp.k) > 0.002 ||
                Math.abs(vp.x - initialVp.x) > 2 ||
                Math.abs(vp.y - initialVp.y) > 2
            ) {
                onCloseRef.current();
            }
        });
    }, [ref, viewport, viewportChannel, worldPosition.x, worldPosition.y, viewportSize?.width, viewportSize?.height]);

    const liveVp = viewportChannel?.get() ?? viewport;
    if (!liveVp) {
        return { x: worldPosition.x, y: worldPosition.y };
    }
    return clampScreenPosition(liveVp.x + worldPosition.x * liveVp.k, liveVp.y + worldPosition.y * liveVp.k, 280, viewportSize);
}

export type PendingConnectionCreate = {
    connection: ConnectionHandle;
    position: Position;
};

export function ConnectionCreateMenu({
    pending,
    viewport,
    viewportChannel,
    viewportSize,
    onCreate,
    onClose,
}: {
    pending: PendingConnectionCreate;
    viewport?: ViewportTransform;
    viewportChannel?: ViewportChannel;
    viewportSize?: ViewportSize;
    onCreate: (type: CanvasNodeType.Image | CanvasNodeType.Text | CanvasNodeType.Config | CanvasNodeType.Video | CanvasNodeType.Audio) => void;
    onClose: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const menuRef = useRef<HTMLDivElement>(null);
    const initialPos = useScreenAnchoredMenu(menuRef, pending.position, onClose, viewport, viewportChannel, viewportSize);
    return (
        <div
            ref={menuRef}
            className="absolute left-0 top-0 z-[85] w-[280px] rounded-[10px] bg-popover p-2 text-popover-foreground shadow-lg ring-1 ring-foreground/10"
            data-connection-create-menu
            data-canvas-no-zoom
            style={{ transform: `translate3d(${initialPos.x}px, ${initialPos.y}px, 0)`, willChange: "transform" }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-sm font-medium" style={{ color: theme.node.muted }}>
                    {t("canvas.createMenu.fromNode")}
                </span>
                <button type="button" className="grid size-7 place-items-center rounded-lg text-base opacity-55 transition hover:bg-white/10 hover:opacity-100" onClick={onClose} aria-label={t("canvas.createMenu.close")}>
                    ×
                </button>
            </div>
            <div className="grid gap-1">
                <ConnectionCreateOption theme={theme} icon={<List className="size-5" />} title={t("canvas.createMenu.text")} description={t("canvas.createMenu.textDescription")} onClick={() => onCreate(CanvasNodeType.Text)} />
                <ConnectionCreateOption theme={theme} icon={<ImageIcon className="size-5" />} title={t("canvas.createMenu.image")} onClick={() => onCreate(CanvasNodeType.Image)} />
                <ConnectionCreateOption theme={theme} icon={<Video className="size-5" />} title={t("canvas.createMenu.video")} onClick={() => onCreate(CanvasNodeType.Video)} />
                <ConnectionCreateOption theme={theme} icon={<Music2 className="size-5" />} title={t("canvas.createMenu.audio")} onClick={() => onCreate(CanvasNodeType.Audio)} />
                <ConnectionCreateOption theme={theme} icon={<Settings2 className="size-5" />} title={t("canvas.createMenu.config")} description={t("canvas.createMenu.configDescription")} onClick={() => onCreate(CanvasNodeType.Config)} />
            </div>
        </div>
    );
}

export function ConnectionCreateOption({ theme, icon, title, description, onClick }: { theme: (typeof canvasThemes)[keyof typeof canvasThemes]; icon: React.ReactNode; title: string; description?: string; onClick?: () => void }) {
    return (
        <button
            type="button"
            className="flex h-14 w-full cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            style={{ color: theme.node.text }}
            onClick={onClick}
        >
            <span className="grid size-9 shrink-0 place-items-center rounded-[7px]" style={{ background: theme.node.fill, color: theme.node.muted }}>
                {icon}
            </span>
            <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 text-base font-semibold leading-5">{title}</span>
                {description ? (
                    <span className="mt-1 block truncate text-sm" style={{ color: theme.node.muted }}>
                        {description}
                    </span>
                ) : null}
            </span>
        </button>
    );
}

export function NodeCreateMenu({
    position,
    viewport,
    viewportChannel,
    viewportSize,
    onCreate,
    onClose,
}: {
    position: Position;
    viewport?: ViewportTransform;
    viewportChannel?: ViewportChannel;
    viewportSize?: ViewportSize;
    onCreate: (type: string) => void;
    onClose: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    useNodeRegistryVersion();
    const menuRef = useRef<HTMLDivElement>(null);
    const definitions = listNodeDefinitions().filter((def) => def.showInCreateMenu !== false);
    const initialPos = useScreenAnchoredMenu(menuRef, position, onClose, viewport, viewportChannel, viewportSize);
    // Close automatically when clicking outside the menu.
    useEffect(() => {
        const handlePointerDown = (event: PointerEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
        };
        document.addEventListener("pointerdown", handlePointerDown, true);
        return () => document.removeEventListener("pointerdown", handlePointerDown, true);
    }, [onClose]);
    return (
        <div
            ref={menuRef}
            className="thin-scrollbar absolute left-0 top-0 z-[85] max-h-[70vh] w-[280px] overflow-y-auto rounded-[10px] bg-popover p-2 text-popover-foreground shadow-lg ring-1 ring-foreground/10"
            data-canvas-no-zoom
            style={{ transform: `translate3d(${initialPos.x}px, ${initialPos.y}px, 0)`, willChange: "transform" }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-sm font-medium" style={{ color: theme.node.muted }}>
                    {t("canvas.createMenu.select")}
                </span>
                <button type="button" className="grid size-7 place-items-center rounded-lg opacity-55 transition hover:opacity-100" onClick={onClose} aria-label={t("canvas.createMenu.close")}>
                    <X className="size-4" />
                </button>
            </div>
            <div className="grid gap-1">
                {definitions.map((def) => (
                    <ConnectionCreateOption key={def.type} theme={theme} icon={def.icon} title={def.title} description={def.description} onClick={() => onCreate(def.type)} />
                ))}
            </div>
        </div>
    );
}
