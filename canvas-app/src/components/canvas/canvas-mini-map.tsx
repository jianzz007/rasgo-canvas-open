import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { canvasThemes } from "@/lib/canvas-theme";
import type { ViewportChannel } from "@/lib/canvas/canvas-viewport-engine";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType, type CanvasNodeData, type ViewportTransform } from "@/types/canvas";

const MINIMAP_WIDTH = 240;
const MINIMAP_HEIGHT = 160;

/**
 * 节点层用单张 <canvas> 绘制并包 React.memo：平移缩放时只更新视口红框，
 * 不再每帧对上千个节点 <div> 做全量 React reconcile。
 */
const MinimapNodesCanvas = React.memo(function MinimapNodesCanvas({
    nodes,
    worldBounds,
    scale,
    offset,
    isDark,
}: {
    nodes: CanvasNodeData[];
    worldBounds: { x: number; y: number; w: number; h: number };
    scale: number;
    offset: { x: number; y: number };
    isDark: boolean;
}) {
    const canvasRef = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = MINIMAP_WIDTH * dpr;
        canvas.height = MINIMAP_HEIGHT * dpr;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, MINIMAP_WIDTH, MINIMAP_HEIGHT);
        const nodeFill = isDark ? "rgba(245, 245, 245, 0.34)" : "rgba(23, 23, 23, 0.24)";
        const groupStroke = isDark ? "rgba(245, 245, 245, 0.18)" : "rgba(23, 23, 23, 0.16)";
        for (const node of nodes) {
            const x = (node.position.x - worldBounds.x) * scale + offset.x;
            const y = (node.position.y - worldBounds.y) * scale + offset.y;
            const w = Math.max(node.width * scale, 2);
            const h = Math.max(node.height * scale, 2);
            if (node.type === CanvasNodeType.Group) {
                ctx.strokeStyle = groupStroke;
                ctx.lineWidth = 1;
                ctx.strokeRect(x, y, w, h);
            } else {
                ctx.fillStyle = nodeFill;
                ctx.fillRect(x, y, w, h);
            }
        }
    }, [isDark, nodes, offset.x, offset.y, scale, worldBounds.x, worldBounds.y]);

    return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" style={{ width: MINIMAP_WIDTH, height: MINIMAP_HEIGHT }} />;
});

export const Minimap = React.memo(function Minimap({
    nodes,
    viewport,
    viewportChannel,
    viewportSize,
    onViewportChange,
}: {
    nodes: CanvasNodeData[];
    viewport: ViewportTransform;
    viewportChannel?: ViewportChannel;
    viewportSize: { width: number; height: number };
    onViewportChange: (viewport: ViewportTransform) => void;
}) {
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const isDark = colorTheme === "dark";
    const containerRef = useRef<HTMLDivElement>(null);
    const viewportBoxRef = useRef<HTMLDivElement>(null);
    const [isDragging, setIsDragging] = useState(false);
    const width = MINIMAP_WIDTH;
    const height = MINIMAP_HEIGHT;

    const { worldBounds, scale, offset } = useMemo(() => {
        if (!nodes.length) {
            return { worldBounds: { x: -500, y: -500, w: 1000, h: 1000 }, scale: 0.16, offset: { x: 40, y: 0 } };
        }

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;

        nodes.forEach((node) => {
            minX = Math.min(minX, node.position.x);
            minY = Math.min(minY, node.position.y);
            maxX = Math.max(maxX, node.position.x + node.width);
            maxY = Math.max(maxY, node.position.y + node.height);
        });

        minX -= 500;
        minY -= 500;
        maxX += 500;
        maxY += 500;

        const boundsWidth = maxX - minX;
        const boundsHeight = maxY - minY;
        const nextScale = Math.min(width / boundsWidth, height / boundsHeight);
        const mapContentW = boundsWidth * nextScale;
        const mapContentH = boundsHeight * nextScale;

        return {
            worldBounds: { x: minX, y: minY, w: boundsWidth, h: boundsHeight },
            scale: nextScale,
            offset: { x: (width - mapContentW) / 2, y: (height - mapContentH) / 2 },
        };
    }, [nodes]);

    const toMinimap = useCallback(
        (worldX: number, worldY: number) => {
            return {
                x: (worldX - worldBounds.x) * scale + offset.x,
                y: (worldY - worldBounds.y) * scale + offset.y,
            };
        },
        [offset.x, offset.y, scale, worldBounds.x, worldBounds.y],
    );

    const toWorld = useCallback(
        (minimapX: number, minimapY: number) => {
            return {
                x: (minimapX - offset.x) / scale + worldBounds.x,
                y: (minimapY - offset.y) / scale + worldBounds.y,
            };
        },
        [offset.x, offset.y, scale, worldBounds.x, worldBounds.y],
    );

    const viewportRect = useMemo(() => {
        const vp = viewportChannel?.get() ?? viewport;
        const vx = -vp.x / vp.k;
        const vy = -vp.y / vp.k;
        const vw = viewportSize.width / vp.k;
        const vh = viewportSize.height / vp.k;
        const p1 = toMinimap(vx, vy);
        const p2 = toMinimap(vx + vw, vy + vh);

        return {
            x: p1.x,
            y: p1.y,
            w: Math.max(p2.x - p1.x, 4),
            h: Math.max(p2.y - p1.y, 4),
        };
    }, [toMinimap, viewport, viewportChannel, viewportSize.height, viewportSize.width]);

    // 实时订阅 ViewportChannel 直接更新视口框 DOM 样式，缩放平移期间 0 React 重渲染。
    useEffect(() => {
        if (!viewportChannel) return;
        const syncBox = (vp: ViewportTransform) => {
            const box = viewportBoxRef.current;
            if (!box) return;
            const vx = -vp.x / vp.k;
            const vy = -vp.y / vp.k;
            const vw = viewportSize.width / vp.k;
            const vh = viewportSize.height / vp.k;
            const p1 = toMinimap(vx, vy);
            const p2 = toMinimap(vx + vw, vy + vh);
            box.style.transform = `translate3d(${p1.x}px, ${p1.y}px, 0)`;
            box.style.width = `${Math.max(p2.x - p1.x, 4)}px`;
            box.style.height = `${Math.max(p2.y - p1.y, 4)}px`;
        };
        syncBox(viewportChannel.get());
        return viewportChannel.subscribe(syncBox);
    }, [toMinimap, viewportChannel, viewportSize.height, viewportSize.width]);

    const updateViewportFromEvent = (event: React.PointerEvent) => {
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return;

        const liveK = viewportChannel?.get().k ?? viewport.k;
        const world = toWorld(event.clientX - rect.left, event.clientY - rect.top);
        onViewportChange({
            x: viewportSize.width / 2 - world.x * liveK,
            y: viewportSize.height / 2 - world.y * liveK,
            k: liveK,
        });
    };

    return (
        <div className="absolute bottom-[74px] left-5 z-50 hidden overflow-hidden rounded-xl border shadow-2xl backdrop-blur-xl md:block" style={{ width, height, background: theme.toolbar.panel, borderColor: theme.toolbar.border }}>
            <div
                ref={containerRef}
                className="relative h-full w-full cursor-crosshair"
                onPointerDown={(event) => {
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setIsDragging(true);
                    updateViewportFromEvent(event);
                }}
                onPointerMove={(event) => {
                    if (isDragging) updateViewportFromEvent(event);
                }}
                onPointerUp={() => setIsDragging(false)}
                onPointerLeave={() => setIsDragging(false)}
            >
                <MinimapNodesCanvas nodes={nodes} worldBounds={worldBounds} scale={scale} offset={offset} isDark={isDark} />
                <div
                    ref={viewportBoxRef}
                    className="pointer-events-none absolute left-0 top-0 border"
                    style={{
                        transform: `translate3d(${viewportRect.x}px, ${viewportRect.y}px, 0)`,
                        width: viewportRect.w,
                        height: viewportRect.h,
                        borderColor: theme.node.activeStroke,
                        background: `${theme.node.activeStroke}18`,
                    }}
                />
            </div>
        </div>
    );
});
