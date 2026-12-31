import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";

import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import {
    clampZoom,
    computeWheelZoomTarget,
    stepViewportAnimation,
    type ViewportAnimationTarget,
    type ViewportChannel,
} from "@/lib/canvas/canvas-viewport-engine";
import { CanvasAdaptiveGrid } from "./canvas-lod-layer";
import { useThemeStore } from "@/stores/use-theme-store";
import type { ViewportTransform } from "@/types/canvas";

export type InfiniteCanvasHandle = {
    /** 平滑对数尺度动画到目标视口（聚焦节点 / 重置视图 / 快捷键缩放）。 */
    animateTo: (target: ViewportTransform, damping?: number) => void;
    /** 立即设置视口并取消进行中的缓动动画（滑条拖动 / 小地图拖动 / 外部状态水合）。 */
    setImmediate: (next: ViewportTransform, commitReact?: boolean) => void;
    /** 围绕画布中心或指定屏幕坐标做一步平滑缩放（快捷键 Ctrl+/Ctrl- 等）。 */
    zoomByFactor: (factor: number, screenX?: number, screenY?: number) => void;
    /** 取消进行中的视口动画。 */
    cancelAnimation: () => void;
};

type InfiniteCanvasProps = {
    containerRef: React.RefObject<HTMLDivElement | null>;
    viewport: ViewportTransform;
    viewportChannel: ViewportChannel;
    viewportSize: { width: number; height: number };
    tool: "select" | "pan";
    backgroundMode?: CanvasBackgroundMode;
    /** 每帧实时回调（仅命令式更新 ref/LOD，不触发 React 重渲染）。 */
    onViewportFrame?: (viewport: ViewportTransform, interacting: boolean) => void;
    /** 缩放/平移结束或越过裁剪安全区时提交到 React 状态。 */
    onViewportChange: (viewport: ViewportTransform) => void;
    /** LOD 模式下命中检测回调，用于区分点中节点/连线与点中空白背景。 */
    isLodInteractiveHit?: (clientX: number, clientY: number) => boolean;
    /** LOD 模式下左键点中画布内容时转发给上层处理节点/连线选中与拖拽。 */
    onLodPointerDown?: (event: React.PointerEvent<HTMLDivElement>) => boolean;
    /** LOD 模式下双击画布时转发（例如双击图片节点开大图、双击文本节点聚焦）。 */
    onLodDoubleClick?: (event: React.MouseEvent<HTMLDivElement>) => void;
    /** 放置在背景网格之上、世界 DOM 层之下的 Canvas2D LOD 层。 */
    lodLayer?: React.ReactNode;
    onCanvasMouseDown?: (event: React.PointerEvent<HTMLDivElement>) => void;
    onCanvasDeselect?: () => void;
    onCanvasContextMenu?: (event: React.MouseEvent<HTMLDivElement>) => void;
    onDrop?: (event: React.DragEvent<HTMLDivElement>) => void;
    children: React.ReactNode;
};

export const InfiniteCanvas = forwardRef<InfiniteCanvasHandle, InfiniteCanvasProps>(function InfiniteCanvas(
    {
        containerRef,
        viewport,
        viewportChannel,
        viewportSize,
        tool,
        backgroundMode = "lines",
        onViewportFrame,
        onViewportChange,
        isLodInteractiveHit,
        onLodPointerDown,
        onLodDoubleClick,
        lodLayer,
        onCanvasMouseDown,
        onCanvasDeselect,
        onCanvasContextMenu,
        onDrop,
        children,
    },
    ref,
) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const worldRef = useRef<HTMLDivElement>(null);
    const panState = useRef({
        isPanning: false,
        startX: 0,
        startY: 0,
        initialX: 0,
        initialY: 0,
        hasMoved: false,
        startedOnBackground: false,
    });
    const liveViewportRef = useRef<ViewportTransform>(viewport);
    const animTargetRef = useRef<ViewportAnimationTarget | null>(null);
    const animFrameRef = useRef<number | null>(null);
    const animLastTimeRef = useRef<number>(0);
    const panFrameRef = useRef<number | null>(null);
    const pendingPanViewportRef = useRef<ViewportTransform | null>(null);
    const interactingRef = useRef(false);
    const rectCacheRef = useRef<{ left: number; top: number; at: number } | null>(null);
    const touchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
    const pinchStateRef = useRef<{
        active: boolean;
        initialDist: number;
        initialMidX: number;
        initialMidY: number;
        initialVp: ViewportTransform;
    } | null>(null);

    useEffect(() => {
        rectCacheRef.current = null;
    }, [viewportSize.width, viewportSize.height]);

    const callbacksRef = useRef({
        onViewportFrame,
        onViewportChange,
        onCanvasDeselect,
        viewportSize,
    });
    callbacksRef.current = {
        onViewportFrame,
        onViewportChange,
        onCanvasDeselect,
        viewportSize,
    };

    const [isSpacePressed, setIsSpacePressed] = useState(false);
    const [isControlPressed, setIsControlPressed] = useState(false);
    const [isPanning, setIsPanning] = useState(false);

    const setInteractingAttr = (active: boolean) => {
        if (interactingRef.current === active) return;
        interactingRef.current = active;
        const container = containerRef.current;
        if (!container) return;
        if (active) container.setAttribute("data-canvas-interacting", "true");
        else container.removeAttribute("data-canvas-interacting");
    };

    const applyTransformToDom = (next: ViewportTransform, interacting: boolean) => {
        liveViewportRef.current = next;
        const worldEl = worldRef.current;
        if (worldEl) {
            worldEl.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.k})`;
        }
        setInteractingAttr(interacting);
        callbacksRef.current.onViewportFrame?.(next, interacting);
        viewportChannel.emit(next, interacting);
    };

    const stopAnimationLoop = () => {
        if (animFrameRef.current !== null) {
            cancelAnimationFrame(animFrameRef.current);
            animFrameRef.current = null;
        }
        animTargetRef.current = null;
        animLastTimeRef.current = 0;
    };

    const startAnimationLoop = () => {
        if (animFrameRef.current !== null) return;
        animLastTimeRef.current = performance.now();

        const tick = (now: number) => {
            animFrameRef.current = null;
            const target = animTargetRef.current;
            if (!target) {
                setInteractingAttr(panState.current.isPanning);
                return;
            }

            const dt = now - (animLastTimeRef.current || now);
            animLastTimeRef.current = now;

            const { viewport: stepped, settled } = stepViewportAnimation(
                liveViewportRef.current,
                target,
                dt,
                callbacksRef.current.viewportSize,
            );

            if (settled) {
                animTargetRef.current = null;
                animLastTimeRef.current = 0;
                applyTransformToDom(stepped, panState.current.isPanning);
                callbacksRef.current.onViewportChange(stepped);
                return;
            }

            applyTransformToDom(stepped, true);
            animFrameRef.current = requestAnimationFrame(tick);
        };

        animFrameRef.current = requestAnimationFrame(tick);
    };

    useImperativeHandle(
        ref,
        () => ({
            animateTo(target: ViewportTransform, damping = 14) {
                if (panFrameRef.current !== null) {
                    cancelAnimationFrame(panFrameRef.current);
                    panFrameRef.current = null;
                    pendingPanViewportRef.current = null;
                }
                animTargetRef.current = {
                    viewport: { x: target.x, y: target.y, k: clampZoom(target.k) },
                    anchor: null,
                    damping,
                };
                startAnimationLoop();
            },
            setImmediate(next: ViewportTransform, commitReact = false) {
                stopAnimationLoop();
                const clamped: ViewportTransform = { x: next.x, y: next.y, k: clampZoom(next.k) };
                applyTransformToDom(clamped, false);
                if (commitReact) callbacksRef.current.onViewportChange(clamped);
            },
            zoomByFactor(factor: number, screenX?: number, screenY?: number) {
                const { width, height } = callbacksRef.current.viewportSize;
                const sx = screenX ?? width * 0.5;
                const sy = screenY ?? height * 0.5;
                const current = liveViewportRef.current;
                const active = animTargetRef.current;
                const baseK = active ? active.viewport.k : current.k;
                const nextK = clampZoom(baseK * factor);
                const worldX = (sx - current.x) / current.k;
                const worldY = (sy - current.y) / current.k;
                animTargetRef.current = {
                    viewport: {
                        x: sx - worldX * nextK,
                        y: sy - worldY * nextK,
                        k: nextK,
                    },
                    anchor: { screenX: sx, screenY: sy, worldX, worldY },
                    damping: 22,
                };
                startAnimationLoop();
            },
            cancelAnimation() {
                stopAnimationLoop();
                setInteractingAttr(panState.current.isPanning);
            },
        }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [viewportChannel],
    );

    // 首次挂载立即将初始视口同步到 DOM transform 与 ViewportChannel，确保网格/LOD/缩放读数首帧一致。
    useEffect(() => {
        applyTransformToDom(liveViewportRef.current, false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // 外部状态同步（打开画布、重置、小地图跳转、Agent 改视口等）：仅在非交互动画期且数值确实变化时对齐 DOM。
    useEffect(() => {
        if (panState.current.isPanning || animTargetRef.current) return;
        const live = liveViewportRef.current;
        if (Math.abs(live.x - viewport.x) < 1e-4 && Math.abs(live.y - viewport.y) < 1e-4 && Math.abs(live.k - viewport.k) < 1e-6) {
            return;
        }
        applyTransformToDom(viewport, false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [viewport.x, viewport.y, viewport.k]);

    useEffect(
        () => () => {
            if (animFrameRef.current !== null) cancelAnimationFrame(animFrameRef.current);
            if (panFrameRef.current !== null) cancelAnimationFrame(panFrameRef.current);
        },
        [],
    );

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Control") setIsControlPressed(true);
            if (event.code !== "Space") return;
            const target = event.target instanceof Element ? event.target : null;
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true']")) return;
            event.preventDefault();
            setIsSpacePressed(true);
        };

        const handleKeyUp = (event: KeyboardEvent) => {
            if (event.code === "Space") {
                const target = event.target instanceof Element ? event.target : null;
                if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true']"))) event.preventDefault();
                setIsSpacePressed(false);
            }
            if (event.key === "Control") setIsControlPressed(false);
        };

        const handleBlur = () => {
            setIsSpacePressed(false);
            setIsControlPressed(false);
            panState.current.isPanning = false;
            setIsPanning(false);
            setInteractingAttr(false);
            document.body.style.cursor = "";
        };

        window.addEventListener("keydown", handleKeyDown);
        window.addEventListener("keyup", handleKeyUp);
        window.addEventListener("blur", handleBlur);
        return () => {
            window.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("keyup", handleKeyUp);
            window.removeEventListener("blur", handleBlur);
        };
    }, []);

    const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-canvas-no-zoom],.ant-modal,.ant-popover,.ant-dropdown,.ant-select-dropdown,.ant-picker-dropdown,.ant-image-preview,.ant-image-preview-mask")) return;

        // 缓存容器偏移（250ms 内高频滚轮/触控板复用），避免 120–240Hz 事件逐次触发 getBoundingClientRect 同步布局。
        const now = performance.now();
        let rect = rectCacheRef.current;
        if (!rect || now - rect.at > 250) {
            const domRect = containerRef.current?.getBoundingClientRect();
            if (!domRect) return;
            rect = { left: domRect.left, top: domRect.top, at: now };
            rectCacheRef.current = rect;
        }

        const mouseX = event.clientX - rect.left;
        const mouseY = event.clientY - rect.top;
        const nextTarget = computeWheelZoomTarget({
            current: liveViewportRef.current,
            activeTarget: animTargetRef.current,
            deltaY: event.deltaY,
            deltaMode: event.deltaMode,
            ctrlKey: event.ctrlKey,
            mouseX,
            mouseY,
        });
        if (!nextTarget) return;

        animTargetRef.current = nextTarget;
        startAnimationLoop();
    };

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-canvas-no-zoom]")) return;
        if (target?.closest("[data-connection-create-menu]")) return;

        // 移动端多指触控：记录触点，达到 2 指立即进入双指捏合缩放/平移模式。
        if (event.pointerType === "touch") {
            touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
            if (touchPointersRef.current.size === 2) {
                const pts = Array.from(touchPointersRef.current.values());
                const rect = containerRef.current?.getBoundingClientRect();
                if (rect) {
                    event.preventDefault();
                    stopAnimationLoop();
                    panState.current.isPanning = false;
                    setIsPanning(false);
                    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                    const midX = (pts[0].x + pts[1].x) * 0.5 - rect.left;
                    const midY = (pts[0].y + pts[1].y) * 0.5 - rect.top;
                    pinchStateRef.current = {
                        active: true,
                        initialDist: Math.max(dist, 12),
                        initialMidX: midX,
                        initialMidY: midY,
                        initialVp: { ...liveViewportRef.current },
                    };
                    setInteractingAttr(true);
                    return;
                }
            }
        }

        const domInteractiveHit = Boolean(target?.closest("[data-node-id],[data-connection-id]"));
        const lodInteractiveHit = !domInteractiveHit && Boolean(isLodInteractiveHit?.(event.clientX, event.clientY));
        const isBackgroundClick = !domInteractiveHit && !lodInteractiveHit;
        const temporaryTool = event.ctrlKey || isSpacePressed;
        const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
        // 触屏单指拖空白默认平移画布（不再误触桌面框选），鼠标行为保持完全不变。
        const shouldPan =
            event.button === 1 ||
            (event.pointerType === "touch" && isBackgroundClick) ||
            (event.button === 0 && activeTool === "pan" && isBackgroundClick);

        if (shouldPan) {
            event.preventDefault();
            stopAnimationLoop();
            const live = liveViewportRef.current;
            event.currentTarget.setPointerCapture(event.pointerId);
            panState.current = {
                isPanning: true,
                startX: event.clientX,
                startY: event.clientY,
                initialX: live.x,
                initialY: live.y,
                hasMoved: false,
                startedOnBackground: isBackgroundClick,
            };
            setIsPanning(true);
            setInteractingAttr(true);
            document.body.style.cursor = "grabbing";
            return;
        }

        // LOD 模式下直接点击节点或连线：由上层接管选中与拖拽，体验与 DOM 模式完全一致。
        if (event.button === 0 && lodInteractiveHit) {
            if (onLodPointerDown?.(event)) return;
        }

        if (event.button === 0 && isBackgroundClick) {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            onCanvasMouseDown?.(event);
        }
    };

    const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-canvas-no-zoom],[data-node-id],[data-connection-id]")) return;
        event.preventDefault();
        onCanvasContextMenu?.(event);
    };

    useEffect(() => {
        const handlePointerMove = (event: PointerEvent) => {
            if (event.pointerType === "touch" && touchPointersRef.current.has(event.pointerId)) {
                touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
                const pinch = pinchStateRef.current;
                if (pinch?.active && touchPointersRef.current.size >= 2) {
                    const pts = Array.from(touchPointersRef.current.values());
                    const rect = containerRef.current?.getBoundingClientRect();
                    if (!rect) return;
                    const dist = Math.max(Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y), 12);
                    const midX = (pts[0].x + pts[1].x) * 0.5 - rect.left;
                    const midY = (pts[0].y + pts[1].y) * 0.5 - rect.top;
                    const scaleRatio = dist / pinch.initialDist;
                    const nextK = clampZoom(pinch.initialVp.k * scaleRatio);
                    const worldMidX = (pinch.initialMidX - pinch.initialVp.x) / pinch.initialVp.k;
                    const worldMidY = (pinch.initialMidY - pinch.initialVp.y) / pinch.initialVp.k;
                    pendingPanViewportRef.current = {
                        x: midX - worldMidX * nextK,
                        y: midY - worldMidY * nextK,
                        k: nextK,
                    };
                    if (panFrameRef.current !== null) return;
                    panFrameRef.current = requestAnimationFrame(() => {
                        panFrameRef.current = null;
                        if (pendingPanViewportRef.current) {
                            applyTransformToDom(pendingPanViewportRef.current, true);
                        }
                    });
                    return;
                }
            }

            if (!panState.current.isPanning) return;

            const dx = event.clientX - panState.current.startX;
            const dy = event.clientY - panState.current.startY;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                panState.current.hasMoved = true;
            }

            pendingPanViewportRef.current = {
                x: panState.current.initialX + dx,
                y: panState.current.initialY + dy,
                k: liveViewportRef.current.k,
            };
            if (panFrameRef.current !== null) return;
            panFrameRef.current = requestAnimationFrame(() => {
                panFrameRef.current = null;
                if (pendingPanViewportRef.current) {
                    applyTransformToDom(pendingPanViewportRef.current, true);
                }
            });
        };

        const handlePointerUp = (event: PointerEvent) => {
            if (event.pointerType === "touch") {
                touchPointersRef.current.delete(event.pointerId);
                if (pinchStateRef.current?.active && touchPointersRef.current.size < 2) {
                    if (panFrameRef.current !== null) {
                        cancelAnimationFrame(panFrameRef.current);
                        panFrameRef.current = null;
                    }
                    const finalVp = pendingPanViewportRef.current || liveViewportRef.current;
                    pendingPanViewportRef.current = null;
                    pinchStateRef.current = null;
                    applyTransformToDom(finalVp, false);
                    callbacksRef.current.onViewportChange(finalVp);
                    return;
                }
            }

            if (!panState.current.isPanning) return;

            if (panFrameRef.current !== null) {
                cancelAnimationFrame(panFrameRef.current);
                panFrameRef.current = null;
            }
            const finalVp = pendingPanViewportRef.current || liveViewportRef.current;
            pendingPanViewportRef.current = null;

            const shouldDeselect = !panState.current.hasMoved && panState.current.startedOnBackground;
            panState.current.isPanning = false;
            setIsPanning(false);
            document.body.style.cursor = "";

            applyTransformToDom(finalVp, false);
            callbacksRef.current.onViewportChange(finalVp);
            if (shouldDeselect) {
                callbacksRef.current.onCanvasDeselect?.();
            }
        };

        window.addEventListener("pointermove", handlePointerMove);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", handlePointerUp);
        return () => {
            window.removeEventListener("pointermove", handlePointerMove);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", handlePointerUp);
            document.body.style.cursor = "";
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        // Prevent canvas scrolling from moving the page while preserving native scrolling inside overlays and dialogs.
        const preventWheelScroll = (event: WheelEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("[data-canvas-no-zoom],.ant-modal,.ant-popover,.ant-dropdown,.ant-select-dropdown,.ant-picker-dropdown,.ant-image-preview,.ant-image-preview-mask")) return;
            event.preventDefault();
        };
        container.addEventListener("wheel", preventWheelScroll, { passive: false });
        return () => container.removeEventListener("wheel", preventWheelScroll);
    }, [containerRef]);

    const temporaryTool = isControlPressed || isSpacePressed;
    const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
    const cursor = isPanning ? "grabbing" : activeTool === "pan" ? "grab" : undefined;

    return (
        <div
            ref={containerRef}
            className="relative h-full w-full select-none overflow-hidden"
            style={{ background: theme.canvas.background, cursor, touchAction: "none" }}
            onPointerDown={handlePointerDown}
            onDoubleClick={(event) => {
                const target = event.target instanceof Element ? event.target : null;
                if (target?.closest("[data-canvas-no-zoom],[data-node-id],[data-connection-id]")) return;
                onLodDoubleClick?.(event);
            }}
            onContextMenu={handleContextMenu}
            onWheel={handleWheel}
            onDragOver={(event) => event.preventDefault()}
            onDrop={onDrop}
        >
            <CanvasAdaptiveGrid channel={viewportChannel} mode={backgroundMode} viewportSize={viewportSize} />
            {lodLayer}
            <div
                ref={worldRef}
                className="absolute left-0 top-0 z-[2] origin-top-left"
                style={{
                    transform: `translate3d(${liveViewportRef.current.x}px, ${liveViewportRef.current.y}px, 0) scale(${liveViewportRef.current.k})`,
                    willChange: "transform",
                }}
            >
                {children}
            </div>
        </div>
    );
});
