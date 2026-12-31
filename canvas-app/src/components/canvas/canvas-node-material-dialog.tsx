import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type DragEvent,
    type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { App, Button, Image, Input, Modal, Slider, Tooltip } from "antd";
import {
    Brush,
    ChevronDown,
    Circle,
    Eraser,
    FolderOpen,
    Gem,
    ImagePlus,
    Maximize2,
    Minimize2,
    Redo2,
    RotateCcw,
    SlidersHorizontal,
    Type,
    Undo2,
    Upload,
    WandSparkles,
    X,
    ZoomIn,
    ZoomOut,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import type { MaterialPreviewShape } from "@/components/canvas/stages/material-stage";
import { useImageEditorViewport } from "@/components/canvas/use-image-editor-viewport";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsOptionTile, SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";
import { CreditSymbol } from "@/constant/credits";
import { canvasThemes } from "@/lib/canvas-theme";
import {
    materialCategories,
    materialPresets,
    materialSurfaceEffects,
    type AiMaterialBackground,
    type AiMaterialCategory,
    type AiMaterialDepth,
    type AiMaterialParams,
    type AiMaterialRefMode,
    type AiMaterialScope,
    type MaterialPresetItem,
} from "@/lib/canvas/canvas-image-edit-prompts";
import { readImageMeta } from "@/lib/image-utils";
import { readSmartToolPrefs, resolvePreferredImageModel, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { uploadImage } from "@/services/image-storage";
import { canvasModelsByCapability, effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

const AssetPickerModal = lazy(() =>
    import("@/components/canvas/asset-picker-modal").then((m) => ({ default: m.AssetPickerModal })),
);
const MaterialStage = lazy(() =>
    import("@/components/canvas/stages/material-stage").then((m) => ({ default: m.MaterialStage })),
);

export type MaterialReferenceImage = {
    url: string;
    storageKey?: string;
    name?: string;
    mimeType?: string;
};

export type CanvasImageMaterialParams = AiMaterialParams & {
    /** 涂抹局部换材质时导出的蒙版 PNG dataUrl（透明处为编辑区域，白色处锁死） */
    maskDataUrl?: string;
    /** 额外参考图（照图换材质 或 贴合海报光影） */
    referenceImage?: MaterialReferenceImage;
    /** 弹窗内显式选择的生图模型 */
    model?: string;
    /** 输出分辨率档位（auto / 1k / 2k / 4k / 8k） */
    resolution?: string;
};

type SourcePanelTab = "library" | "reference";
type DrawMode = "paint" | "erase";
type Point = { x: number; y: number };
type MaskStroke = { mode: DrawMode; size: number; points: Point[] };
type BrushPreview = { x: number; y: number; size: number; adjusting: boolean };

const DEFAULT_BRUSH_SIZE = 96;
const MASK_FILL_COLOR = "rgba(37, 99, 235, .38)";

const STAGE_CHECKER_DARK: CSSProperties = {
    backgroundColor: "#121216",
    backgroundImage:
        "linear-gradient(45deg, #1a1a20 25%, transparent 25%), linear-gradient(-45deg, #1a1a20 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1a1a20 75%), linear-gradient(-45deg, transparent 75%, #1a1a20 75%)",
    backgroundSize: "16px 16px",
    backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
};

const STAGE_CHECKER_LIGHT: CSSProperties = {
    backgroundColor: "#f0f1f4",
    backgroundImage:
        "linear-gradient(45deg, #e3e5ea 25%, transparent 25%), linear-gradient(-45deg, #e3e5ea 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e3e5ea 75%), linear-gradient(-45deg, transparent 75%, #e3e5ea 75%)",
    backgroundSize: "16px 16px",
    backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
};

const MATERIAL_TINT_SWATCHES = [
    "#f5f5f5",
    "#f3cf7a",
    "#e89584",
    "#dc2626",
    "#38bdf8",
    "#8b5cf6",
    "#10b981",
] as const;

const VALID_DEPTHS = new Set<AiMaterialDepth>(["flat", "emboss", "extrude", "inflate"]);
const VALID_BACKGROUNDS = new Set<AiMaterialBackground>(["transparent", "keep", "studioDark", "studioLight"]);

/**
 * 易用高定制版「材质替换」弹窗：
 * - 小白 3 步直出：选材质（或传参考图） → 选立体感 → 选背景 → 开始生成；
 * - 实时 3D 预览默认展示立体「字母 A」，支持一键切换「材质球」看物品曲面，拖拽 360° 实时看反光与厚度；
 * - 进阶「自定义精调」默认折叠收纳（染色片 / 光泽度 / 金属感 / 6 枚工艺标签），零干扰又高自由度；
 * - 「涂抹局部换」使用绝对定位隔离滚动视口，彻底杜绝缩放撑大弹窗的回流 Bug。
 */
export function CanvasNodeMaterialDialog({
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
    onConfirm: (params: CanvasImageMaterialParams) => void;
    config?: AiConfig;
    model?: string;
    onModelChange?: (model: string) => void;
    onMissingConfig?: () => void;
}) {
    const { t, i18n } = useTranslation();
    const { message } = App.useApp();
    const isEn = i18n.language === "en-US";
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];
    const palette = useSettingsPalette();

    const maskCanvasRef = useRef<HTMLCanvasElement>(null);
    const previewCanvasRef = useRef<HTMLCanvasElement>(null);
    const drawingRef = useRef<{ active: boolean; stroke: MaskStroke | null }>({ active: false, stroke: null });
    const brushAdjustRef = useRef<{
        active: boolean;
        pointerId: number;
        startX: number;
        startSize: number;
        previewX: number;
        previewY: number;
    } | null>(null);
    const historyRef = useRef<MaskStroke[]>([]);
    const redoRef = useRef<MaskStroke[]>([]);
    const refFileInputRef = useRef<HTMLInputElement>(null);

    const [image, setImage] = useState<{ width: number; height: number } | null>(null);
    const [scope, setScope] = useState<AiMaterialScope>("subject");
    const [labExpanded, setLabExpanded] = useState(false);
    const [previewShape, setPreviewShape] = useState<MaterialPreviewShape>("letter");
    const [sourceTab, setSourceTab] = useState<SourcePanelTab>("library");
    const [category, setCategory] = useState<AiMaterialCategory>("metal");

    const [preset, setPreset] = useState<string>("chrome");
    const [depth, setDepth] = useState<AiMaterialDepth>("extrude");
    const [gloss, setGloss] = useState<number | undefined>(undefined);
    const [metalness, setMetalness] = useState<number | undefined>(undefined);
    const [tint, setTint] = useState<string>("");
    const [effects, setEffects] = useState<string[]>([]);
    const [background, setBackground] = useState<AiMaterialBackground>("transparent");
    const [tuneOpen, setTuneOpen] = useState(false);

    const [refMode, setRefMode] = useState<AiMaterialRefMode>("material");
    const [referenceImage, setReferenceImage] = useState<MaterialReferenceImage | null>(null);
    const [refUploading, setRefUploading] = useState(false);
    const [refDragOver, setRefDragOver] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [previewOpen, setPreviewOpen] = useState(false);
    const [customPrompt, setCustomPrompt] = useState("");

    const [brushSize, setBrushSize] = useState(DEFAULT_BRUSH_SIZE);
    const [drawMode, setDrawMode] = useState<DrawMode>("paint");
    const [historySize, setHistorySize] = useState(0);
    const [redoSize, setRedoSize] = useState(0);
    const [brushPreview, setBrushPreview] = useState<BrushPreview | null>(null);
    const [error, setError] = useState("");
    const [hoveredPresetId, setHoveredPresetId] = useState<string | null>(null);
    const [hoveredEffectId, setHoveredEffectId] = useState<string | null>(null);
    const [localModel, setLocalModel] = useState("");
    const [resolution, setResolution] = useState<string>("auto");
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);

    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);
    const viewport = useImageEditorViewport(image, open && scope === "mask" && !labExpanded);

    const modelValue = model !== undefined ? model : localModel;
    const setModelValue = (next: string) => {
        if (model === undefined) setLocalModel(next);
        writeSmartToolPrefs("material", { model: next });
        onModelChange?.(next);
    };
    const handleResolutionChange = (next: string) => {
        setResolution(next);
        writeSmartToolPrefs("material", { resolution: next });
    };

    useEffect(() => {
        if (!open) return;
        const prefs = readSmartToolPrefs("material");
        const savedPresetItem = materialPresets.find((item) => item.id === prefs.preset);
        const savedPreset = savedPresetItem ? savedPresetItem.id : "chrome";
        const savedDepth = VALID_DEPTHS.has(prefs.depth as AiMaterialDepth) ? (prefs.depth as AiMaterialDepth) : "extrude";
        const savedBg = VALID_BACKGROUNDS.has(prefs.background as AiMaterialBackground)
            ? (prefs.background as AiMaterialBackground)
            : "transparent";

        setScope("subject");
        setLabExpanded(false);
        setPreviewShape("letter");
        setSourceTab("library");
        setCategory(savedPresetItem?.category || "metal");
        setPreset(savedPreset);
        setDepth(savedDepth);
        setGloss(undefined);
        setMetalness(undefined);
        setTint("");
        setEffects([]);
        setTuneOpen(false);
        setBackground(savedBg);
        setRefMode("material");
        setReferenceImage(null);
        setCustomPrompt("");
        setBrushSize(DEFAULT_BRUSH_SIZE);
        setDrawMode("paint");
        setHistorySize(0);
        setRedoSize(0);
        setBrushPreview(null);
        setError("");
        historyRef.current = [];
        redoRef.current = [];
        brushAdjustRef.current = null;
        drawingRef.current = { active: false, stroke: null };
        setResolution(sanitizeResolutionPref(prefs.resolution) || "auto");
        if (model === undefined) {
            const fallback = config?.imageModel || config?.model || "";
            const available = config ? canvasModelsByCapability(config, "image") : [];
            setLocalModel(resolvePreferredImageModel(prefs.model, available, fallback));
        }
        void readImageMeta(dataUrl).then(setImage);
    }, [config, dataUrl, model, open]);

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

    useEffect(() => {
        if (scope === "mask" && !labExpanded && image) {
            replayMask(historyRef.current, maskCanvasRef.current, previewCanvasRef.current);
        }
    }, [image, labExpanded, scope]);

    const uploadRefFile = useCallback(
        async (file: File) => {
            setRefUploading(true);
            try {
                const uploaded = await uploadImage(file, { compress: true });
                setReferenceImage({
                    url: uploaded.url,
                    storageKey: uploaded.storageKey,
                    name: file.name || "material-ref.png",
                    mimeType: uploaded.mimeType || file.type || "image/png",
                });
                if (refMode === "material") {
                    setPreset("");
                }
                setSourceTab("reference");
                setError("");
            } catch (err) {
                message.error(err instanceof Error ? err.message : isEn ? "Reference upload failed" : "参考图上传失败");
            } finally {
                setRefUploading(false);
            }
        },
        [isEn, message, refMode],
    );

    useEffect(() => {
        if (!open) return;
        const onPaste = (event: ClipboardEvent) => {
            const el = event.target as HTMLElement | null;
            if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;
            const items = Array.from(event.clipboardData?.items || []);
            const imgItem = items.find((item) => item.type.startsWith("image/"));
            const file = imgItem?.getAsFile();
            if (file) {
                event.preventDefault();
                void uploadRefFile(file);
            }
        };
        window.addEventListener("paste", onPaste);
        return () => window.removeEventListener("paste", onPaste);
    }, [open, uploadRefFile]);

    const handleAssetInsert = (payload: InsertAssetPayload) => {
        setAssetPickerOpen(false);
        if (payload.kind !== "image" && payload.kind !== "character") return;
        const url = payload.dataUrl;
        if (!url) return;
        setReferenceImage({
            url,
            storageKey: payload.storageKey,
            name: payload.title || "material-ref.png",
            mimeType: "image/png",
        });
        if (refMode === "material") {
            setPreset("");
        }
        setSourceTab("reference");
        setError("");
    };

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
        if (stroke.mode === "paint") setError("");
    };

    const updateBrushPreview = (event: ReactPointerEvent<HTMLCanvasElement>, size = brushSize, adjusting = false) => {
        setBrushPreview({ x: event.clientX, y: event.clientY, size, adjusting });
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
        drawingRef.current = { active: true, stroke: { mode: drawMode, size: brushSize, points: [] } };
        draw(event);
    };

    const moveDraw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const brushAdjust = brushAdjustRef.current;
        if (brushAdjust?.active && event.pointerId === brushAdjust.pointerId) {
            event.preventDefault();
            event.stopPropagation();
            const nextSize = clampBrushSize(brushAdjust.startSize + event.clientX - brushAdjust.startX);
            setBrushSize(nextSize);
            setBrushPreview({ x: brushAdjust.previewX, y: brushAdjust.previewY, size: nextSize, adjusting: true });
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

    const clearMask = () => {
        historyRef.current = [];
        redoRef.current = [];
        setHistorySize(0);
        setRedoSize(0);
        clearCanvas(maskCanvasRef.current);
        clearCanvas(previewCanvasRef.current);
    };

    useEffect(() => {
        if (!open || scope !== "mask" || labExpanded) return;
        const onKeyDown = (event: KeyboardEvent) => {
            const el = event.target instanceof HTMLElement ? event.target : null;
            if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;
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
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [labExpanded, open, redoMask, scope, undoMask]);

    const effectiveModel = modelValue || config?.imageModel || config?.model || "";
    const activeResolution = config ? effectiveImageResolution(config, effectiveModel, resolution) : resolution === "8k" ? "4k" : resolution;
    const resolutionItems = getImageModelResolutionOptions(config, effectiveModel);
    const estimatedPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveModel) return null;
        return estimatePoints(priceRules, effectiveModel, activeResolution || "auto");
    }, [creditsEnabled, effectiveModel, priceRules, activeResolution]);
    const creditsInsufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;

    const activePresetItem: MaterialPresetItem | undefined = useMemo(
        () => materialPresets.find((item) => item.id === preset),
        [preset],
    );
    const visiblePresets = useMemo(
        () => materialPresets.filter((item) => item.category === category),
        [category],
    );

    const displayGloss = gloss ?? activePresetItem?.pbr.defaultGloss ?? 78;
    const displayMetalness = metalness ?? Math.round((activePresetItem?.pbr.metalness ?? 0.3) * 100);
    const customTuneCount =
        (gloss !== undefined ? 1 : 0) +
        (metalness !== undefined ? 1 : 0) +
        (tint ? 1 : 0) +
        effects.length;

    const handleSelectPreset = (item: MaterialPresetItem) => {
        if (preset === item.id) {
            setPreset("");
        } else {
            setPreset(item.id);
            setGloss(undefined);
            setMetalness(undefined);
        }
        setError("");
    };

    const toggleEffect = (id: string) => {
        setEffects((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
    };

    const handleReset = () => {
        setScope("subject");
        setLabExpanded(false);
        setPreviewShape("letter");
        setSourceTab("library");
        setCategory("metal");
        setPreset("chrome");
        setDepth("extrude");
        setGloss(undefined);
        setMetalness(undefined);
        setTint("");
        setEffects([]);
        setBackground("transparent");
        setRefMode("material");
        setReferenceImage(null);
        setCustomPrompt("");
        clearMask();
        setError("");
    };

    const handleSubmit = () => {
        if (!preset && !referenceImage && !customPrompt.trim()) {
            setError(isEn ? "Pick a material, upload a reference, or enter custom details" : "请先选一种材质、上传参考图或填写自定义描述");
            return;
        }
        let maskDataUrl: string | undefined;
        if (scope === "mask") {
            if (!historyRef.current.length) {
                setError(isEn ? "Paint the area to replace first" : "请先在左侧涂抹想要替换材质的区域");
                return;
            }
            const canvas = maskCanvasRef.current;
            if (canvas && canvasHasPaint(canvas)) {
                maskDataUrl = buildEditMask(canvas);
            } else if (image) {
                const offscreen = document.createElement("canvas");
                offscreen.width = image.width;
                offscreen.height = image.height;
                const offCtx = offscreen.getContext("2d", { willReadFrequently: true });
                if (offCtx) {
                    for (const stroke of historyRef.current) {
                        configureStrokeContext(offCtx, stroke);
                        stroke.points.forEach((pt, idx) => {
                            drawMaskStroke(offCtx, stroke.points[idx - 1] || pt, pt, stroke.size);
                        });
                    }
                    if (canvasHasPaint(offscreen)) {
                        maskDataUrl = buildEditMask(offscreen);
                    }
                }
            }
            if (!maskDataUrl) {
                setError(isEn ? "Paint the area to replace first" : "请先在左侧涂抹想要替换材质的区域");
                return;
            }
        }
        writeSmartToolPrefs("material", {
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(activeResolution ? { resolution: activeResolution } : {}),
            ...(preset ? { preset } : {}),
            depth,
            background,
        });
        onConfirm({
            preset,
            scope,
            target: "auto",
            depth,
            ...(gloss !== undefined ? { gloss } : {}),
            ...(metalness !== undefined ? { metalness } : {}),
            ...(tint ? { tint } : {}),
            ...(effects.length ? { effects } : {}),
            background,
            refMode,
            hasReferenceImage: Boolean(referenceImage),
            customPrompt: customPrompt.trim() || undefined,
            maskDataUrl,
            referenceImage: referenceImage || undefined,
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(activeResolution ? { resolution: activeResolution } : {}),
        });
    };

    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5";
    const cardBg = isDark ? "rgba(255,255,255,0.045)" : "rgba(0,0,0,0.03)";
    const cardBorder = isDark ? "rgba(255,255,255,0.085)" : "rgba(0,0,0,0.075)";
    const previewDiameter = Math.max(6, brushSize * viewport.imageScale);

    const depthOptions: Array<{ key: AiMaterialDepth; label: string }> = [
        { key: "flat", label: isEn ? "Flat" : "平贴" },
        { key: "emboss", label: isEn ? "Relief" : "浮雕" },
        { key: "extrude", label: isEn ? "3D" : "3D 立体" },
        { key: "inflate", label: isEn ? "Puff" : "充气" },
    ];

    const bgOptions: Array<{ key: AiMaterialBackground; label: string }> = [
        { key: "transparent", label: isEn ? "Transparent" : "透明底" },
        { key: "keep", label: isEn ? "Original" : "原背景" },
        { key: "studioDark", label: isEn ? "Black" : "纯黑" },
        { key: "studioLight", label: isEn ? "White" : "纯白" },
    ];

    const shapeOptions: Array<{ key: MaterialPreviewShape; label: string }> = [
        { key: "letter", label: isEn ? "Letter A" : "字母 A" },
        { key: "orb", label: isEn ? "Material orb" : "材质球" },
    ];

    const onRefDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        event.stopPropagation();
        setRefDragOver(false);
        const file = Array.from(event.dataTransfer.files || []).find((item) => item.type.startsWith("image/"));
        if (file) void uploadRefFile(file);
    };

    const activeMaterialLabel = activePresetItem
        ? isEn
            ? activePresetItem.label.en
            : activePresetItem.label.zh
        : referenceImage
          ? refMode === "kv"
              ? isEn
                  ? "Poster mood"
                  : "贴合海报"
              : isEn
                ? "Ref material"
                : "参考图材质"
          : isEn
            ? "Custom"
            : "自定义";

    const isLight3dBackdrop = scope === "subject" && background === "studioLight";
    const preview3dBg = isLight3dBackdrop
        ? "radial-gradient(circle at 50% 38%, #ffffff 0%, #eaecef 62%, #dadfe6 100%)"
        : scope === "subject" && background === "studioDark"
          ? "radial-gradient(circle at 50% 38%, #1d1f26 0%, #0e0f13 64%, #070709 100%)"
          : "radial-gradient(circle at 50% 40%, #2a2e38 0%, #15171e 76%, #0f1015 100%)";
    // 3D 预览小窗顶部图标条：锁定深色磨砂，且按钮显式内联 color（避开 antd/dist/reset.css 未分层 button { color: inherit } 覆盖 Tailwind text-* 导致浅色下变黑）。
    const preview3dBarBg = "border border-white/12 bg-[rgba(18,18,22,0.82)]";
    const preview3dShapeBtn = (active: boolean) =>
        active
            ? "bg-white/18 opacity-100"
            : "opacity-65 hover:bg-white/10 hover:opacity-100";
    const preview3dExpandBtn =
        "border border-white/12 bg-[rgba(18,18,22,0.82)] backdrop-blur-sm opacity-90 hover:bg-white/12 hover:opacity-100";
    const isCustomTint = Boolean(tint && !MATERIAL_TINT_SWATCHES.some((c) => c.toLowerCase() === tint.toLowerCase()));

    return (
        <Modal
            title={null}
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={920}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{
                container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                body: { padding: "16px 18px", maxHeight: "calc(100dvh - 32px)", overflowY: "auto" },
            }}
        >
            <div className="flex flex-col gap-3.5" data-canvas-no-zoom>
                {/* 顶栏 */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span
                            className="flex size-7 items-center justify-center rounded-lg"
                            style={{ background: subtleBtnBg, color: theme.node.text }}
                        >
                            <Gem className="size-4" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: theme.node.text }}>
                            {t("canvas.editors.materialTitle", { defaultValue: isEn ? "Material swap" : "材质替换" })}
                        </span>
                    </div>
                    <div className="flex items-center gap-1">
                        <Tooltip title={t("canvas.editors.reset")}>
                            <button
                                type="button"
                                onClick={handleReset}
                                aria-label={t("canvas.editors.reset")}
                                className="flex size-7 cursor-pointer items-center justify-center rounded-lg opacity-75 transition-opacity hover:opacity-100"
                                style={{ color: palette.muted }}
                            >
                                <RotateCcw className="size-3.5" />
                            </button>
                        </Tooltip>
                        <button
                            type="button"
                            onClick={onClose}
                            aria-label={t("common.close")}
                            className="flex size-7 cursor-pointer items-center justify-center rounded-lg opacity-75 transition-opacity hover:opacity-100"
                            style={{ color: palette.muted }}
                        >
                            <X className="size-4" />
                        </button>
                    </div>
                </div>

                {/* 主体：左固定最小高交互舞台（items-stretch 随右侧精调展开同步拉伸，零底部空白）+ 右清爽易用控台 */}
                <div className="grid items-stretch gap-4 md:grid-cols-[minmax(280px,1fr)_360px] lg:grid-cols-[minmax(380px,1fr)_384px]">
                    {/* 左侧舞台：涂抹视口 absolute inset-0 绝对隔离，放大缩小永不变形 */}
                    <div
                        className="relative min-h-[420px] overflow-hidden rounded-[12px] md:min-h-[512px]"
                        style={
                            labExpanded
                                ? {
                                      background: preview3dBg,
                                      border: `1px solid ${isLight3dBackdrop ? "rgba(0,0,0,0.08)" : "rgba(255,255,255,0.08)"}`,
                                  }
                                : {
                                      ...(isDark ? STAGE_CHECKER_DARK : STAGE_CHECKER_LIGHT),
                                      border: `1px solid ${theme.node.stroke}`,
                                  }
                        }
                    >
                        {/* 顶部切换：整图换材质 / 涂抹局部换（窄屏涂抹态靠左避让右上 3D 小窗，宽屏居中） */}
                        <div
                            className={`pointer-events-auto absolute top-3 z-20 ${
                                scope === "mask" && !labExpanded
                                    ? "left-3 lg:left-1/2 lg:-translate-x-1/2"
                                    : "left-1/2 -translate-x-1/2"
                            }`}
                        >
                            <div
                                className="rounded-[9px] p-0.5 shadow-md"
                                style={{
                                    backgroundColor: "rgba(18,18,22,0.82)",
                                    border: "1px solid rgba(255,255,255,0.12)",
                                    backdropFilter: "blur(10px)",
                                }}
                            >
                                <SlidingTabs<AiMaterialScope>
                                    size="sm"
                                    tone="dark"
                                    fullWidth
                                    value={scope}
                                    onChange={(next) => {
                                        setScope(next);
                                        setLabExpanded(false);
                                        setError("");
                                    }}
                                    items={[
                                        { key: "subject", label: isEn ? "Full subject" : "整图换材质" },
                                        {
                                            key: "mask",
                                            label: (
                                                <span className="inline-flex items-center gap-1">
                                                    <span>{isEn ? "Brush area" : "涂抹局部换"}</span>
                                                    {historySize > 0 ? (
                                                        <span className="size-1.5 rounded-full bg-sky-400" />
                                                    ) : null}
                                                </span>
                                            ),
                                        },
                                    ]}
                                    className="w-[188px] lg:w-[204px]"
                                />
                            </div>
                        </div>

                        {labExpanded ? (
                            <>
                                <div className="absolute inset-0">
                                    <Suspense
                                        fallback={
                                            <div
                                                className="grid h-full place-items-center text-xs"
                                                style={{
                                                    color: isLight3dBackdrop ? "rgba(23,23,23,0.62)" : "rgba(255,255,255,0.65)",
                                                }}
                                            >
                                                {t("canvas.editors.stageLoading")}
                                            </div>
                                        }
                                    >
                                        <MaterialStage
                                            presetId={preset}
                                            shape={previewShape}
                                            depth={depth}
                                            gloss={gloss}
                                            metalness={metalness}
                                            tint={tint}
                                            effects={effects}
                                            background={scope === "subject" ? background : "keep"}
                                            referenceUrl={referenceImage?.url}
                                            refMode={refMode}
                                        />
                                    </Suspense>
                                </div>

                                <Tooltip title={isEn ? "Back to image" : "返回原图"}>
                                    <button
                                        type="button"
                                        onClick={() => setLabExpanded(false)}
                                        aria-label={isEn ? "Back to image" : "返回原图"}
                                        className="group absolute bottom-3 left-3 z-20 flex size-14 cursor-pointer items-center justify-center overflow-hidden rounded-[9px] p-1 transition-transform hover:scale-105"
                                        style={{
                                            ...(isDark ? STAGE_CHECKER_DARK : STAGE_CHECKER_LIGHT),
                                            border: `1px solid ${isLight3dBackdrop ? "rgba(0,0,0,0.16)" : "rgba(255,255,255,0.22)"}`,
                                        }}
                                    >
                                        <img src={dataUrl} alt="" className="max-h-full max-w-full object-contain" />
                                        <span
                                            className="absolute right-0.5 top-0.5 flex size-4 items-center justify-center rounded bg-black/75"
                                            style={{ color: "#ffffff" }}
                                        >
                                            <Minimize2 className="size-2.5" />
                                        </span>
                                    </button>
                                </Tooltip>

                                {/* 底部居中只保留人人都秒懂的 2 种样本：字母 A / 材质球 */}
                                <div
                                    className="absolute bottom-3 left-1/2 z-20 -translate-x-1/2 rounded-[9px] p-0.5 shadow-md"
                                    style={{
                                        backgroundColor: "rgba(18,18,22,0.82)",
                                        border: "1px solid rgba(255,255,255,0.12)",
                                        backdropFilter: "blur(10px)",
                                    }}
                                >
                                    <SlidingTabs<MaterialPreviewShape>
                                        size="sm"
                                        tone="dark"
                                        fullWidth
                                        value={previewShape}
                                        onChange={setPreviewShape}
                                        items={shapeOptions}
                                        className="w-[164px]"
                                    />
                                </div>

                                <div
                                    className="pointer-events-none absolute bottom-3 right-3 z-10 flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums"
                                    style={{
                                        backgroundColor: "rgba(18,18,22,0.74)",
                                        border: "1px solid rgba(255,255,255,0.12)",
                                        backdropFilter: "blur(10px)",
                                        color: "rgba(245,245,245,0.9)",
                                    }}
                                >
                                    <span>{activeMaterialLabel}</span>
                                </div>
                            </>
                        ) : scope === "subject" ? (
                            <>
                                <div
                                    className="absolute inset-0 flex cursor-zoom-in items-center justify-center p-12 pb-16"
                                    onClick={() => setPreviewOpen(true)}
                                >
                                    <img
                                        src={dataUrl}
                                        alt=""
                                        draggable={false}
                                        className={`max-h-[384px] max-w-full rounded-[6px] object-contain ${
                                            isDark
                                                ? "drop-shadow-[0_14px_32px_rgba(0,0,0,0.48)]"
                                                : "drop-shadow-[0_10px_24px_rgba(0,0,0,0.16)]"
                                        }`}
                                    />
                                </div>

                                {/* 右下角实时 3D 效果预览窗：默认显示立体字母 A，可一键切材质球或展开放大 */}
                                <div
                                    className="group/orb absolute bottom-3 right-3 z-20 flex h-[156px] w-[156px] flex-col overflow-hidden rounded-[12px] shadow-2xl transition-colors duration-200"
                                    style={{
                                        background: preview3dBg,
                                        border: `1px solid ${isLight3dBackdrop ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.16)"}`,
                                        backdropFilter: "blur(12px)",
                                    }}
                                >
                                    <div className="relative flex-1">
                                        <Suspense fallback={null}>
                                            <MaterialStage
                                                presetId={preset}
                                                shape={previewShape}
                                                depth={depth}
                                                gloss={gloss}
                                                metalness={metalness}
                                                tint={tint}
                                                effects={effects}
                                                background={background}
                                                referenceUrl={referenceImage?.url}
                                                refMode={refMode}
                                                compact
                                            />
                                        </Suspense>

                                        {/* 顶部精简图标条：字母 A / 材质球 直观双钮 + 放大 */}
                                        <div className="absolute inset-x-1.5 top-1.5 flex items-center justify-between">
                                            <div
                                                className={`flex items-center gap-0.5 rounded-[6px] p-0.5 backdrop-blur-sm ${preview3dBarBg}`}
                                                style={{ color: "#fafafa" }}
                                            >
                                                <Tooltip title={isEn ? "Letter A" : "看字母 A 效果"}>
                                                    <button
                                                        type="button"
                                                        onClick={() => setPreviewShape("letter")}
                                                        aria-label={isEn ? "Letter A preview" : "切换字母 A 预览"}
                                                        className={`flex size-5 cursor-pointer items-center justify-center rounded-[4px] transition-all ${preview3dShapeBtn(previewShape === "letter")}`}
                                                        style={{ color: "#fafafa" }}
                                                    >
                                                        <Type className="size-3" />
                                                    </button>
                                                </Tooltip>
                                                <Tooltip title={isEn ? "Material orb" : "看材质球效果"}>
                                                    <button
                                                        type="button"
                                                        onClick={() => setPreviewShape("orb")}
                                                        aria-label={isEn ? "Orb preview" : "切换材质球预览"}
                                                        className={`flex size-5 cursor-pointer items-center justify-center rounded-[4px] transition-all ${preview3dShapeBtn(previewShape === "orb")}`}
                                                        style={{ color: "#fafafa" }}
                                                    >
                                                        <Circle className="size-3" />
                                                    </button>
                                                </Tooltip>
                                            </div>
                                            <Tooltip title={isEn ? "Expand 3D preview" : "放大 3D 预览"}>
                                                <button
                                                    type="button"
                                                    onClick={() => setLabExpanded(true)}
                                                    aria-label={isEn ? "Expand 3D preview" : "放大 3D 预览"}
                                                    className={`flex size-5 cursor-pointer items-center justify-center rounded-md transition-all ${preview3dExpandBtn}`}
                                                    style={{ color: "#fafafa" }}
                                                >
                                                    <Maximize2 className="size-3" />
                                                </button>
                                            </Tooltip>
                                        </div>
                                    </div>

                                    <div
                                        className="pointer-events-none flex items-center justify-between gap-1 px-2.5 py-1.5 text-[10px] font-medium"
                                        style={{
                                            background: isLight3dBackdrop
                                                ? "linear-gradient(to top, rgba(242,244,247,0.92), rgba(242,244,247,0.2))"
                                                : "linear-gradient(to top, rgba(10,10,13,0.88), rgba(10,10,13,0.28))",
                                            color: isLight3dBackdrop ? "rgba(23,23,23,0.88)" : "rgba(245,245,245,0.92)",
                                        }}
                                    >
                                        <span className="truncate">{activeMaterialLabel}</span>
                                        <span className="shrink-0 opacity-60">
                                            {previewShape === "letter" ? "A" : isEn ? "Orb" : "球"}
                                        </span>
                                    </div>
                                </div>
                            </>
                        ) : (
                            <>
                                {/* 关键修复：absolute inset-0 严格隔离涂抹滚动视口，放大缩小绝不撑爆外层或触发 ResizeObserver 雪崩 */}
                                <div
                                    ref={viewport.viewportRef}
                                    {...viewport.panHandlers}
                                    className={`thin-scrollbar absolute inset-0 ${viewport.scrollClassName} ${
                                        viewport.isPanning ? "cursor-grabbing" : viewport.spacePressed ? "cursor-grab" : ""
                                    }`}
                                >
                                    <div className="relative" style={viewport.contentStyle}>
                                        <div
                                            ref={viewport.stageRef}
                                            className="absolute isolate overflow-hidden rounded-lg bg-transparent select-none [backface-visibility:hidden] [contain:layout_paint] [transform:translateZ(0)]"
                                            style={viewport.stageStyle}
                                        >
                                            {image ? (
                                                <>
                                                    <canvas ref={maskCanvasRef} width={image.width} height={image.height} className="hidden" />
                                                    <div className="absolute left-0 top-0 [backface-visibility:hidden]" style={viewport.mediaStyle}>
                                                        <img
                                                            src={dataUrl}
                                                            alt=""
                                                            draggable={false}
                                                            className="pointer-events-none absolute inset-0 block size-full bg-transparent object-contain select-none"
                                                        />
                                                        <canvas
                                                            ref={previewCanvasRef}
                                                            width={image.width}
                                                            height={image.height}
                                                            onPointerDown={startDraw}
                                                            onPointerMove={moveDraw}
                                                            onPointerUp={stopDraw}
                                                            onPointerCancel={stopDraw}
                                                            onPointerEnter={(event) => updateBrushPreview(event)}
                                                            onPointerLeave={() => {
                                                                if (!drawingRef.current.active && !brushAdjustRef.current?.active) {
                                                                    setBrushPreview(null);
                                                                }
                                                            }}
                                                            onContextMenu={(event) => event.preventDefault()}
                                                            className="absolute inset-0 size-full cursor-none touch-none"
                                                        />
                                                    </div>
                                                </>
                                            ) : null}
                                        </div>
                                    </div>
                                </div>

                                <Tooltip title={isEn ? "Expand 3D preview" : "放大 3D 预览"}>
                                    <button
                                        type="button"
                                        onClick={() => setLabExpanded(true)}
                                        aria-label={isEn ? "Expand 3D preview" : "放大 3D 预览"}
                                        className="group/mini absolute right-3 top-3 z-20 flex size-14 cursor-pointer flex-col overflow-hidden rounded-[10px] shadow-lg transition-transform hover:scale-105 lg:size-[68px]"
                                        style={{
                                            background: "radial-gradient(circle at 50% 40%, #242731 0%, #111217 85%)",
                                            border: "1px solid rgba(255,255,255,0.24)",
                                        }}
                                    >
                                        <div className="pointer-events-none relative flex-1">
                                            <Suspense fallback={null}>
                                                <MaterialStage
                                                    presetId={preset}
                                                    shape={previewShape}
                                                    depth={depth}
                                                    gloss={gloss}
                                                    metalness={metalness}
                                                    tint={tint}
                                                    effects={effects}
                                                    referenceUrl={referenceImage?.url}
                                                    refMode={refMode}
                                                    compact
                                                />
                                            </Suspense>
                                        </div>
                                        <span
                                            className="pointer-events-none absolute right-1 top-1 flex size-4 items-center justify-center rounded bg-black/70 opacity-75 transition-opacity group-hover/mini:opacity-100"
                                            style={{ color: "#ffffff" }}
                                        >
                                            <Maximize2 className="size-2.5" />
                                        </span>
                                    </button>
                                </Tooltip>
                            </>
                        )}

                        {image && !labExpanded ? (
                            <div
                                className={`pointer-events-none absolute left-3 z-10 rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums ${
                                    scope === "mask" ? "top-14" : "bottom-3"
                                }`}
                                style={{
                                    backgroundColor: "rgba(18,18,22,0.74)",
                                    border: "1px solid rgba(255,255,255,0.12)",
                                    backdropFilter: "blur(10px)",
                                    color: "rgba(245,245,245,0.88)",
                                }}
                            >
                                {image.width} × {image.height}
                            </div>
                        ) : null}

                        {scope === "mask" && !labExpanded ? (
                            <div
                                className="hide-scrollbar absolute bottom-3 left-1/2 z-20 flex w-max max-w-[calc(100%-24px)] -translate-x-1/2 flex-nowrap items-center gap-1 overflow-x-auto whitespace-nowrap rounded-[10px] px-1.5 py-1"
                                style={{
                                    backgroundColor: "rgba(18,18,22,0.84)",
                                    border: "1px solid rgba(255,255,255,0.14)",
                                    backdropFilter: "blur(10px)",
                                    color: "#f5f5f5",
                                }}
                            >
                                <SlidingTabs<DrawMode>
                                    size="sm"
                                    tone="dark"
                                    value={drawMode}
                                    onChange={setDrawMode}
                                    items={[
                                        {
                                            key: "paint",
                                            label: <span className="hidden lg:inline">{t("canvas.editors.brush")}</span>,
                                            icon: <Brush className="size-3.5 shrink-0" />,
                                        },
                                        {
                                            key: "erase",
                                            label: <span className="hidden lg:inline">{t("canvas.editors.erase")}</span>,
                                            icon: <Eraser className="size-3.5 shrink-0" />,
                                        },
                                    ]}
                                />
                                <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/15" />
                                <Tooltip title={t("canvas.editors.undoMaskTitle")}>
                                    <button
                                        type="button"
                                        disabled={!historySize}
                                        onClick={undoMask}
                                        aria-label={t("canvas.editors.undoMask")}
                                        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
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
                                        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                                        style={{ color: "#f5f5f5" }}
                                    >
                                        <Redo2 className="size-3.5" />
                                    </button>
                                </Tooltip>
                                <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/15" />
                                <Tooltip title={t("canvas.editors.zoomOut")}>
                                    <button
                                        type="button"
                                        disabled={!viewport.canZoomOut}
                                        onClick={viewport.zoomOut}
                                        aria-label={t("canvas.editors.zoomOut")}
                                        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                                        style={{ color: "#f5f5f5" }}
                                    >
                                        <ZoomOut className="size-3.5" />
                                    </button>
                                </Tooltip>
                                <button
                                    type="button"
                                    onClick={viewport.resetZoom}
                                    aria-label={isEn ? "Reset zoom" : "重置缩放"}
                                    className="min-w-10 shrink-0 cursor-pointer text-center text-[11px] font-medium tabular-nums opacity-85 hover:opacity-100"
                                    style={{ color: "#f5f5f5" }}
                                >
                                    {Math.round(viewport.zoom * 100)}%
                                </button>
                                <Tooltip title={t("canvas.editors.zoomIn")}>
                                    <button
                                        type="button"
                                        disabled={!viewport.canZoomIn}
                                        onClick={viewport.zoomIn}
                                        aria-label={t("canvas.editors.zoomIn")}
                                        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                                        style={{ color: "#f5f5f5" }}
                                    >
                                        <ZoomIn className="size-3.5" />
                                    </button>
                                </Tooltip>
                            </div>
                        ) : null}
                    </div>

                    {/* 右侧：小白 3 步直出 + 进阶折叠自定义精调（与左舞台同高优雅对齐） */}
                    <div className="flex min-h-[512px] flex-col justify-between gap-2.5">
                        <div className="flex flex-col gap-2.5">
                            <input
                                ref={refFileInputRef}
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(e) => {
                                    const file = e.target.files?.[0];
                                    e.target.value = "";
                                    if (file) void uploadRefFile(file);
                                }}
                            />

                            {/* 1. 选材质 / 传参考图 */}
                            <SlidingTabs<SourcePanelTab>
                                size="sm"
                                fullWidth
                                value={sourceTab}
                                onChange={setSourceTab}
                                items={[
                                    { key: "library", label: isEn ? "Materials" : "选材质" },
                                    {
                                        key: "reference",
                                        label: (
                                            <span className="inline-flex items-center gap-1.5">
                                                <span>{isEn ? "Reference image" : "传参考图"}</span>
                                                {referenceImage ? (
                                                    <span className="size-1.5 rounded-full bg-emerald-400" />
                                                ) : null}
                                            </span>
                                        ),
                                    },
                                ]}
                            />

                            {sourceTab === "library" ? (
                                <div className="flex flex-col gap-2">
                                    <SlidingTabs<AiMaterialCategory>
                                        size="sm"
                                        fullWidth
                                        value={category}
                                        onChange={setCategory}
                                        items={materialCategories.map((cat) => ({
                                            key: cat.key,
                                            label: isEn ? cat.label.en : cat.label.zh,
                                        }))}
                                    />
                                    <div className="grid grid-cols-3 gap-1.5">
                                        {visiblePresets.map((item) => {
                                            const active = preset === item.id;
                                            const hovered = hoveredPresetId === item.id;
                                            return (
                                                <button
                                                    key={item.id}
                                                    type="button"
                                                    onClick={() => handleSelectPreset(item)}
                                                    onMouseEnter={() => setHoveredPresetId(item.id)}
                                                    onMouseLeave={() => setHoveredPresetId((cur) => (cur === item.id ? null : cur))}
                                                    className="group relative flex cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 transition-all duration-150"
                                                    style={{
                                                        backgroundColor: active
                                                            ? isDark
                                                                ? "rgba(255,255,255,0.135)"
                                                                : "rgba(23,23,23,0.085)"
                                                            : hovered
                                                              ? palette.hoverBg
                                                              : palette.trackBg,
                                                        border: `1px solid ${
                                                            active
                                                                ? isDark
                                                                    ? "rgba(255,255,255,0.42)"
                                                                    : "rgba(23,23,23,0.42)"
                                                                : hovered
                                                                  ? isDark
                                                                      ? "rgba(255,255,255,0.18)"
                                                                      : "rgba(0,0,0,0.16)"
                                                                  : cardBorder
                                                        }`,
                                                        color: active || hovered ? palette.text : palette.muted,
                                                        fontWeight: active ? 600 : 500,
                                                    }}
                                                >
                                                    <MaterialOrb swatch={item.swatch} size={30} active={active} />
                                                    <span className="min-w-0 truncate text-[12px] leading-tight">
                                                        {isEn ? item.label.en : item.label.zh}
                                                    </span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                    {referenceImage ? (
                                        <div
                                            className="flex items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-[11px]"
                                            style={{ backgroundColor: cardBg, border: `1px solid ${cardBorder}` }}
                                        >
                                            <button
                                                type="button"
                                                onClick={() => setSourceTab("reference")}
                                                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                                                style={{ color: palette.text }}
                                            >
                                                <img
                                                    src={referenceImage.url}
                                                    alt=""
                                                    className="size-5 shrink-0 rounded-[4px] object-cover"
                                                />
                                                <span className="truncate font-medium">
                                                    {refMode === "kv"
                                                        ? isEn
                                                            ? "Poster lighting attached"
                                                            : "已附带海报光影参考"
                                                        : isEn
                                                          ? "Material reference attached"
                                                          : "已附带材质参考图"}
                                                </span>
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setReferenceImage(null)}
                                                aria-label={t("common.delete")}
                                                className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded opacity-75 transition-opacity hover:opacity-100"
                                                style={{ color: palette.muted }}
                                            >
                                                <X className="size-3" />
                                            </button>
                                        </div>
                                    ) : null}
                                </div>
                            ) : (
                                <div className="flex flex-col gap-2">
                                    <SlidingTabs<AiMaterialRefMode>
                                        size="sm"
                                        fullWidth
                                        value={refMode}
                                        onChange={(next) => {
                                            setRefMode(next);
                                            if (next === "material" && referenceImage) {
                                                setPreset("");
                                            }
                                        }}
                                        items={[
                                            { key: "material", label: isEn ? "Copy material" : "照图换材质" },
                                            { key: "kv", label: isEn ? "Match poster light" : "贴合海报光影" },
                                        ]}
                                    />
                                    <div
                                        onDragOver={(e) => {
                                            e.preventDefault();
                                            setRefDragOver(true);
                                        }}
                                        onDragLeave={() => setRefDragOver(false)}
                                        onDrop={onRefDrop}
                                        className="relative flex h-[106px] items-center justify-center overflow-hidden rounded-[10px] transition-colors"
                                        style={{
                                            backgroundColor: cardBg,
                                            border: `1px ${refDragOver || !referenceImage ? "dashed" : "solid"} ${
                                                refDragOver
                                                    ? isDark
                                                        ? "rgba(255,255,255,0.52)"
                                                        : "rgba(23,23,23,0.48)"
                                                    : !referenceImage
                                                      ? isDark
                                                          ? "rgba(255,255,255,0.18)"
                                                          : "rgba(0,0,0,0.18)"
                                                      : cardBorder
                                            }`,
                                        }}
                                    >
                                        {referenceImage ? (
                                            <div className="flex h-full w-full items-center gap-3 p-2.5">
                                                <div
                                                    className="relative aspect-square h-full shrink-0 overflow-hidden rounded-[8px]"
                                                    style={{
                                                        ...(isDark ? STAGE_CHECKER_DARK : STAGE_CHECKER_LIGHT),
                                                        border: `1px solid ${cardBorder}`,
                                                    }}
                                                >
                                                    <img src={referenceImage.url} alt="" className="size-full object-cover" />
                                                </div>
                                                <div className="flex min-w-0 flex-1 flex-col gap-2">
                                                    <span
                                                        className="truncate text-[12px] font-medium"
                                                        style={{ color: palette.text }}
                                                    >
                                                        {referenceImage.name || (isEn ? "Reference image" : "参考图")}
                                                    </span>
                                                    <div className="flex items-center gap-1.5">
                                                        <SurfaceButton
                                                            variant="secondary"
                                                            size="sm"
                                                            onClick={() => refFileInputRef.current?.click()}
                                                            className="!h-7 !px-2.5 !text-[11px]"
                                                        >
                                                            <Upload className="size-3" />
                                                            <span>{isEn ? "Replace" : "更换"}</span>
                                                        </SurfaceButton>
                                                        <SurfaceButton
                                                            variant="secondary"
                                                            size="sm"
                                                            onClick={() => setAssetPickerOpen(true)}
                                                            className="!h-7 !px-2.5 !text-[11px]"
                                                        >
                                                            <FolderOpen className="size-3" />
                                                            <span>{isEn ? "Assets" : "资产"}</span>
                                                        </SurfaceButton>
                                                        <SurfaceButton
                                                            variant="ghost"
                                                            size="icon-sm"
                                                            onClick={() => setReferenceImage(null)}
                                                            aria-label={t("common.delete")}
                                                            className="ml-auto !size-7"
                                                        >
                                                            <X className="size-3.5" />
                                                        </SurfaceButton>
                                                    </div>
                                                </div>
                                            </div>
                                        ) : (
                                            <div className="flex items-center gap-2 px-3">
                                                <SurfaceButton
                                                    variant="secondary"
                                                    size="sm"
                                                    disabled={refUploading}
                                                    onClick={() => refFileInputRef.current?.click()}
                                                    className="!rounded-[8px]"
                                                >
                                                    <ImagePlus className="size-3.5" />
                                                    <span>
                                                        {refUploading
                                                            ? isEn
                                                                ? "Uploading..."
                                                                : "上传中..."
                                                            : isEn
                                                              ? "Upload / Drop / Paste"
                                                              : "上传 / 拖入 / 粘贴参考图"}
                                                    </span>
                                                </SurfaceButton>
                                                <SurfaceButton
                                                    variant="secondary"
                                                    size="sm"
                                                    onClick={() => setAssetPickerOpen(true)}
                                                    className="!rounded-[8px]"
                                                >
                                                    <FolderOpen className="size-3.5" />
                                                    <span>{isEn ? "Assets" : "我的资产"}</span>
                                                </SurfaceButton>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}

                            {/* 2. 立体感（实时联动左侧 3D 字母 A 厚度与圆润度） */}
                            <SettingsSection title={isEn ? "3D volume" : "立体感"}>
                                <SettingsSegmented<AiMaterialDepth>
                                    value={depth}
                                    onChange={(next) => {
                                        setDepth(next);
                                        writeSmartToolPrefs("material", { depth: next });
                                    }}
                                    items={depthOptions}
                                />
                            </SettingsSection>

                            {/* 3. 背景（整图换材质） / 画笔粗细（涂抹局部换） */}
                            {scope === "subject" ? (
                                <SettingsSection title={isEn ? "Background" : "背景"}>
                                    <SettingsSegmented<AiMaterialBackground>
                                        value={background}
                                        onChange={(next) => {
                                            setBackground(next);
                                            writeSmartToolPrefs("material", { background: next });
                                        }}
                                        items={bgOptions}
                                    />
                                </SettingsSection>
                            ) : (
                                <SettingsSection title={isEn ? "Brush size" : "画笔粗细"} meta={`${brushSize}px`}>
                                    <div className="flex items-center gap-2">
                                        <div className="grid shrink-0 grid-cols-3 gap-1">
                                            {[40, 96, 148].map((sz, idx) => (
                                                <SettingsOptionTile
                                                    key={sz}
                                                    selected={Math.abs(brushSize - sz) <= 14}
                                                    onClick={() => setBrushSize(sz)}
                                                    className="!h-7 !w-7 !p-0"
                                                >
                                                    <span
                                                        className="rounded-full bg-current"
                                                        style={{ width: 5 + idx * 3, height: 5 + idx * 3 }}
                                                    />
                                                </SettingsOptionTile>
                                            ))}
                                        </div>
                                        <div className="flex-1 px-1">
                                            <Slider
                                                min={8}
                                                max={160}
                                                step={2}
                                                value={brushSize}
                                                onChange={(val) => setBrushSize(Number(val))}
                                                tooltip={{ open: false }}
                                                className="!my-0"
                                            />
                                        </div>
                                    </div>
                                </SettingsSection>
                            )}

                            {/* 4. 折叠式「自定义精调」：默认收起保持界面清爽，点开可自由改色/光泽/金属感/工艺特效 */}
                            <div
                                className="flex flex-col rounded-[10px]"
                                style={{ backgroundColor: cardBg, border: `1px solid ${cardBorder}` }}
                            >
                                <button
                                    type="button"
                                    onClick={() => setTuneOpen((v) => !v)}
                                    className="flex h-8 w-full cursor-pointer items-center justify-between px-2.5 text-[12px] font-medium"
                                    style={{ color: tuneOpen || customTuneCount > 0 ? palette.text : palette.muted }}
                                >
                                    <span className="inline-flex items-center gap-1.5">
                                        <SlidersHorizontal className="size-3.5 opacity-80" />
                                        <span>{isEn ? "Custom fine-tune" : "自定义精调"}</span>
                                        {customTuneCount > 0 ? (
                                            <CountBadge count={customTuneCount} className="translate-y-0" />
                                        ) : null}
                                    </span>
                                    <ChevronDown
                                        className={`size-3.5 opacity-70 transition-transform duration-200 ${tuneOpen ? "rotate-180" : ""}`}
                                    />
                                </button>

                                {tuneOpen ? (
                                    <div
                                        className="flex flex-col gap-2.5 border-t px-2.5 pb-2.5 pt-2"
                                        style={{ borderColor: cardBorder }}
                                    >
                                        {/* 改色色片（原色 + 7 商业色 + 取色器） */}
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span className="text-[11px]" style={{ color: palette.muted }}>
                                                {isEn ? "Color tint" : "改色"}
                                            </span>
                                            <div className="flex items-center gap-1.5">
                                                <Tooltip title={isEn ? "Original color" : "材质原色"}>
                                                    <button
                                                        type="button"
                                                        onClick={() => setTint("")}
                                                        aria-label={isEn ? "Original color" : "材质原色"}
                                                        className="relative flex size-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110"
                                                        style={{
                                                            background:
                                                                "conic-gradient(from 0deg, #f3cf7a, #e89584, #8b5cf6, #38bdf8, #10b981, #f3cf7a)",
                                                            boxShadow: !tint
                                                                ? `0 0 0 2px ${isDark ? "#1a1a1f" : "#ffffff"}, 0 0 0 3.5px ${palette.text}`
                                                                : "inset 0 0 0 1px rgba(255,255,255,0.3)",
                                                        }}
                                                    >
                                                        <span
                                                            className="size-2 rounded-full"
                                                            style={{ backgroundColor: isDark ? "#18181c" : "#ffffff" }}
                                                        />
                                                    </button>
                                                </Tooltip>
                                                {MATERIAL_TINT_SWATCHES.map((hex) => {
                                                    const selected = tint.toLowerCase() === hex.toLowerCase();
                                                    return (
                                                        <button
                                                            key={hex}
                                                            type="button"
                                                            onClick={() => setTint(selected ? "" : hex)}
                                                            aria-label={hex}
                                                            className="size-5 cursor-pointer rounded-full transition-transform hover:scale-110"
                                                            style={{
                                                                backgroundColor: hex,
                                                                boxShadow: selected
                                                                    ? `0 0 0 2px ${isDark ? "#1a1a1f" : "#ffffff"}, 0 0 0 3.5px ${palette.text}`
                                                                    : "inset 0 0 0 1px rgba(0,0,0,0.22)",
                                                            }}
                                                        />
                                                    );
                                                })}
                                                <Tooltip title={isEn ? "Custom color" : "自选颜色"}>
                                                    <label
                                                        className="relative flex size-5 cursor-pointer select-none items-center justify-center overflow-hidden rounded-full transition-transform hover:scale-110"
                                                        style={{
                                                            background: isCustomTint ? tint : subtleBtnBg,
                                                            boxShadow: isCustomTint
                                                                ? `0 0 0 2px ${isDark ? "#1a1a1f" : "#ffffff"}, 0 0 0 3.5px ${palette.text}`
                                                                : `inset 0 0 0 1px ${cardBorder}`,
                                                        }}
                                                    >
                                                        <span
                                                            aria-hidden="true"
                                                            className="pointer-events-none relative z-10 text-[11px] font-semibold leading-none"
                                                            style={{
                                                                color: isCustomTint
                                                                    ? isLightHexColor(tint)
                                                                        ? "#171717"
                                                                        : "#fafafa"
                                                                    : palette.muted,
                                                            }}
                                                        >
                                                            +
                                                        </span>
                                                        <input
                                                            type="color"
                                                            value={tint || "#d4af37"}
                                                            onChange={(e) => setTint(e.target.value)}
                                                            className="absolute inset-0 size-full cursor-pointer opacity-0"
                                                        />
                                                    </label>
                                                </Tooltip>
                                            </div>
                                        </div>

                                        {/* 光泽度 + 金属感双滑条 */}
                                        <div className="grid grid-cols-2 gap-3">
                                            <div className="flex flex-col gap-0.5">
                                                <div
                                                    className="flex items-center justify-between text-[11px] tabular-nums"
                                                    style={{ color: palette.muted }}
                                                >
                                                    <span>{isEn ? "Gloss" : "光泽度"}</span>
                                                    <span>{displayGloss}%</span>
                                                </div>
                                                <Slider
                                                    min={0}
                                                    max={100}
                                                    step={1}
                                                    value={displayGloss}
                                                    onChange={(val) => setGloss(Number(val))}
                                                    tooltip={{ open: false }}
                                                    className="!my-1"
                                                />
                                            </div>
                                            <div className="flex flex-col gap-0.5">
                                                <div
                                                    className="flex items-center justify-between text-[11px] tabular-nums"
                                                    style={{ color: palette.muted }}
                                                >
                                                    <span>{isEn ? "Metallic" : "金属感"}</span>
                                                    <span>{displayMetalness}%</span>
                                                </div>
                                                <Slider
                                                    min={0}
                                                    max={100}
                                                    step={1}
                                                    value={displayMetalness}
                                                    onChange={(val) => setMetalness(Number(val))}
                                                    tooltip={{ open: false }}
                                                    className="!my-1"
                                                />
                                            </div>
                                        </div>

                                        {/* 6 枚质感细节标签 */}
                                        <div className="grid grid-cols-3 gap-1">
                                            {materialSurfaceEffects.map((fx) => {
                                                const active = effects.includes(fx.id);
                                                const hovered = hoveredEffectId === fx.id;
                                                return (
                                                    <button
                                                        key={fx.id}
                                                        type="button"
                                                        aria-pressed={active}
                                                        onClick={() => toggleEffect(fx.id)}
                                                        onMouseEnter={() => setHoveredEffectId(fx.id)}
                                                        onMouseLeave={() => setHoveredEffectId((cur) => (cur === fx.id ? null : cur))}
                                                        className="h-6 cursor-pointer truncate rounded-[6px] px-1.5 text-[11px] transition-colors"
                                                        style={{
                                                            backgroundColor: active
                                                                ? isDark
                                                                    ? "rgba(255,255,255,0.16)"
                                                                    : "#171717"
                                                                : hovered
                                                                  ? palette.hoverBg
                                                                  : palette.trackBg,
                                                            color: active ? "#fafafa" : hovered ? palette.text : palette.muted,
                                                            fontWeight: active ? 600 : 500,
                                                        }}
                                                    >
                                                        {isEn ? fx.label.en : fx.label.zh}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                ) : null}
                            </div>

                            {/* 5. 自由补充描述 */}
                            <Input
                                value={customPrompt}
                                onChange={(e) => {
                                    setCustomPrompt(e.target.value);
                                    if (error) setError("");
                                }}
                                placeholder={
                                    isEn
                                        ? "Describe custom material or details (optional)"
                                        : "补充想要的材质或细节（可选，如：敦煌金箔、水珠）"
                                }
                                allowClear
                                className="!h-8 !rounded-[8px] !text-[12px]"
                            />
                        </div>

                        {/* 6. 沉底：模型与画质（统一包裹 SettingsSection，对齐自由打光/多维视角） */}
                        {config ? (
                            <SettingsSection title={isEn ? "Model & Resolution" : "模型与画质"} className="pt-0.5">
                                <div className="flex flex-col gap-2">
                                    <ModelPicker
                                        modelScope="builtin"
                                        capability="image"
                                        config={config}
                                        value={effectiveModel}
                                        onChange={setModelValue}
                                        onMissingConfig={onMissingConfig}
                                        className="min-w-0"
                                        fullWidth
                                    />
                                    {resolutionItems && resolutionItems.length > 0 ? (
                                        <SlidingTabs
                                            size="sm"
                                            fullWidth
                                            value={activeResolution || "auto"}
                                            onChange={handleResolutionChange}
                                            items={resolutionItems.map((item) => ({ key: item.value, label: item.label }))}
                                        />
                                    ) : null}
                                </div>
                            </SettingsSection>
                        ) : null}
                    </div>
                </div>

                {/* 底栏 */}
                <div className="flex items-center justify-end gap-3 pt-0.5">
                    {error ? <span className="mr-auto text-xs text-[#ef4444]">{error}</span> : null}
                    {creditsEnabled && estimatedPoints != null ? (
                        <Tooltip
                            title={
                                creditsInsufficient
                                    ? `积分不足（当前余额 ${creditsBalance}，本次需 ${estimatedPoints}）`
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
                    <Button
                        type="primary"
                        icon={<WandSparkles className="size-4" />}
                        disabled={creditsInsufficient || refUploading}
                        onClick={handleSubmit}
                    >
                        {t("canvas.editors.aiGenerate")}
                    </Button>
                </div>
            </div>

            <div className="hidden">
                <Image
                    src={dataUrl}
                    alt=""
                    preview={{ open: previewOpen, onOpenChange: (visible) => setPreviewOpen(visible) }}
                />
            </div>

            {assetPickerOpen ? (
                <Suspense fallback={null}>
                    <AssetPickerModal
                        open={assetPickerOpen}
                        onClose={() => setAssetPickerOpen(false)}
                        onInsert={handleAssetInsert}
                    />
                </Suspense>
            ) : null}

            {scope === "mask" && !labExpanded && brushPreview && typeof document !== "undefined"
                ? createPortal(
                      <div
                          className={`pointer-events-none fixed z-[2000] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 ${
                              brushPreview.adjusting ? "border-[#fbbf24] bg-black/10" : "border-white/90"
                          }`}
                          style={{
                              left: brushPreview.x,
                              top: brushPreview.y,
                              width: previewDiameter,
                              height: previewDiameter,
                              backgroundColor: brushPreview.adjusting
                                  ? "rgba(0, 0, 0, 0.10)"
                                  : drawMode === "paint"
                                    ? "rgba(37, 99, 235, 0.18)"
                                    : "rgba(255, 255, 255, 0.12)",
                              boxShadow: "0 0 0 1px rgba(0,0,0,0.45)",
                          }}
                      >
                          {brushPreview.adjusting ? (
                              <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded bg-black/75 px-1.5 py-0.5 text-xs font-semibold text-white">
                                  {brushSize}px
                              </span>
                          ) : null}
                      </div>,
                      document.body,
                  )
                : null}
        </Modal>
    );
}

function isLightHexColor(hex: string): boolean {
    const clean = hex.replace("#", "");
    if (clean.length !== 6) return false;
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (!Number.isFinite(r + g + b)) return false;
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62;
}

function MaterialOrb({
    swatch,
    size = 30,
    active = false,
}: {
    swatch: MaterialPresetItem["swatch"];
    size?: number;
    active?: boolean;
}) {
    return (
        <span
            aria-hidden="true"
            className="relative inline-block shrink-0 rounded-full transition-transform duration-150 group-hover:scale-105"
            style={{
                width: size,
                height: size,
                background: swatch.base,
                boxShadow: [
                    `inset 0 0 0 1px ${swatch.rim}`,
                    `inset -3px -4px 8px rgba(0,0,0,0.44)`,
                    swatch.glow
                        ? `0 3px 10px ${swatch.glow}`
                        : active
                          ? "0 3px 10px rgba(0,0,0,0.34)"
                          : "0 2px 5px rgba(0,0,0,0.24)",
                ].join(", "),
            }}
        >
            <span
                className="pointer-events-none absolute rounded-full"
                style={{
                    left: "18%",
                    top: "14%",
                    width: "34%",
                    height: "24%",
                    transform: "rotate(-26deg)",
                    background: `radial-gradient(ellipse at center, ${swatch.highlight} 0%, transparent 78%)`,
                    filter: "blur(0.5px)",
                }}
            />
        </span>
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

function drawMaskStroke(context: CanvasRenderingContext2D, from: Point, to: Point, size: number) {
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
    context.strokeStyle = MASK_FILL_COLOR;
    context.fillStyle = MASK_FILL_COLOR;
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
