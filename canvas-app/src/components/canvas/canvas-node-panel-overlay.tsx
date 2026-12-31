import { useLayoutEffect, useRef, type ReactNode } from "react";

import type { ViewportChannel } from "@/lib/canvas/canvas-viewport-engine";
import type { CanvasNodeData, ViewportTransform } from "@/types/canvas";

type ViewportSize = { width: number; height: number };

const TOP_SAFE_INSET = 78;
const BOTTOM_SAFE_INSET = 80;
const SIDE_MARGIN = 12;
const NODE_GAP = 16;
const HOVER_TOOLBAR_CLEARANCE = 60;

type CanvasNodePanelOverlayProps = {
    node: CanvasNodeData | null;
    viewport: ViewportTransform;
    viewportChannel?: ViewportChannel;
    viewportSize: ViewportSize;
    renderPanel: (node: CanvasNodeData) => ReactNode;
};

function computePanelTransform(
    node: CanvasNodeData,
    vp: ViewportTransform,
    viewportSize: ViewportSize,
    panelWidth: number,
    panelHeight: number,
) {
    const vw = viewportSize.width || 0;
    const vh = viewportSize.height || 0;
    const halfW = panelWidth / 2;

    const rawX = vp.x + (node.position.x + node.width / 2) * vp.k;
    const x = vw > panelWidth + SIDE_MARGIN * 2 ? Math.min(vw - SIDE_MARGIN - halfW, Math.max(SIDE_MARGIN + halfW, rawX)) : vw / 2;

    const nodeTop = vp.y + node.position.y * vp.k;
    const nodeBottom = vp.y + (node.position.y + node.height) * vp.k;
    const belowY = nodeBottom + NODE_GAP;

    let y = belowY;
    if (vh > 0) {
        const maxBottomY = vh - BOTTOM_SAFE_INSET - panelHeight;
        const aboveY = nodeTop - HOVER_TOOLBAR_CLEARANCE - panelHeight;
        if (belowY <= maxBottomY) {
            y = Math.max(TOP_SAFE_INSET, belowY);
        } else if (aboveY >= TOP_SAFE_INSET) {
            y = aboveY;
        } else {
            y = Math.max(TOP_SAFE_INSET, Math.min(maxBottomY, belowY));
        }
    }

    return `translate3d(${x}px, ${y}px, 0) translate(-50%, 0)`;
}

/**
 * 节点下方生成/配置面板屏幕空间跟随浮层：
 * 脱离画布世界缩放层，任意缩放比例下都紧跟节点卡片并保持 1:1 清晰尺寸，
 * 靠底时自动上翻或钳制在顶/底栏安全区内。
 */
export function CanvasNodePanelOverlay({
    node,
    viewport,
    viewportChannel,
    viewportSize,
    renderPanel,
}: CanvasNodePanelOverlayProps) {
    const panelRef = useRef<HTMLDivElement>(null);
    const nodeRef = useRef(node);
    nodeRef.current = node;

    const panelWidth = Math.min(600, Math.max(280, (viewportSize.width || 800) - SIDE_MARGIN * 2));
    const widthRef = useRef(panelWidth);
    widthRef.current = panelWidth;
    const sizeRef = useRef(viewportSize);
    sizeRef.current = viewportSize;

    useLayoutEffect(() => {
        if (!viewportChannel || !node) return;
        const syncPos = (vp: ViewportTransform) => {
            const el = panelRef.current;
            const currentNode = nodeRef.current;
            if (!el || !currentNode) return;
            const h = el.offsetHeight || 298;
            el.style.transform = computePanelTransform(currentNode, vp, sizeRef.current, widthRef.current, h);
        };
        syncPos(viewportChannel.get());
        return viewportChannel.subscribe(syncPos);
    }, [viewportChannel, node?.id, node?.position.x, node?.position.y, node?.width, node?.height, panelWidth, viewportSize.width, viewportSize.height]);

    if (!node) return null;

    const liveVp = viewportChannel?.get() ?? viewport;
    const initialTransform = computePanelTransform(node, liveVp, viewportSize, panelWidth, 298);

    return (
        <div
            ref={panelRef}
            data-canvas-no-zoom
            className="absolute left-0 top-0 z-[48]"
            style={{
                width: panelWidth,
                transform: initialTransform,
                willChange: "transform",
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {renderPanel(node)}
        </div>
    );
}
