import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { Button, Input, Modal, Slider, Tooltip } from "antd";
import { Brush, Eraser, Redo2, RotateCcw, Square, Undo2, WandSparkles, X, ZoomIn, ZoomOut } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { SettingsOptionTile, SettingsSection } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { canvasThemes } from "@/lib/canvas-theme";
import { readImageMeta } from "@/lib/image-utils";
import { readSmartToolPrefs, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { useImageEditorViewport } from "@/components/canvas/use-image-editor-viewport";
import { ModelPicker } from "@/components/model-picker";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

export type CanvasBoxRegion = { index: number; color: string; x: number; y: number; w: number; h: number };

export type CanvasImageMaskEditPayload = {
    prompt: string;
    maskDataUrl?: string;
    /** paint/erase 走像素级蒙版重绘；box 走框选标注直连改图模型（不绕 Agent）。 */
    editKind?: "mask" | "box";
    annotatedDataUrl?: string;
    boxRegions?: CanvasBoxRegion[];
    /** 用户在弹窗里显式选的模型；未选过为 undefined（沿用节点/全局默认，与改动前一致）。 */
    model?: string;
    /** 输出分辨率档位（auto / 1k / 2k / 4k） */
    resolution?: string;
};

type DrawMode = "paint" | "erase" | "box";
type BoxMark = { id: string; color: string; x: number; y: number; w: number; h: number };
const BOX_COLORS = ["#ef4444", "#f59e0b", "#3b82f6", "#10b981"] as const;
type Point = { x: number; y: number };
type MaskStroke = { mode: DrawMode; size: number; points: Point[] };
type BrushPreview = { x: number; y: number; size: number; adjusting: boolean };

const defaultBrushSize = 100;
const maskFillColor = "rgba(37, 99, 235, .38)";

export function CanvasNodeMaskEditDialog({
    dataUrl,
    open,
    onClose,
    onConfirm,
    config,
    model,
    onModelChange,
    onMissingConfig,
}: {
    dataUrl: string;
    open: boolean;
    onClose: () => void;
    onConfirm: (payload: CanvasImageMaskEditPayload) => void;
    /** 当前生效的画布配置（模型下拉的数据源）；缺省时不渲染模型选择器，行为与改动前一致。 */
    config?: AiConfig;
    /** 弹窗内当前选中的模型（受控）；未选过时由父层传入节点/全局默认值仅作回显。 */
    model?: string;
    /** 用户在下拉里改模型时回调；父层需落 modelExplicit（与节点面板同一语义）。 */
    onModelChange?: (model: string) => void;
    /** 没有任何可用渠道时点下拉的引导（打开配置弹窗）。 */
    onMissingConfig?: () => void;
}) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];
    const maskCanvasRef = useRef<HTMLCanvasElement>(null);
    const previewCanvasRef = useRef<HTMLCanvasElement>(null);
    const drawingRef = useRef<{ active: boolean; stroke: MaskStroke | null }>({ active: false, stroke: null });
    const brushAdjustRef = useRef<{ active: boolean; pointerId: number; startX: number; startSize: number; previewX: number; previewY: number } | null>(null);
    const historyRef = useRef<MaskStroke[]>([]);
    const redoRef = useRef<MaskStroke[]>([]);
    const [image, setImage] = useState<{ width: number; height: number } | null>(null);
    const [prompt, setPrompt] = useState("");
    const [localModel, setLocalModel] = useState("");
    const [resolution, setResolution] = useState<string>("auto");
    const [brushSize, setBrushSize] = useState(defaultBrushSize);
    const [mode, setMode] = useState<DrawMode>("paint");
    const [boxColor, setBoxColor] = useState<string>(BOX_COLORS[0]);
    const [boxes, setBoxes] = useState<BoxMark[]>([]);
    const [draftBox, setDraftBox] = useState<BoxMark | null>(null);
    const [submittingBox, setSubmittingBox] = useState(false);
    const [error, setError] = useState("");
    const [historySize, setHistorySize] = useState(0);
    const [redoSize, setRedoSize] = useState(0);
    const [brushPreview, setBrushPreview] = useState<BrushPreview | null>(null);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);
    const viewport = useImageEditorViewport(image, open);
    // 模型受控优先：父层给了 model+onModelChange 就是受控（写回节点配置），否则本地态仅回显。
    const modelValue = model !== undefined ? model : localModel;
    const setModelValue = (next: string) => {
        if (model === undefined) setLocalModel(next);
        writeSmartToolPrefs("maskEdit", { model: next });
        onModelChange?.(next);
    };
    const handleResolutionChange = (next: string) => {
        setResolution(next);
        writeSmartToolPrefs("maskEdit", { resolution: next });
    };

    useEffect(() => {
        if (!open || !creditsEnabled) return;
        let cancelled = false;
        void fetchPriceRules()
            .then((rules) => {
                if (!cancelled) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [creditsEnabled, open]);

    const effectiveModel = modelValue || config?.imageModel || config?.model || "";
    const activeResolution = config ? effectiveImageResolution(config, effectiveModel, resolution) : (resolution === "8k" ? "4k" : resolution);
    const resolutionItems = getImageModelResolutionOptions(config, effectiveModel);
    const estimatedPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveModel) return null;
        return estimatePoints(priceRules, effectiveModel, activeResolution || "auto");
    }, [creditsEnabled, effectiveModel, priceRules, activeResolution]);
    const creditsInsufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;

    useEffect(() => {
        if (!open) return;
        const prefs = readSmartToolPrefs("maskEdit");
        setPrompt("");
        setResolution(sanitizeResolutionPref(prefs.resolution) || "auto");
        setBrushSize(defaultBrushSize);
        setMode("paint");
        setBoxes([]);
        setDraftBox(null);
        setBoxColor(BOX_COLORS[0]);
        setError("");
        setHistorySize(0);
        setRedoSize(0);
        setBrushPreview(null);
        historyRef.current = [];
        redoRef.current = [];
        brushAdjustRef.current = null;
        drawingRef.current = { active: false, stroke: null };
        void readImageMeta(dataUrl).then(setImage);
    }, [dataUrl, open]);

    useEffect(() => {
        clearCanvas(maskCanvasRef.current);
        clearCanvas(previewCanvasRef.current);
    }, [image]);

    const draw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const point = readCanvasPoint(event.currentTarget, event.clientX, event.clientY);
        const maskCanvas = maskCanvasRef.current;
        const context = maskCanvas?.getContext("2d", { willReadFrequently: true });
        const previewContext = previewCanvasRef.current?.getContext("2d");
        const stroke = drawingRef.current.stroke;
        if (!maskCanvas || !context || !previewContext || !stroke) return;
        configureStrokeContext(context, stroke);
        configurePreviewStrokeContext(previewContext, stroke);
        const last = stroke.points.at(-1);
        drawMaskStroke(context, last || point, point, stroke.size);
        drawMaskStroke(previewContext, last || point, point, stroke.size);
        stroke.points.push(point);
        if (stroke.mode === "paint") {
            setError("");
        }
    };

    const updateBrushPreview = (event: ReactPointerEvent<HTMLCanvasElement>, size = brushSize, adjusting = false) => {
        setBrushPreview({
            x: event.clientX,
            y: event.clientY,
            size,
            adjusting,
        });
    };

    const startDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        if ((event.button === 0 || event.button === 2) && event.altKey) {
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.setPointerCapture(event.pointerId);
            brushAdjustRef.current = {
                active: true,
                pointerId: event.pointerId,
                startX: event.clientX,
                startSize: brushSize,
                previewX: event.clientX,
                previewY: event.clientY,
            };
            updateBrushPreview(event, brushSize, true);
            return;
        }
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        updateBrushPreview(event);
        drawingRef.current = { active: true, stroke: { mode, size: brushSize, points: [] } };
        draw(event);
    };

    const moveDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const brushAdjust = brushAdjustRef.current;
        if (brushAdjust?.active && event.pointerId === brushAdjust.pointerId) {
            event.preventDefault();
            event.stopPropagation();
            const nextSize = clampBrushSize(brushAdjust.startSize + event.clientX - brushAdjust.startX);
            setBrushSize(nextSize);
            setBrushPreview({
                x: brushAdjust.previewX,
                y: brushAdjust.previewY,
                size: nextSize,
                adjusting: true,
            });
            return;
        }
        updateBrushPreview(event);
        if (!drawingRef.current.active) return;
        event.preventDefault();
        draw(event);
    };

    const stopDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const brushAdjust = brushAdjustRef.current;
        if (brushAdjust?.active && event.pointerId === brushAdjust.pointerId) {
            brushAdjustRef.current = null;
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            updateBrushPreview(event, brushSize);
            return;
        }
        const stroke = drawingRef.current.stroke;
        drawingRef.current = { active: false, stroke: null };
        if (stroke?.points.length) {
            historyRef.current.push(stroke);
            setHistorySize(historyRef.current.length);
            redoRef.current = [];
            setRedoSize(0);
        }
    };

    const undoMask = useCallback(() => {
        if (mode === "box") {
            setBoxes((cur) => cur.slice(0, -1));
            setError("");
            return;
        }
        if (drawingRef.current.active || !historyRef.current.length) return;
        const stroke = historyRef.current.pop();
        if (stroke) redoRef.current.push(stroke);
        setHistorySize(historyRef.current.length);
        setRedoSize(redoRef.current.length);
        replayMask(historyRef.current, maskCanvasRef.current, previewCanvasRef.current);
        setError("");
    }, []);

    const redoMask = useCallback(() => {
        if (drawingRef.current.active || !redoRef.current.length) return;
        const stroke = redoRef.current.pop();
        if (stroke) historyRef.current.push(stroke);
        setHistorySize(historyRef.current.length);
        setRedoSize(redoRef.current.length);
        replayMask(historyRef.current, maskCanvasRef.current, previewCanvasRef.current);
        setError("");
    }, []);

    const resetMask = () => {
        historyRef.current = [];
        redoRef.current = [];
        setHistorySize(0);
        setRedoSize(0);
        setBoxes([]);
        setDraftBox(null);
        clearCanvas(maskCanvasRef.current);
        clearCanvas(previewCanvasRef.current);
        setError("");
    };

    useEffect(() => {
        if (!open) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,[contenteditable='true']")) return;
            const key = event.key.toLowerCase();
            const modifier = (event.metaKey || event.ctrlKey) && !event.altKey;
            const isUndo = modifier && !event.shiftKey && key === "z";
            const isRedo = modifier && ((event.shiftKey && key === "z") || (!event.shiftKey && key === "y"));
            if (!isUndo && !isRedo) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            if (isRedo) redoMask();
            else undoMask();
        };
        window.addEventListener("keydown", handleKeyDown, true);
        return () => window.removeEventListener("keydown", handleKeyDown, true);
    }, [open, redoMask, undoMask]);

    const readNormPoint = (el: HTMLElement, clientX: number, clientY: number) => {
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return { x: 0, y: 0 };
        return {
            x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
            y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
        };
    };

    const startBoxDraw = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        const pt = readNormPoint(event.currentTarget, event.clientX, event.clientY);
        setDraftBox({ id: `b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, color: boxColor, x: pt.x, y: pt.y, w: 0, h: 0 });
    };

    const moveBoxDraw = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (!draftBox) return;
        event.preventDefault();
        const pt = readNormPoint(event.currentTarget, event.clientX, event.clientY);
        setDraftBox({ ...draftBox, w: pt.x - draftBox.x, h: pt.y - draftBox.y });
    };

    const stopBoxDraw = () => {
        if (!draftBox) return;
        if (Math.abs(draftBox.w) > 0.02 && Math.abs(draftBox.h) > 0.02) {
            const norm: BoxMark = {
                ...draftBox,
                x: draftBox.w >= 0 ? draftBox.x : draftBox.x + draftBox.w,
                y: draftBox.h >= 0 ? draftBox.y : draftBox.y + draftBox.h,
                w: Math.abs(draftBox.w),
                h: Math.abs(draftBox.h),
            };
            setBoxes((cur) => [...cur, norm]);
            setError("");
        }
        setDraftBox(null);
    };

    const renderAnnotatedImage = async (): Promise<string> => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error("原图加载失败"));
            img.src = dataUrl;
        });
        const W = img.naturalWidth || image?.width || 1024;
        const H = img.naturalHeight || image?.height || 1024;
        const out = document.createElement("canvas");
        out.width = W;
        out.height = H;
        const ctx = out.getContext("2d");
        if (!ctx) throw new Error("无法创建离屏画布");
        ctx.drawImage(img, 0, 0, W, H);
        const lw = Math.max(4, Math.round(Math.min(W, H) * 0.006));
        const badgeSize = Math.max(22, Math.round(Math.min(W, H) * 0.036));
        boxes.forEach((b, idx) => {
            const rx = b.x * W;
            const ry = b.y * H;
            const rw = b.w * W;
            const rh = b.h * H;
            ctx.strokeStyle = b.color;
            ctx.lineWidth = lw;
            ctx.strokeRect(rx, ry, rw, rh);
            ctx.fillStyle = b.color;
            ctx.beginPath();
            ctx.arc(rx + badgeSize * 0.45, Math.max(badgeSize * 0.55, ry), badgeSize * 0.48, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = "#ffffff";
            ctx.font = `700 ${Math.round(badgeSize * 0.54)}px system-ui, sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(String(idx + 1), rx + badgeSize * 0.45, Math.max(badgeSize * 0.55, ry) + 1);
        });
        return out.toDataURL("image/png");
    };

    const submit = async () => {
        const nextPrompt = prompt.trim();
        if (!nextPrompt) return setError(t("canvas.editors.maskPromptRequired"));
        if (mode === "box") {
            if (!boxes.length) return setError("请先在画面上拖出至少 1 个框选区域");
            setSubmittingBox(true);
            try {
                const annotatedDataUrl = await renderAnnotatedImage();
                onConfirm({
                    editKind: "box",
                    prompt: nextPrompt,
                    annotatedDataUrl,
                    boxRegions: boxes.map((b, i) => ({
                        index: i + 1,
                        color: b.color,
                        x: Number(b.x.toFixed(2)),
                        y: Number(b.y.toFixed(2)),
                        w: Number(b.w.toFixed(2)),
                        h: Number(b.h.toFixed(2)),
                    })),
                    ...(modelValue ? { model: modelValue } : {}),
                    ...(activeResolution ? { resolution: activeResolution } : {}),
                });
            } catch (err) {
                setError(err instanceof Error ? err.message : "合成标注失败");
            } finally {
                setSubmittingBox(false);
            }
            return;
        }
        const canvas = maskCanvasRef.current;
        if (!canvas) return;
        if (!canvasHasPaint(canvas)) return setError(t("canvas.editors.maskRequired"));
        onConfirm({
            editKind: "mask",
            prompt: nextPrompt,
            maskDataUrl: buildEditMask(canvas),
            ...(modelValue ? { model: modelValue } : {}),
            ...(activeResolution ? { resolution: activeResolution } : {}),
        });
    };

    const brushPresets = [
        { size: 36, dot: 8 },
        { size: 96, dot: 13 },
        { size: 150, dot: 18 },
    ] as const;

    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";

    return (
        <Modal
            title={null}
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={880}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{
                container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                body: { padding: "16px 18px" },
            }}
        >
            <div className="flex flex-col gap-3.5" data-canvas-no-zoom>
                {/* 头部（严格对齐全站 7 工具规范） */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span
                            className="flex size-7 items-center justify-center rounded-lg"
                            style={{ background: subtleBtnBg, color: theme.node.text }}
                        >
                            <Brush className="size-4" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: theme.node.text }}>
                            {t("canvas.imageTools.maskTitle")}
                        </span>
                    </div>
                    <div className="flex items-center gap-1">
                        <Tooltip title={t("canvas.editors.reset")}>
                            <button
                                type="button"
                                onClick={resetMask}
                                aria-label={t("canvas.editors.reset")}
                                className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                                style={{ color: theme.node.muted }}
                            >
                                <RotateCcw className="size-3.5" />
                            </button>
                        </Tooltip>
                        <button
                            type="button"
                            onClick={onClose}
                            aria-label={t("canvas.editors.cancel")}
                            className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                            style={{ color: theme.node.muted }}
                        >
                            <X className="size-4" />
                        </button>
                    </div>
                </div>

                {/* 主体：左涂抹画布（内嵌磨砂悬浮工具条 + 尺寸胶囊）+ 右极简三段控台 */}
                <div className="grid items-stretch gap-4 lg:grid-cols-[minmax(360px,1fr)_320px]">
                    <div
                        className="relative h-[440px] overflow-hidden rounded-[12px]"
                        style={{ background: panelBg, border: `1px solid ${theme.node.stroke}` }}
                    >
                        <div
                            ref={viewport.viewportRef}
                            {...viewport.panHandlers}
                            className={`relative h-full w-full ${viewport.scrollClassName} ${viewport.isPanning ? "cursor-grabbing" : viewport.spacePressed ? "cursor-grab" : ""}`}
                        >
                            <div className="relative" style={viewport.contentStyle}>
                                <div ref={viewport.stageRef} className="absolute isolate overflow-hidden rounded-lg bg-transparent select-none [backface-visibility:hidden] [contain:layout_paint] [transform:translateZ(0)]" style={viewport.stageStyle}>
                                    {image ? (
                                        <>
                                            <canvas ref={maskCanvasRef} width={image.width} height={image.height} className="hidden" />
                                            <div className="absolute left-0 top-0 [backface-visibility:hidden]" style={viewport.mediaStyle}>
                                                <img src={dataUrl} alt="" className="absolute inset-0 block h-full w-full bg-transparent object-contain" draggable={false} />
                                                <canvas
                                                    ref={previewCanvasRef}
                                                    width={image.width}
                                                    height={image.height}
                                                    className={`absolute inset-0 h-full w-full touch-none ${mode === "box" ? "pointer-events-none opacity-35" : "cursor-none"}`}
                                                    onPointerDown={startDraw}
                                                    onPointerMove={moveDraw}
                                                    onPointerUp={stopDraw}
                                                    onPointerCancel={stopDraw}
                                                    onPointerEnter={(event) => {
                                                        if (mode !== "box") updateBrushPreview(event);
                                                    }}
                                                    onPointerLeave={() => {
                                                        if (!drawingRef.current.active && !brushAdjustRef.current?.active) setBrushPreview(null);
                                                    }}
                                                    onContextMenu={(event) => event.preventDefault()}
                                                />
                                                {mode === "box" ? (
                                                    <div
                                                        className="absolute inset-0 cursor-crosshair touch-none"
                                                        onPointerDown={startBoxDraw}
                                                        onPointerMove={moveBoxDraw}
                                                        onPointerUp={stopBoxDraw}
                                                        onPointerCancel={stopBoxDraw}
                                                    />
                                                ) : null}
                                                {(draftBox ? [...boxes, draftBox] : boxes).map((b, idx) => {
                                                    const left = (b.w >= 0 ? b.x : b.x + b.w) * 100;
                                                    const top = (b.h >= 0 ? b.y : b.y + b.h) * 100;
                                                    const isDraft = b.id === draftBox?.id;
                                                    return (
                                                        <div
                                                            key={b.id}
                                                            className="pointer-events-none absolute rounded-sm border-2"
                                                            style={{
                                                                left: `${left}%`,
                                                                top: `${top}%`,
                                                                width: `${Math.abs(b.w) * 100}%`,
                                                                height: `${Math.abs(b.h) * 100}%`,
                                                                borderColor: b.color,
                                                                backgroundColor: `${b.color}18`,
                                                            }}
                                                        >
                                                            {!isDraft ? (
                                                                <span
                                                                    className="absolute -left-2 -top-2 flex size-5 items-center justify-center rounded-full text-[10px] font-bold text-white shadow"
                                                                    style={{ backgroundColor: b.color }}
                                                                >
                                                                    {idx + 1}
                                                                </span>
                                                            ) : null}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </>
                                    ) : null}
                                </div>
                            </div>
                        </div>

                        {/* 左上尺寸微胶囊（避开底部悬浮画笔工具条，让底部工具条拥有整条宽度） */}
                        {image ? (
                            <span
                                className="pointer-events-none absolute left-3 top-3 z-10 rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums"
                                style={{
                                    backgroundColor: "rgba(18,18,20,0.72)",
                                    border: "1px solid rgba(255,255,255,0.12)",
                                    backdropFilter: "blur(8px)",
                                    color: "#f5f5f5",
                                }}
                            >
                                {image.width}×{image.height}
                            </span>
                        ) : null}

                        {/* 舞台内底部居中磨砂悬浮画笔工具条（画笔/擦除走 SlidingTabs 平滑滑块，强制单行不折行） */}
                        <div
                            className="absolute bottom-3 left-1/2 z-10 flex w-max -translate-x-1/2 flex-nowrap items-center gap-1 whitespace-nowrap rounded-[10px] px-1.5 py-1"
                            style={{
                                backgroundColor: "rgba(18,18,20,0.82)",
                                border: "1px solid rgba(255,255,255,0.14)",
                                backdropFilter: "blur(10px)",
                                color: "#f5f5f5",
                            }}
                        >
                            <SlidingTabs
                                size="sm"
                                tone="dark"
                                value={mode}
                                onChange={(next) => {
                                    setMode(next as DrawMode);
                                    if (next === "box") setBrushPreview(null);
                                    setError("");
                                }}
                                items={[
                                    { key: "paint", label: t("canvas.editors.brush"), icon: <Brush className="size-3.5 shrink-0" /> },
                                    { key: "erase", label: t("canvas.editors.erase"), icon: <Eraser className="size-3.5 shrink-0" /> },
                                    { key: "box", label: "框选", icon: <Square className="size-3.5 shrink-0" /> },
                                ]}
                            />

                            <span className="mx-0.5 h-3.5 w-px bg-white/15" />

                            <Tooltip title={t("canvas.editors.undoMaskTitle")}>
                                <button
                                    type="button"
                                    disabled={mode === "box" ? !boxes.length : !historySize}
                                    onClick={undoMask}
                                    aria-label={t("canvas.editors.undoMask")}
                                    className="flex size-7 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                                    style={{ color: "#f5f5f5" }}
                                >
                                    <Undo2 className="size-3.5" />
                                </button>
                            </Tooltip>
                            <Tooltip title={t("canvas.editors.redoMaskTitle")}>
                                <button
                                    type="button"
                                    disabled={!redoSize}
                                    onClick={redoMask}
                                    aria-label={t("canvas.editors.redoMask")}
                                    className="flex size-7 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                                    style={{ color: "#f5f5f5" }}
                                >
                                    <Redo2 className="size-3.5" />
                                </button>
                            </Tooltip>

                            <span className="mx-0.5 h-3.5 w-px bg-white/15" />

                            <Tooltip title={t("canvas.editors.zoomOut")}>
                                <button
                                    type="button"
                                    disabled={!viewport.canZoomOut}
                                    onClick={viewport.zoomOut}
                                    aria-label={t("canvas.editors.zoomOut")}
                                    className="flex size-7 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                                    style={{ color: "#f5f5f5" }}
                                >
                                    <ZoomOut className="size-3.5" />
                                </button>
                            </Tooltip>
                            <button
                                type="button"
                                onClick={viewport.resetZoom}
                                className="min-w-10 cursor-pointer text-center text-[11px] font-medium tabular-nums text-white/85"
                            >
                                {Math.round(viewport.zoom * 100)}%
                            </button>
                            <Tooltip title={t("canvas.editors.zoomIn")}>
                                <button
                                    type="button"
                                    disabled={!viewport.canZoomIn}
                                    onClick={viewport.zoomIn}
                                    aria-label={t("canvas.editors.zoomIn")}
                                    className="flex size-7 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                                    style={{ color: "#f5f5f5" }}
                                >
                                    <ZoomIn className="size-3.5" />
                                </button>
                            </Tooltip>
                        </div>
                    </div>

                    {brushPreview && mode !== "box"
                        ? createPortal(
                              <div
                                  className={`pointer-events-none fixed z-[1100] rounded-full border-2 ${brushPreview.adjusting ? "border-[#fbbf24] bg-black/10" : "border-white/90 bg-black/5"} shadow-[0_0_0_1px_rgba(0,0,0,.8)]`}
                                  style={{ left: brushPreview.x, top: brushPreview.y, width: Math.max(4, brushPreview.size * viewport.imageScale), aspectRatio: 1, transform: "translate(-50%, -50%)" }}
                              >
                                  {brushPreview.adjusting ? <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded bg-black/75 px-1.5 py-0.5 text-xs font-semibold text-white">{brushSize}px</span> : null}
                              </div>,
                              document.body,
                          )
                        : null}

                    {/* 右侧：可视化笔刷尺寸 + 修改要求 + 模型（简洁饱满无空洞） */}
                    <div className="flex h-[440px] flex-col justify-between gap-3">
                        <div className="flex min-h-0 flex-1 flex-col gap-3">
                            {/* 1. 涂抹：画笔尺寸 / 框选：编号与颜色 */}
                            {mode === "box" ? (
                                <div className="flex flex-col gap-2 rounded-[12px] p-3" style={{ background: panelBg }}>
                                    <div className="flex items-center justify-between">
                                        <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                            框选标记（{boxes.length}）
                                        </span>
                                        <div className="flex items-center gap-1.5">
                                            {BOX_COLORS.map((hex) => (
                                                <button
                                                    key={hex}
                                                    type="button"
                                                    onClick={() => setBoxColor(hex)}
                                                    className="size-4 cursor-pointer rounded-full border-2 transition"
                                                    style={{
                                                        backgroundColor: hex,
                                                        borderColor: boxColor === hex ? theme.node.text : "transparent",
                                                        transform: boxColor === hex ? "scale(1.12)" : undefined,
                                                    }}
                                                />
                                            ))}
                                        </div>
                                    </div>
                                    {boxes.length ? (
                                        <div className="flex flex-wrap gap-1.5">
                                            {boxes.map((b, idx) => (
                                                <span
                                                    key={b.id}
                                                    className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]"
                                                    style={{ borderColor: b.color, color: theme.node.text }}
                                                >
                                                    <span className="size-2 rounded-full" style={{ backgroundColor: b.color }} />
                                                    #{idx + 1}
                                                    <button
                                                        type="button"
                                                        className="ml-0.5 cursor-pointer opacity-60 hover:opacity-100"
                                                        onClick={() => setBoxes((cur) => cur.filter((item) => item.id !== b.id))}
                                                    >
                                                        ×
                                                    </button>
                                                </span>
                                            ))}
                                        </div>
                                    ) : (
                                        <div className="text-[11px]" style={{ color: theme.node.muted }}>
                                            在左侧画面拖动框出要改的区域
                                        </div>
                                    )}
                                </div>
                            ) : (
                                <div className="flex flex-col gap-2 rounded-[12px] p-3" style={{ background: panelBg }}>
                                    <div className="flex items-center justify-between">
                                        <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                            {t("canvas.editors.brushSize")}
                                        </span>
                                        <div className="flex items-center gap-1.5">
                                            {brushPresets.map((preset) => {
                                                const active = Math.abs(brushSize - preset.size) <= 18;
                                                return (
                                                    <SettingsOptionTile
                                                        key={preset.size}
                                                        selected={active}
                                                        onClick={() => setBrushSize(preset.size)}
                                                        className="!size-7 !p-0"
                                                    >
                                                        <span
                                                            className="rounded-full"
                                                            style={{
                                                                width: preset.dot,
                                                                height: preset.dot,
                                                                backgroundColor: "currentColor",
                                                            }}
                                                        />
                                                    </SettingsOptionTile>
                                                );
                                            })}
                                            <span className="min-w-10 text-right text-xs font-semibold tabular-nums" style={{ color: theme.node.text }}>
                                                {brushSize}px
                                            </span>
                                        </div>
                                    </div>
                                    <Slider min={8} max={160} step={2} value={brushSize} onChange={setBrushSize} className="!my-0.5" />
                                </div>
                            )}

                            {/* 2. 修改内容 */}
                            <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                                <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                    {t("canvas.editors.editInstructions")}
                                </span>
                                <Input.TextArea
                                    rows={7}
                                    value={prompt}
                                    status={error && !prompt.trim() ? "error" : undefined}
                                    placeholder={t("canvas.editors.maskPlaceholder")}
                                    className="!flex-1"
                                    style={{ resize: "none" }}
                                    onChange={(event) => {
                                        setPrompt(event.target.value);
                                        setError("");
                                    }}
                                />
                                {error ? <div className="text-xs font-medium text-[#ef4444]">{error}</div> : null}
                            </div>
                        </div>

                        {/* 3. 分辨率与模型（与智能分层统一：纯平滑块 + 模型选择） */}
                        <div className="flex flex-col gap-2.5">
                            {resolutionItems && resolutionItems.length > 0 ? (
                                <SettingsSection title={t("canvas.editors.outpaintResolution")}>
                                    <SlidingTabs
                                        size="sm"
                                        fullWidth
                                        value={activeResolution}
                                        onChange={handleResolutionChange}
                                        items={resolutionItems.map((item) => ({ key: item.value, label: item.label }))}
                                    />
                                </SettingsSection>
                            ) : null}
                            {config ? (
                                <SettingsSection title={t("settingsPanels.model.select")}>
                                    <ModelPicker
                                        modelScope="builtin"
                                        config={config}
                                        value={effectiveModel}
                                        onChange={setModelValue}
                                        capability="image"
                                        onMissingConfig={onMissingConfig}
                                        className="min-w-0"
                                        fullWidth
                                    />
                                </SettingsSection>
                            ) : null}
                        </div>
                    </div>
                </div>

                {/* 底栏（严格对齐全站 7 工具规范） */}
                <div className="flex items-center justify-end gap-3 pt-0.5">
                    {estimatedPoints != null ? (
                        <Tooltip
                            placement="top"
                            title={
                                creditsInsufficient
                                    ? `积分不足：本次需 ${estimatedPoints} 积分，可用 ${creditsBalance}`
                                    : estimatedPoints === 0
                                      ? "本次免费"
                                      : `本次预计消耗 ${estimatedPoints} 积分`
                            }
                        >
                            <span
                                className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${
                                    creditsInsufficient ? "text-[#dc2626]" : estimatedPoints === 0 ? "opacity-55" : "opacity-75"
                                }`}
                            >
                                <CreditSymbol className="text-[12px] leading-none" />
                                <span>{estimatedPoints}</span>
                            </span>
                        </Tooltip>
                    ) : null}
                    <Button type="primary" icon={<WandSparkles className="size-4" />} autoInsertSpace={false} loading={submittingBox} disabled={creditsInsufficient} onClick={() => void submit()}>
                        {t("canvas.editors.aiEdit")}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}

function readCanvasPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number) {
    const rect = canvas.getBoundingClientRect();
    return {
        x: ((clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
        y: ((clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
    };
}

function clampBrushSize(value: number) {
    return Math.min(160, Math.max(8, Math.round(value / 2) * 2));
}

function clearCanvas(canvas: HTMLCanvasElement | null) {
    const context = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
}

function drawMaskStroke(context: CanvasRenderingContext2D, from: { x: number; y: number }, to: { x: number; y: number }, size: number) {
    if (from.x === to.x && from.y === to.y) {
        context.beginPath();
        context.arc(to.x, to.y, size / 2, 0, Math.PI * 2);
        context.fill();
        return;
    }
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
}

function configureStrokeContext(context: CanvasRenderingContext2D, stroke: MaskStroke) {
    context.lineCap = "round";
    context.lineJoin = "round";
    context.lineWidth = stroke.size;
    context.globalCompositeOperation = stroke.mode === "paint" ? "source-over" : "destination-out";
    context.strokeStyle = "#000";
    context.fillStyle = "#000";
}

function configurePreviewStrokeContext(context: CanvasRenderingContext2D, stroke: MaskStroke) {
    context.lineCap = "round";
    context.lineJoin = "round";
    context.lineWidth = stroke.size;
    context.globalCompositeOperation = stroke.mode === "paint" ? "source-over" : "destination-out";
    context.strokeStyle = maskFillColor;
    context.fillStyle = maskFillColor;
}

function replayMask(strokes: MaskStroke[], maskCanvas: HTMLCanvasElement | null, previewCanvas: HTMLCanvasElement | null) {
    const context = maskCanvas?.getContext("2d", { willReadFrequently: true });
    const previewContext = previewCanvas?.getContext("2d");
    if (!maskCanvas || !context || !previewCanvas || !previewContext) return;
    context.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
    previewContext.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
    for (const stroke of strokes) {
        configureStrokeContext(context, stroke);
        configurePreviewStrokeContext(previewContext, stroke);
        stroke.points.forEach((point, index) => {
            const previous = stroke.points[index - 1] || point;
            drawMaskStroke(context, previous, point, stroke.size);
            drawMaskStroke(previewContext, previous, point, stroke.size);
        });
    }
}

function canvasHasPaint(canvas: HTMLCanvasElement) {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return false;
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let index = 3; index < data.length; index += 4) {
        if (data[index] > 0) return true;
    }
    return false;
}

function buildEditMask(selectionCanvas: HTMLCanvasElement) {
    const canvas = document.createElement("canvas");
    canvas.width = selectionCanvas.width;
    canvas.height = selectionCanvas.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return selectionCanvas.toDataURL("image/png");
    const selectionContext = selectionCanvas.getContext("2d", { willReadFrequently: true });
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (!selectionContext) return canvas.toDataURL("image/png");
    const selection = selectionContext.getImageData(0, 0, canvas.width, canvas.height);
    const mask = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let index = 3; index < mask.data.length; index += 4) {
        if (selection.data[index] > 0) mask.data[index] = 0;
    }
    context.putImageData(mask, 0, 0);
    return canvas.toDataURL("image/png");
}
