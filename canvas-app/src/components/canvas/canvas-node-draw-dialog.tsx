import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { App, Button, Dropdown, Modal, Slider, Tooltip } from "antd";
import { ArrowRight, Brush, Check, Circle, Diamond, Eraser, Minus, MousePointer2, Redo2, Square, Star, Trash2, Triangle, Type, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useThemeStore } from "@/stores/use-theme-store";

import { DEFAULT_BRUSH_SIZE, DRAW_COLORS, MAX_BRUSH_SIZE, MIN_BRUSH_SIZE, compositeToBlob, elementBounds, elementColor, hasContent, hitTest, paintElement, recolorElementById, removeElementById, replayCommands, resolveElementById, transformElementBy, type Bounds, type DrawCommand, type DrawElement, type Point, type ShapeKind, type StrokeCommand } from "@/lib/canvas/canvas-draw-elements";

export type CanvasDrawPayload = { blob: Blob };

/** 画板固定 1024²：草图作为后续生成的参考图，方形是通用性最好的比例。 */
const BOARD_SIZE = 1024;

/** 缩放手柄的屏幕尺寸（px）。画到画布上时要除以缩放比，保证手感与画板缩放无关。 */
const HANDLE_SCREEN_SIZE = 9;
const HANDLE_HIT_SCREEN_RADIUS = 12;
/** 元素太小就不给缩放手柄了 —— 拖起来没有意义，还容易误触。 */
const MIN_RESIZE_BOARD_SIZE = 6;
const MIN_SCALE = 0.05;
const MAX_SCALE = 20;

type Tool = "select" | "brush" | "eraser" | "text" | "shape";
type HandleId = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

type DragState =
    | { kind: "shape"; from: Point; to: Point }
    | { kind: "move"; id: string; origin: Point; dx: number; dy: number }
    | { kind: "resize"; id: string; handle: HandleId; origin: Point; anchor: Point; axes: { x: boolean; y: boolean }; sx: number; sy: number };

/**
 * 形状下拉的图标。
 *
 * 顺序就是菜单顺序：先封闭图形（矩形/椭圆/三角/菱形/五角星），再线条类（直线/箭头）。
 * `Record<ShapeKind, ...>` 的强制作用在这里 —— 以后再加形状，漏配图标会直接编译不过。
 */
const shapeIcons: Record<ShapeKind, typeof Square> = { rect: Square, ellipse: Circle, triangle: Triangle, diamond: Diamond, star: Star, line: Minus, arrow: ArrowRight };
const shapeKinds = Object.keys(shapeIcons) as ShapeKind[];

const handleCursors: Record<HandleId, string> = { nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize" };

/** 文字字号跟随粗细滑条，但限制在可读范围内 —— 2px 的笔配 2px 的字没法看。 */
function textFontSize(brushSize: number) {
    return Math.round(Math.min(160, Math.max(18, brushSize * 4)));
}

function handlePoints(bounds: Bounds): { id: HandleId; point: Point }[] {
    const { x, y, width, height } = bounds;
    const cx = x + width / 2;
    const cy = y + height / 2;
    return [
        { id: "nw", point: { x, y } },
        { id: "n", point: { x: cx, y } },
        { id: "ne", point: { x: x + width, y } },
        { id: "e", point: { x: x + width, y: cy } },
        { id: "se", point: { x: x + width, y: y + height } },
        { id: "s", point: { x: cx, y: y + height } },
        { id: "sw", point: { x, y: y + height } },
        { id: "w", point: { x, y: cy } },
    ];
}

/** 每个手柄拖动时保持不动的那个点（对角/对边），以及它在哪几个轴向上缩放。 */
function handleAnchor(bounds: Bounds, id: HandleId): { anchor: Point; axes: { x: boolean; y: boolean } } {
    const { x, y, width, height } = bounds;
    const cx = x + width / 2;
    const cy = y + height / 2;
    if (id === "nw") return { anchor: { x: x + width, y: y + height }, axes: { x: true, y: true } };
    if (id === "n") return { anchor: { x: cx, y: y + height }, axes: { x: false, y: true } };
    if (id === "ne") return { anchor: { x, y: y + height }, axes: { x: true, y: true } };
    if (id === "e") return { anchor: { x, y: cy }, axes: { x: true, y: false } };
    if (id === "se") return { anchor: { x, y }, axes: { x: true, y: true } };
    if (id === "s") return { anchor: { x: cx, y }, axes: { x: false, y: true } };
    if (id === "sw") return { anchor: { x: x + width, y }, axes: { x: true, y: true } };
    return { anchor: { x: x + width, y: cy }, axes: { x: true, y: false } };
}

function clampScale(value: number) {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

export function CanvasNodeDrawDialog({ open, onClose, onConfirm }: { open: boolean; onClose: () => void; onConfirm: (payload: CanvasDrawPayload) => void }) {
    const { t } = useTranslation();
    const { modal } = App.useApp();
    const dark = useThemeStore((state) => state.theme) === "dark";
    const paintRef = useRef<HTMLCanvasElement>(null);
    const overlayRef = useRef<HTMLCanvasElement>(null);
    const textInputRef = useRef<HTMLInputElement>(null);

    const commandsRef = useRef<DrawCommand[]>([]);
    const historyRef = useRef<DrawCommand[][]>([]);
    const redoRef = useRef<DrawCommand[][]>([]);
    /** 正在画的那一笔。不进 state：pointermove 频率下每帧 setState 会拖慢手感。 */
    const strokeRef = useRef<StrokeCommand | null>(null);
    const dragRef = useRef<DragState | null>(null);
    /** 文字框「回车提交」之后紧跟一次 blur，不加这个闩会被提交两次。 */
    const textDoneRef = useRef(false);

    const [tool, setTool] = useState<Tool>("brush");
    const [shapeKind, setShapeKind] = useState<ShapeKind>("rect");
    const [shapeMenuOpen, setShapeMenuOpen] = useState(false);
    const [color, setColor] = useState<string>(DRAW_COLORS[0]);
    const [brushSize, setBrushSize] = useState(DEFAULT_BRUSH_SIZE);
    const [commands, setCommands] = useState<DrawCommand[]>([]);
    const [historySize, setHistorySize] = useState(0);
    const [redoSize, setRedoSize] = useState(0);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    /** 选中框的矩形。拖动/缩放时会被实时更新成预览位置，否则框会留在原地不动。 */
    const [selectionBounds, setSelectionBounds] = useState<Bounds | null>(null);
    /**
     * `selectionBounds` / `displayScale` 的镜像。
     *
     * `stopDraw` 是事件回调，闭包捕获的是**当次渲染**的值；而移动/缩放过程中
     * `selectionBounds` 一直在变，回调里读到的很可能是旧值（甚至 null），
     * 于是松手后补画的选中框位置是错的、或者干脆不画 —— 这就是「手柄有时候会消失」。
     * 用 ref 镜像保证任何时候读到的都是最新值。
     */
    const selectionBoundsRef = useRef<Bounds | null>(null);
    const displayScaleRef = useRef(0);
    const [hoveredHandle, setHoveredHandle] = useState<HandleId | null>(null);
    const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);
    const [brushPreview, setBrushPreview] = useState<{ x: number; y: number } | null>(null);
    const [saving, setSaving] = useState(false);

    // 打开时重置全部状态 —— Modal 用了 destroyOnHidden，但 ref 里的历史不会自己清。
    useEffect(() => {
        if (!open) return;
        commandsRef.current = [];
        historyRef.current = [];
        redoRef.current = [];
        strokeRef.current = null;
        dragRef.current = null;
        textDoneRef.current = false;
        setCommands([]);
        setHistorySize(0);
        setRedoSize(0);
        setTool("brush");
        setShapeKind("rect");
        setShapeMenuOpen(false);
        setColor(DRAW_COLORS[0]);
        setBrushSize(DEFAULT_BRUSH_SIZE);
        setSelectedId(null);
        setSelectionBounds(null);
        setHoveredHandle(null);
        setTextDraft(null);
        setBrushPreview(null);
        setSaving(false);
        replayCommands(paintRef.current, []);
        replayCommands(overlayRef.current, []);
    }, [open]);

    // 画板缩放比：笔刷光标、选中框手柄、文字输入框都要按它换算，否则所见非所得。
    //
    // 这里踩过三个坑，都记下来免得以后改回去：
    // ① `useEffect(..., [open])` 里测 → 测不到。antd Modal 的正文由 CSSMotion 在
    //    `open` 变化**之后的另一次提交**才挂上，effect 那时早已跑完且不会重跑。
    // ② `ResizeObserver` 与 `requestAnimationFrame` 在这个内嵌浏览器里**回调一次都不触发**
    //    （对照实验：对同一元素新挂 observer、元素宽 448px，回调序列为空；rAF 同样不回调）。
    //    依赖回调的测量会永久停在 0 —— 文字框 fontSize 变 0px、笔刷光标整个不显示。
    // ③ ref 回调虽然跑在节点挂载后，但那一刻 Modal 还在入场动画的 `display:none` 阶段，
    //    量到的尺寸是 0。
    //
    // 所以用 `setTimeout` 轮询到量出非零尺寸为止（setTimeout 是本页唯一可靠的定时机制），
    // 再挂 window resize 监听。`probeRef` 指的空 div 与画板同区（都在容器的 `p-4` 之内），
    // 所以**它的高度就是画板边长**，不要再减 padding。
    const [boardWidth, setBoardWidth] = useState(0);
    const probeNodeRef = useRef<HTMLDivElement | null>(null);
    const probeTimerRef = useRef(0);
    const probeRef = useCallback((node: HTMLDivElement | null) => {
        window.clearTimeout(probeTimerRef.current);
        probeNodeRef.current = node;
        if (!node) return;
        let tries = 0;
        const measure = () => {
            const height = node.getBoundingClientRect().height;
            if (height > 0) {
                setBoardWidth(height);
                return;
            }
            if (tries < 60) {
                tries += 1;
                probeTimerRef.current = window.setTimeout(measure, 50);
            }
        };
        measure();
    }, []);
    useEffect(() => {
        const onResize = () => {
            const height = probeNodeRef.current?.getBoundingClientRect().height ?? 0;
            if (height > 0) setBoardWidth(height);
        };
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
    }, []);
    const displayScale = boardWidth > 0 ? boardWidth / BOARD_SIZE : 0;
    displayScaleRef.current = displayScale;
    selectionBoundsRef.current = selectionBounds;
    /** 把屏幕像素换算成画板坐标 —— 手柄、虚线间距都用它，手感才不随画板缩放变化。 */
    const screenToBoard = useCallback((pixels: number) => (displayScale > 0 ? pixels / displayScale : pixels), [displayScale]);

    /**
     * 文字框出现后聚焦。
     *
     * 只调一次 `focus()` 不够稳：提交过一次文字之后，焦点会先落到 body，
     * 而这一次聚焦发生在 pointerdown 的同一帧里，浏览器可能判定它没有用户手势
     * 而不给焦点 —— 表现就是「点了画布，输入框闪一下就没了，打不了字」。
     * 所以最多重试几轮，直到 `document.activeElement` 真的是这个输入框。
     */
    useEffect(() => {
        if (!textDraft) return;
        let tries = 0;
        let timer = 0;
        const focusInput = () => {
            const input = textInputRef.current;
            if (!input) return;
            input.focus();
            if (document.activeElement === input) return;
            if (tries < 10) {
                tries += 1;
                timer = window.setTimeout(focusInput, 30);
            }
        };
        focusInput();
        return () => window.clearTimeout(timer);
    }, [textDraft]);

    /** 应用一步：入历史栈、更新状态、整幅重放。所有绘制提交都走这里。 */
    const apply = useCallback((next: DrawCommand[]) => {
        historyRef.current.push(commandsRef.current);
        redoRef.current = [];
        commandsRef.current = next;
        setCommands(next);
        setHistorySize(historyRef.current.length);
        setRedoSize(0);
        replayCommands(paintRef.current, next);
    }, []);

    const restore = useCallback((next: DrawCommand[]) => {
        commandsRef.current = next;
        setCommands(next);
        setSelectedId(null);
        setSelectionBounds(null);
        setTextDraft(null);
        replayCommands(paintRef.current, next);
        replayCommands(overlayRef.current, []);
    }, []);

    const undo = useCallback(() => {
        if (strokeRef.current || dragRef.current || !historyRef.current.length) return;
        const previous = historyRef.current.pop();
        if (previous === undefined) return;
        redoRef.current.push(commandsRef.current);
        setHistorySize(historyRef.current.length);
        setRedoSize(redoRef.current.length);
        restore(previous);
    }, [restore]);

    const redo = useCallback(() => {
        if (strokeRef.current || dragRef.current || !redoRef.current.length) return;
        const next = redoRef.current.pop();
        if (next === undefined) return;
        historyRef.current.push(commandsRef.current);
        setHistorySize(historyRef.current.length);
        setRedoSize(redoRef.current.length);
        restore(next);
    }, [restore]);

    const clearAll = useCallback(() => {
        if (!commandsRef.current.length) return;
        setSelectedId(null);
        setSelectionBounds(null);
        setTextDraft(null);
        apply([...commandsRef.current, { kind: "clear" }]);
    }, [apply]);

    /** 有内容就先问一句 —— 清空和关闭都是不可逆的，草图又往往是随手画的几笔。 */
    const confirmClear = useCallback(() => {
        if (!hasContent(commandsRef.current)) {
            clearAll();
            return;
        }
        modal.confirm({
            title: t("canvas.draw.clearConfirmTitle"),
            content: t("canvas.draw.clearConfirmBody"),
            okText: t("canvas.draw.clearConfirmOk"),
            okButtonProps: { danger: true },
            cancelText: t("canvas.editors.cancel"),
            centered: true,
            onOk: clearAll,
        });
    }, [clearAll, modal, t]);

    const confirmClose = useCallback(() => {
        if (!hasContent(commandsRef.current)) {
            onClose();
            return;
        }
        modal.confirm({
            title: t("canvas.draw.closeConfirmTitle"),
            content: t("canvas.draw.closeConfirmBody"),
            okText: t("canvas.draw.closeConfirmOk"),
            okButtonProps: { danger: true },
            cancelText: t("canvas.editors.cancel"),
            centered: true,
            onOk: onClose,
        });
    }, [modal, onClose, t]);

    const removeSelected = useCallback(
        (id: string) => {
            apply(removeElementById(commandsRef.current, id));
            setSelectedId(null);
            setSelectionBounds(null);
        },
        [apply],
    );

    // Ctrl/Cmd+Z / Shift+Z / Y。捕获阶段并掐断传播，免得画布级撤销也跟着响应。
    useEffect(() => {
        if (!open) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,[contenteditable='true']")) return;
            const modifier = (event.metaKey || event.ctrlKey) && !event.altKey;
            if (!modifier) return;
            const key = event.key.toLowerCase();
            const isUndo = !event.shiftKey && key === "z";
            const isRedo = (event.shiftKey && key === "z") || (!event.shiftKey && key === "y");
            if (!isUndo && !isRedo) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            if (isRedo) redo();
            else undo();
        };
        window.addEventListener("keydown", handleKeyDown, true);
        return () => window.removeEventListener("keydown", handleKeyDown, true);
    }, [open, redo, undo]);

    // Delete / Backspace 删除选中元素。
    useEffect(() => {
        if (!open || !selectedId) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,[contenteditable='true']")) return;
            if (event.key !== "Delete" && event.key !== "Backspace") return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            removeSelected(selectedId);
        };
        window.addEventListener("keydown", handleKeyDown, true);
        return () => window.removeEventListener("keydown", handleKeyDown, true);
    }, [open, selectedId, removeSelected]);

    /**
     * 把选中框与手柄画到 overlay 层。
     *
     * 画板底色**永远是白的**（它就是交付物），所以选中框用固定的深蓝 + 白色描边，
     * 深浅色主题下都看得清，不需要跟着主题变。
     */
    const drawSelection = useCallback(
        (bounds: Bounds | null, scale: number) => {
            const context = overlayRef.current?.getContext("2d");
            if (!context) return;
            // overlay 每帧都要重画，先清掉上一帧的框与手柄（元素预览由调用方画）。
            context.save();
            if (bounds && scale > 0) {
                const lineWidth = Math.max(1, screenToBoard(1.5));
                const dash = screenToBoard(6);
                context.globalCompositeOperation = "source-over";
                context.setLineDash([dash, dash]);
                context.lineWidth = lineWidth;
                // 先描一圈白，再描蓝：白底上蓝线够醒目，深色笔画上白边能把蓝线托出来。
                context.strokeStyle = "rgba(255,255,255,.9)";
                context.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
                context.strokeStyle = "#2f80ff";
                context.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
                context.setLineDash([]);

                const size = screenToBoard(HANDLE_SCREEN_SIZE);
                const half = size / 2;
                for (const handle of handlePoints(bounds)) {
                    const active = hoveredHandle === handle.id;
                    context.fillStyle = active ? "#2f80ff" : "#ffffff";
                    context.strokeStyle = "#2f80ff";
                    context.lineWidth = Math.max(1, screenToBoard(1.5));
                    context.beginPath();
                    context.rect(handle.point.x - half, handle.point.y - half, size, size);
                    context.fill();
                    context.stroke();
                }
            }
            context.restore();
        },
        [hoveredHandle, screenToBoard],
    );

    // 选中框在 hoveredHandle 变化时也要重画（手柄有高亮态）。
    useEffect(() => {
        if (!open) return;
        const context = overlayRef.current?.getContext("2d");
        if (!context) return;
        // overlay 上还有可能是拖拽中的元素预览，这里只重画框会把它擦掉 ——
        // 拖拽中由 moveDraw 负责整帧重画，这里只在静止时补框。
        if (dragRef.current) return;
        replayCommands(overlayRef.current, []);
        drawSelection(selectionBounds, displayScale);
    }, [drawSelection, displayScale, open, selectionBounds]);

    /** 选中一个元素（或取消选中），同时把选中框算出来。 */
    const selectElement = useCallback((element: DrawElement | null) => {
        setSelectedId(element?.id ?? null);
        setSelectionBounds(element ? elementBounds(element) : null);
    }, []);

    /**
     * 选中元素的当前颜色。
     *
     * 从命令日志里解析（而不是从 `element.color` 直接读），因为换色是一条独立命令 ——
     * 原命令上的 `color` 仍是**当初画它时的颜色**，只有重放后的结果才是当前生效值。
     */
    const selectedColor = selectedId ? elementColor(commands, selectedId) : null;

    /**
     * 点色板。
     *
     * 有选中元素时**改它的颜色**，否则只改「下一笔用什么颜色」——
     * 这样底部色板在两种意图下都说得通，不需要再加一个「应用于选中」的开关。
     */
    const pickColor = useCallback(
        (next: string) => {
            setColor(next);
            if (!selectedId) return;
            const nextCommands = recolorElementById(commandsRef.current, selectedId, next);
            if (nextCommands !== commandsRef.current) apply(nextCommands);
        },
        [apply, selectedId],
    );

    const readPoint = (event: ReactPointerEvent<HTMLCanvasElement>): Point => {
        const rect = event.currentTarget.getBoundingClientRect();
        return {
            x: ((event.clientX - rect.left) / Math.max(1, rect.width)) * BOARD_SIZE,
            y: ((event.clientY - rect.top) / Math.max(1, rect.height)) * BOARD_SIZE,
        };
    };

    /** 点是否落在某个缩放手柄上。手柄优先于元素命中 —— 否则盖在元素上的柄会抓不住。 */
    const hitHandle = (point: Point): HandleId | null => {
        if (!selectionBounds || displayScale <= 0) return null;
        const tooSmall = selectionBounds.width < MIN_RESIZE_BOARD_SIZE || selectionBounds.height < MIN_RESIZE_BOARD_SIZE;
        if (tooSmall) return null;
        const radius = screenToBoard(HANDLE_HIT_SCREEN_RADIUS);
        for (const handle of handlePoints(selectionBounds)) {
            if (Math.hypot(point.x - handle.point.x, point.y - handle.point.y) <= radius) return handle.id;
        }
        return null;
    };

    const startDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        if (event.button !== 0) return;
        const point = readPoint(event);
        setBrushPreview(null);
        event.currentTarget.setPointerCapture(event.pointerId);

        if (tool === "select") {
            const handle = hitHandle(point);
            if (handle && selectionBounds && selectedId) {
                const { anchor, axes } = handleAnchor(selectionBounds, handle);
                dragRef.current = { kind: "resize", id: selectedId, handle, origin: point, anchor, axes, sx: 1, sy: 1 };
                return;
            }
            const hit = hitTest(commandsRef.current, point);
            selectElement(hit);
            if (hit) dragRef.current = { kind: "move", id: hit.id, origin: point, dx: 0, dy: 0 };
            return;
        }
        if (tool === "text") {
            // ⚠️ 必须 preventDefault：`pointerdown` 之后浏览器还会补发兼容的 `mousedown`，
            // 而 mousedown 的**默认行为就是移动焦点** —— 它会从刚挂载的输入框上把焦点抢走，
            // 触发 blur → 空内容直接丢弃 → 输入框消失。这就是「文字工具打不了字」的根因。
            // 掐掉默认行为后兼容鼠标事件不再补发，焦点才留得住。
            event.preventDefault();
            textDoneRef.current = false;
            setTextDraft({ x: point.x, y: point.y, value: "" });
            return;
        }
        if (tool === "shape") {
            dragRef.current = { kind: "shape", from: point, to: point };
            return;
        }
        const stroke: StrokeCommand = {
            kind: "stroke",
            id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            mode: tool === "eraser" ? "erase" : "paint",
            color,
            size: brushSize,
            points: [point],
        };
        strokeRef.current = stroke;
        const context = paintRef.current?.getContext("2d");
        if (context) paintElement(context, stroke);
    };

    const moveDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const point = readPoint(event);
        const stroke = strokeRef.current;
        if (stroke) {
            const previous = stroke.points[stroke.points.length - 1];
            stroke.points.push(point);
            const context = paintRef.current?.getContext("2d");
            // 增量画：只补这一段，不整幅重放 —— 每次 pointermove 都重放会明显掉帧。
            if (context) paintElement(context, { ...stroke, points: [previous, point] });
            return;
        }

        const drag = dragRef.current;
        if (!drag) {
            if (tool === "select") setHoveredHandle(hitHandle(point));
            return;
        }
        if (drag.kind === "shape") {
            drag.to = point;
            replayCommands(overlayRef.current, []);
            const context = overlayRef.current?.getContext("2d");
            if (context) paintElement(context, { kind: "shape", id: "preview", shape: shapeKind, from: drag.from, to: point, color, size: brushSize });
            return;
        }

        // 拖动 / 缩放：被操作的那条从底图里摘掉，再由 overlay 画到变换后的位置，
        // 否则画布上会同时出现新旧两份。
        const element = resolveElementById(commandsRef.current, drag.id);
        if (!element) return;
        let transform;
        if (drag.kind === "move") {
            drag.dx = point.x - drag.origin.x;
            drag.dy = point.y - drag.origin.y;
            transform = { sx: 1, sy: 1, tx: drag.dx, ty: drag.dy };
        } else {
            // 缩放倍数 = 当前指针到不动点的距离 / 按下时到不动点的距离。
            const originX = drag.origin.x - drag.anchor.x;
            const originY = drag.origin.y - drag.anchor.y;
            drag.sx = drag.axes.x && Math.abs(originX) > 1 ? clampScale((point.x - drag.anchor.x) / originX) : 1;
            drag.sy = drag.axes.y && Math.abs(originY) > 1 ? clampScale((point.y - drag.anchor.y) / originY) : 1;
            transform = { sx: drag.sx, sy: drag.sy, tx: drag.anchor.x * (1 - drag.sx), ty: drag.anchor.y * (1 - drag.sy) };
        }
        const preview = transformElementBy(element, transform);
        replayCommands(paintRef.current, commandsRef.current, { skipElementId: drag.id });
        replayCommands(overlayRef.current, []);
        const context = overlayRef.current?.getContext("2d");
        if (context) paintElement(context, preview);
        const nextBounds = elementBounds(preview);
        setSelectionBounds(nextBounds);
        // 拖动过程中也要把框画上：只画元素预览的话，手柄会在按下的一瞬间消失，
        // 拖到一半就看不到自己正在拖什么了 —— 这就是「手柄有时候会消失」。
        drawSelection(nextBounds, displayScale);
    };

    const stopDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        const stroke = strokeRef.current;
        if (stroke) {
            strokeRef.current = null;
            // 单点也要留下痕迹（画成圆点），否则「点一下」什么都看不到。
            apply([...commandsRef.current, stroke]);
            return;
        }
        const drag = dragRef.current;
        dragRef.current = null;
        if (!drag) return;
        // 收尾统一走这里：清掉 overlay 上的临时预览，再把选中框补回来。
        const settle = () => {
            replayCommands(overlayRef.current, []);
            drawSelection(selectionBoundsRef.current, displayScaleRef.current);
        };
        if (drag.kind === "shape") {
            if (Math.hypot(drag.to.x - drag.from.x, drag.to.y - drag.from.y) < 2) {
                settle();
                return;
            }
            apply([...commandsRef.current, { kind: "shape", id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, shape: shapeKind, from: drag.from, to: drag.to, color, size: brushSize }]);
            settle();
            return;
        }
        if (drag.kind === "move") {
            if (drag.dx || drag.dy) {
                apply([...commandsRef.current, { kind: "move", id: drag.id, dx: drag.dx, dy: drag.dy }]);
            } else {
                replayCommands(paintRef.current, commandsRef.current);
            }
            settle();
            return;
        }
        if (drag.sx !== 1 || drag.sy !== 1) {
            apply([...commandsRef.current, { kind: "resize", id: drag.id, anchor: drag.anchor, sx: drag.sx, sy: drag.sy }]);
        } else {
            replayCommands(paintRef.current, commandsRef.current);
        }
        settle();
    };

    const submitText = () => {
        if (textDoneRef.current) return;
        textDoneRef.current = true;
        const draft = textDraft;
        setTextDraft(null);
        if (!draft?.value.trim()) return;
        apply([...commandsRef.current, { kind: "text", id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, x: draft.x, y: draft.y, text: draft.value.trim(), color, size: textFontSize(brushSize) }]);
    };

    const submit = async () => {
        if (!hasContent(commandsRef.current)) return;
        setSaving(true);
        try {
            onConfirm({ blob: await compositeToBlob(paintRef.current, BOARD_SIZE) });
        } finally {
            setSaving(false);
        }
    };

    const selectTool = (next: Tool) => {
        setTool(next);
        // 切走选择工具就把选中框收起来，免得留在画板上像个没用的装饰。
        if (next !== "select") selectElement(null);
    };

    const shapeMenuItems = useMemo(
        () =>
            shapeKinds.map((kind) => {
                const Icon = shapeIcons[kind];
                return { key: kind, label: t(`canvas.draw.shape.${kind}`), icon: <Icon className="size-4" /> };
            }),
        [t],
    );

    const toolButtons: { id: Tool; icon: typeof Brush; label: string }[] = [
        { id: "select", icon: MousePointer2, label: t("canvas.draw.toolSelect") },
        { id: "brush", icon: Brush, label: t("canvas.draw.toolBrush") },
        { id: "text", icon: Type, label: t("canvas.draw.toolText") },
        { id: "eraser", icon: Eraser, label: t("canvas.draw.toolEraser") },
    ];

    const ActiveShapeIcon = shapeIcons[shapeKind];
    /**
     * 画板上的鼠标指针。
     *
     * 只有画笔/橡皮会把指针设成 `none` —— 它们有自绘的圆形笔刷光标顶着，
     * 所以看得见位置。**形状工具原本也被归进 `none`，但它没有替代光标**，
     * 于是选了形状之后画布上完全看不到鼠标在哪（用户报的正是这个）。
     * 形状给 `crosshair`：既看得出落点，又和「拖拽出一个形状」的语义相符。
     */
    const canvasCursor = tool === "select" ? (hoveredHandle ? handleCursors[hoveredHandle] : "default") : tool === "text" ? "text" : tool === "shape" ? "crosshair" : "none";
    const showBrushCursor = (tool === "brush" || tool === "eraser") && displayScale > 0;

    /**
     * 工具按钮的样式。
     *
     * ⚠️ **颜色必须走内联样式，不能用 `dark:text-*` 类名**（2026-09-19 实测）：
     * 激活态同时挂 `text-white` 与 `dark:text-neutral-900` 时，深色下前者仍然赢
     * （`getComputedStyle` 读到的是白色），于是深色主题里出现**近白底 + 白图标**，
     * 选中态整个看不见。`dark:bg-*` 那半边是正常的，只有 color 这半边会被吃掉。
     * 与其继续跟层叠顺序较劲，不如直接按主题给值 —— 确定、可测。
     *
     * 画板底色永远是白的，所以这里的配色只服务于弹窗自身的深浅色。
     */
    const toolButtonStyle = (active: boolean): CSSProperties => ({
        background: active ? (dark ? "#fafafa" : "#171717") : "transparent",
        color: active ? (dark ? "#171717" : "#ffffff") : dark ? "rgba(255,255,255,.85)" : "#404040",
    });
    const toolButtonClass = "grid size-9 place-items-center rounded-lg transition hover:bg-black/6 disabled:cursor-not-allowed disabled:opacity-30 dark:hover:bg-white/10";

    return (
        <Modal title={null} open={open} onCancel={confirmClose} footer={null} width={1200} centered destroyOnHidden transitionName="" maskTransitionName="" styles={{ body: { padding: 0 }, wrapper: { padding: 0 } }}>
            <div className="flex h-[85vh] flex-col" data-canvas-no-zoom>
                {/* 关闭用 antd Modal 右上角自带的 X（`onCancel` 已接到二次确认），左侧不再有 X。 */}
                <header className="flex items-center justify-center border-b border-black/8 px-14 py-2.5 dark:border-white/10">
                    <div className="flex items-center gap-1 rounded-xl border border-black/8 px-1.5 py-1 dark:border-white/10">
                        {toolButtons.map((item) => {
                            const Icon = item.icon;
                            return (
                                <Tooltip key={item.id} title={item.label}>
                                    <button type="button" aria-label={item.label} className={toolButtonClass} style={toolButtonStyle(tool === item.id)} onClick={() => selectTool(item.id)}>
                                        <Icon className="size-4.5" />
                                    </button>
                                </Tooltip>
                            );
                        })}

                        {/* 形状：点开下拉选具体形状，选中即切到形状工具。
                            按钮本身就是图标，**不加下拉角标** —— 图标是「当前选中的形状」，
                            再叠一个箭头会挤在一起（用户明确要求去掉）。 */}
                        <Dropdown menu={{ items: shapeMenuItems, selectable: true, selectedKeys: [shapeKind], onClick: ({ key }) => { setShapeKind(key as ShapeKind); selectTool("shape"); setShapeMenuOpen(false); } }} open={shapeMenuOpen} onOpenChange={setShapeMenuOpen} trigger={["click"]} placement="bottom">
                            <button type="button" aria-label={t("canvas.draw.toolShape")} aria-expanded={shapeMenuOpen} className={toolButtonClass} style={toolButtonStyle(tool === "shape")}>
                                <ActiveShapeIcon className="size-4.5" />
                            </button>
                        </Dropdown>

                        <Divider />

                        <Tooltip title={t("canvas.draw.clear")}>
                            <button type="button" aria-label={t("canvas.draw.clear")} disabled={!commands.length} className={toolButtonClass} style={toolButtonStyle(false)} onClick={confirmClear}>
                                <Trash2 className="size-4.5" />
                            </button>
                        </Tooltip>
                        <Tooltip title={t("canvas.draw.undo")}>
                            <button type="button" aria-label={t("canvas.draw.undo")} disabled={!historySize} className={toolButtonClass} style={toolButtonStyle(false)} onClick={undo}>
                                <Undo2 className="size-4.5" />
                            </button>
                        </Tooltip>
                        <Tooltip title={t("canvas.draw.redo")}>
                            <button type="button" aria-label={t("canvas.draw.redo")} disabled={!redoSize} className={toolButtonClass} style={toolButtonStyle(false)} onClick={redo}>
                                <Redo2 className="size-4.5" />
                            </button>
                        </Tooltip>
                    </div>
                </header>

                <main className="flex min-h-0 flex-1">
                    <aside className="flex w-14 flex-col items-center justify-center gap-3">
                        <span className="text-[11px] tabular-nums opacity-45">{brushSize}</span>
                        <Slider vertical min={MIN_BRUSH_SIZE} max={MAX_BRUSH_SIZE} value={brushSize} onChange={setBrushSize} className="!h-[min(46vh,440px)]" />
                    </aside>

                    <div className="relative grid min-h-0 flex-1 place-items-center p-4">
                        {/* 量「正文可用高度」的空 div：画板宽度 = 正文高度（正方形），
                            缩放比全靠它推出来。它不需要任何回调 —— 布局是同步可读的。 */}
                        <div ref={probeRef} className="pointer-events-none absolute inset-4" aria-hidden />
                        {/* 白底是交付物本身，因此**不随主题变**；只让投影在深色下更重一些。 */}
                        <div className="relative bg-white shadow-[0_2px_20px_rgba(0,0,0,.10)] dark:shadow-[0_4px_28px_rgba(0,0,0,.55)]" style={{ height: "100%", aspectRatio: "1", maxWidth: "100%" }}>
                            <canvas ref={paintRef} width={BOARD_SIZE} height={BOARD_SIZE} className="absolute inset-0 h-full w-full" />
                            <canvas
                                ref={overlayRef}
                                width={BOARD_SIZE}
                                height={BOARD_SIZE}
                                className="absolute inset-0 h-full w-full touch-none"
                                style={{ cursor: canvasCursor }}
                                onPointerDown={startDraw}
                                onPointerMove={(event) => {
                                    if (showBrushCursor) setBrushPreview({ x: event.clientX, y: event.clientY });
                                    moveDraw(event);
                                }}
                                onPointerUp={stopDraw}
                                onPointerCancel={stopDraw}
                                onPointerLeave={() => {
                                    if (!strokeRef.current && !dragRef.current) {
                                        setBrushPreview(null);
                                        setHoveredHandle(null);
                                    }
                                }}
                                onContextMenu={(event) => event.preventDefault()}
                            />
                            {textDraft ? (
                                <input
                                    ref={textInputRef}
                                    value={textDraft.value}
                                    className="absolute min-w-16 border-none bg-transparent p-0 font-semibold outline-none"
                                    style={{
                                        left: `${(textDraft.x / BOARD_SIZE) * 100}%`,
                                        top: `${(textDraft.y / BOARD_SIZE) * 100}%`,
                                        color,
                                        fontSize: textFontSize(brushSize) * displayScale,
                                        lineHeight: 1.25,
                                    }}
                                    placeholder={t("canvas.draw.textPlaceholder")}
                                    onPointerDown={(event) => event.stopPropagation()}
                                    onChange={(event) => setTextDraft((draft) => (draft ? { ...draft, value: event.target.value } : draft))}
                                    onBlur={submitText}
                                    onKeyDown={(event) => {
                                        event.stopPropagation();
                                        if (event.key === "Enter") {
                                            event.preventDefault();
                                            submitText();
                                        }
                                        if (event.key === "Escape") {
                                            event.preventDefault();
                                            textDoneRef.current = true;
                                            setTextDraft(null);
                                        }
                                    }}
                                />
                            ) : null}
                        </div>
                    </div>
                </main>

                <footer className="flex items-center gap-3 border-t border-black/8 px-5 py-3 dark:border-white/10">
                    <div className="mx-auto flex flex-wrap items-center justify-center gap-2">
                        <Tooltip title={t("canvas.draw.customColor")}>
                            <label className="relative grid size-7 cursor-pointer place-items-center rounded-full border border-black/10 dark:border-white/20" style={{ background: "conic-gradient(from 0deg, #ef4444, #f59e0b, #22c55e, #06b6d4, #3b82f6, #a855f7, #ef4444)" }}>
                                <input type="color" value={color} onChange={(event) => pickColor(event.target.value)} className="absolute inset-0 cursor-pointer opacity-0" aria-label={t("canvas.draw.customColor")} />
                                <span className="size-3 rounded-full border-2 border-white" style={{ background: color }} />
                            </label>
                        </Tooltip>
                        {DRAW_COLORS.map((swatch) => {
                            // 选中元素时，环标在**它当前的颜色**上（而不是「下一笔用什么色」），
                            // 否则点一下换色之后环还停在原处，看不出改没改。
                            const active = (selectedColor ?? color).toLowerCase() === swatch;
                            return (
                                <button
                                    key={swatch}
                                    type="button"
                                    aria-label={swatch}
                                    className="size-7 rounded-full transition hover:scale-110"
                                    style={{
                                        background: swatch,
                                        ...(active ? { boxShadow: `0 0 0 2px ${dark ? "#171717" : "#ffffff"}, 0 0 0 4px ${dark ? "#fafafa" : "#171717"}` } : {}),
                                    }}
                                    onClick={() => pickColor(swatch)}
                                />
                            );
                        })}
                    </div>
                    <Button type="primary" shape="circle" size="large" loading={saving} disabled={!hasContent(commands)} icon={<Check className="size-5" />} aria-label={t("canvas.draw.confirm")} onClick={() => void submit()} />
                </footer>
            </div>

            {/* 笔刷光标：画板是等比缩放的，光标直径必须跟着缩放，否则粗细微调时看不出差别。 */}
            {brushPreview && showBrushCursor
                ? createPortal(<div className="pointer-events-none fixed z-[1100] rounded-full border border-white/90 shadow-[0_0_0_1px_rgba(0,0,0,.75)]" style={{ left: brushPreview.x, top: brushPreview.y, width: Math.max(4, brushSize * displayScale), aspectRatio: 1, transform: "translate(-50%, -50%)" }} />, document.body)
                : null}
        </Modal>
    );
}

/** 工具栏里的竖线分隔（参考图的 丨）。用当前文字色做半透明，深浅色主题都自适应。 */
function Divider() {
    return <span className="mx-1 h-5 w-px bg-current opacity-15" aria-hidden />;
}
