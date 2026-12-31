import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { App, Button, Input, Modal, Popconfirm, Select, Slider, Tooltip } from "antd";
import { useTranslation } from "react-i18next";
import JSZip from "jszip";
import { saveAs } from "file-saver";
import {
    ArrowDown,
    ArrowUp,
    Eye,
    EyeOff,
    FileCode2,
    Image as ImageIcon,
    Layers,
    LayoutGrid,
    LoaderCircle,
    Package,
    Plus,
    Redo2,
    RefreshCw,
    RotateCcw,
    Shapes,
    Sparkles,
    Trash2,
    Type,
    Undo2,
    X,
    ZoomIn,
    ZoomOut,
} from "lucide-react";

import { CreditSymbol } from "@/constant/credits";
import { getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import { readStoredLayerVisionModel, saveStoredLayerVisionModel } from "@/lib/canvas/canvas-layer-split";
import { generateNonNativeLayeredSvg } from "@/lib/canvas/canvas-svg-non-native";
import { readSmartToolPrefs, resolvePreferredImageModel, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimatePoints, estimateTextPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import {
    fetchSvgText,
    fetchToolsCapabilities,
    requestSvgLayering,
    saveEditedSvg,
    type SvgChannelInfo,
    type SvgLayeringResolution,
} from "@/services/api/svg-tools";
import {
    canvasModelsByCapability,
    effectiveImageResolution,
    modelOptionLabel,
    modelOptionName,
    type AiConfig,
} from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

export type SvgEditorApplyPayload = {
    pngDataUrl: string;
    width: number;
    height: number;
    svgUrl: string;
    svgStorageKey: string;
};

export type SvgExportedLayer = {
    index: number;
    label: string;
    pngDataUrl: string;
    width: number;
    height: number;
    isBackground: boolean;
};

type LayerTransform = {
    tx: number;
    ty: number;
    scale: number;
    rotate: number;
    opacity: number;
};

type LayerEntry = {
    uid: string;
    tag: string;
    label: string;
    visible: boolean;
    isText: boolean;
    isShape: boolean;
    isImage: boolean;
    textValue: string;
    fontSize: number;
    fontWeight: string;
    fontFamily: string;
    fill: string;
    transform: LayerTransform;
};

const VECTOR_FONT_OPTIONS: ReadonlyArray<{ label: string; labelEn: string; value: string }> = [
    { label: "黑体（默认）", labelEn: "Sans (Default)", value: "'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif" },
    { label: "粗黑 / 标题黑", labelEn: "Bold Hei", value: "SimHei, 'Heiti SC', 'PingFang SC', sans-serif" },
    { label: "宋体 / 衬线", labelEn: "Song / Serif", value: "SimSun, 'Songti SC', 'STSong', 'Noto Serif SC', serif" },
    { label: "楷体", labelEn: "KaiTi", value: "KaiTi, 'Kaiti SC', 'STKaiti', serif" },
    { label: "仿宋", labelEn: "FangSong", value: "FangSong, 'STFangsong', serif" },
    { label: "圆体", labelEn: "Rounded", value: "YouYuan, 'Hiragino Maru Gothic ProN', 'PingFang SC', sans-serif" },
    { label: "英文无衬线", labelEn: "Inter / Helvetica", value: "Inter, 'Helvetica Neue', Arial, sans-serif" },
    { label: "英文衬线", labelEn: "Georgia / Times", value: "Georgia, 'Times New Roman', serif" },
    { label: "等宽字体", labelEn: "Monospace", value: "ui-monospace, 'SFMono-Regular', Consolas, monospace" },
];

// 会话级本机字体缓存：授权一次后，重开弹窗无需重复点击
let cachedLocalFonts: string[] | null = null;
type LocalFontData = { family?: string };
type WindowWithLocalFonts = Window & { queryLocalFonts?: () => Promise<LocalFontData[]> };

type SelectionBox = {
    left: number;
    top: number;
    width: number;
    height: number;
};

const SVG_NS = "http://www.w3.org/2000/svg";
const SHAPE_TAGS = new Set(["path", "rect", "circle", "ellipse", "polygon", "polyline", "line"]);
const IGNORED_TAGS = new Set(["defs", "style", "title", "desc", "metadata", "clippath", "mask", "lineargradient", "radialgradient", "filter", "pattern"]);
const FORBIDDEN_TAGS = new Set(["script", "foreignobject", "iframe", "object", "embed", "applet", "link", "meta", "base"]);

const CHECKER_LIGHT: CSSProperties = {
    backgroundColor: "#f2f2f2",
    backgroundImage:
        "linear-gradient(45deg, #e5e5e5 25%, transparent 25%), linear-gradient(-45deg, #e5e5e5 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e5e5e5 75%), linear-gradient(-45deg, transparent 75%, #e5e5e5 75%)",
    backgroundSize: "16px 16px",
    backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
};

const CHECKER_DARK: CSSProperties = {
    backgroundColor: "#101114",
    backgroundImage:
        "linear-gradient(45deg, #1b1d24 25%, transparent 25%), linear-gradient(-45deg, #1b1d24 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1b1d24 75%), linear-gradient(-45deg, transparent 75%, #1b1d24 75%)",
    backgroundSize: "16px 16px",
    backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
};

function localTag(el: Element): string {
    return (el.localName || el.tagName || "").replace(/^[^:]+:/, "").toLowerCase();
}

function getSvgDims(svg: SVGSVGElement): { width: number; height: number } {
    const vb = (svg.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) {
        return { width: Math.round(vb[2]), height: Math.round(vb[3]) };
    }
    const w = parseFloat(svg.getAttribute("width") || "0");
    const h = parseFloat(svg.getAttribute("height") || "0");
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
        return { width: Math.round(w), height: Math.round(h) };
    }
    return { width: 1024, height: 1024 };
}

function clientSanitizeSvg(rawXml: string): string {
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawXml, "image/svg+xml");
    const root = doc.documentElement;
    if (!root || localTag(root) !== "svg") {
        throw new Error("无效的 SVG 文档");
    }
    const drop: Element[] = [];
    const walk = (el: Element) => {
        const tag = localTag(el);
        if (FORBIDDEN_TAGS.has(tag)) {
            drop.push(el);
            return;
        }
        for (const attr of Array.from(el.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.startsWith("on") || /javascript\s*:|vbscript\s*:/i.test(attr.value)) {
                el.removeAttribute(attr.name);
            }
        }
        for (const child of Array.from(el.children)) walk(child);
    };
    walk(root);
    for (const el of drop) el.remove();
    if (!root.getAttribute("xmlns")) root.setAttribute("xmlns", SVG_NS);
    let uidCounter = 0;
    const ensureUids = (el: Element) => {
        const tag = localTag(el);
        if (el !== root && !IGNORED_TAGS.has(tag) && !el.getAttribute("data-rasgo-uid")) {
            el.setAttribute("data-rasgo-uid", `l-${++uidCounter}`);
        }
        for (const child of Array.from(el.children)) {
            if (!IGNORED_TAGS.has(localTag(child))) ensureUids(child);
        }
    };
    ensureUids(root);
    return new XMLSerializer().serializeToString(doc);
}

function readLayerTransform(el: Element): LayerTransform {
    const tx = parseFloat(el.getAttribute("data-rasgo-tx") || "0");
    const ty = parseFloat(el.getAttribute("data-rasgo-ty") || "0");
    const scale = parseFloat(el.getAttribute("data-rasgo-scale") || "1");
    const rotate = parseFloat(el.getAttribute("data-rasgo-rotate") || "0");
    const opacity = parseFloat(el.getAttribute("opacity") || "1");
    return {
        tx: Number.isFinite(tx) ? tx : 0,
        ty: Number.isFinite(ty) ? ty : 0,
        scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
        rotate: Number.isFinite(rotate) ? rotate : 0,
        opacity: Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1,
    };
}

function applyCenterTransform(el: SVGGraphicsElement, next: Partial<LayerTransform>) {
    if (!el.hasAttribute("data-rasgo-base-transform")) {
        el.setAttribute("data-rasgo-base-transform", el.getAttribute("transform") || "");
    }
    if (!el.hasAttribute("data-rasgo-cx") || !el.hasAttribute("data-rasgo-cy")) {
        try {
            const box = el.getBBox();
            el.setAttribute("data-rasgo-cx", String(Math.round((box.x + box.width / 2) * 100) / 100));
            el.setAttribute("data-rasgo-cy", String(Math.round((box.y + box.height / 2) * 100) / 100));
        } catch {
            el.setAttribute("data-rasgo-cx", "0");
            el.setAttribute("data-rasgo-cy", "0");
        }
    }
    const prev = readLayerTransform(el);
    const merged: LayerTransform = {
        tx: next.tx !== undefined ? next.tx : prev.tx,
        ty: next.ty !== undefined ? next.ty : prev.ty,
        scale: next.scale !== undefined ? Math.max(0.1, Math.min(5, next.scale)) : prev.scale,
        rotate: next.rotate !== undefined ? next.rotate : prev.rotate,
        opacity: next.opacity !== undefined ? Math.max(0, Math.min(1, next.opacity)) : prev.opacity,
    };
    el.setAttribute("data-rasgo-tx", String(Math.round(merged.tx * 100) / 100));
    el.setAttribute("data-rasgo-ty", String(Math.round(merged.ty * 100) / 100));
    el.setAttribute("data-rasgo-scale", String(Math.round(merged.scale * 1000) / 1000));
    el.setAttribute("data-rasgo-rotate", String(Math.round(merged.rotate * 10) / 10));
    el.setAttribute("opacity", String(Math.round(merged.opacity * 100) / 100));

    const cx = parseFloat(el.getAttribute("data-rasgo-cx") || "0");
    const cy = parseFloat(el.getAttribute("data-rasgo-cy") || "0");
    const base = el.getAttribute("data-rasgo-base-transform") || "";
    const parts: string[] = [];
    if (merged.tx !== 0 || merged.ty !== 0) parts.push(`translate(${merged.tx}, ${merged.ty})`);
    if (merged.rotate !== 0 || merged.scale !== 1) {
        parts.push(`translate(${cx}, ${cy})`);
        if (merged.rotate !== 0) parts.push(`rotate(${merged.rotate})`);
        if (merged.scale !== 1) parts.push(`scale(${merged.scale})`);
        parts.push(`translate(${-cx}, ${-cy})`);
    }
    if (base) parts.push(base);
    if (parts.length) el.setAttribute("transform", parts.join(" "));
    else el.removeAttribute("transform");
}

function parseSvgDimsFromXml(xml: string): { width: number; height: number } {
    const fallback = { width: 1024, height: 1024 };
    if (!xml) return fallback;
    const vbMatch = xml.match(/viewBox\s*=\s*["']\s*([^"']+)\s*["']/i);
    if (vbMatch) {
        const nums = vbMatch[1].trim().split(/[\s,]+/).map(Number);
        if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
            return { width: Math.round(nums[2]), height: Math.round(nums[3]) };
        }
    }
    const wMatch = xml.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i);
    const hMatch = xml.match(/\bheight\s*=\s*["']\s*([\d.]+)/i);
    const w = wMatch ? parseFloat(wMatch[1]) : 0;
    const h = hMatch ? parseFloat(hMatch[1]) : 0;
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
        return { width: Math.round(w), height: Math.round(h) };
    }
    return fallback;
}

function formatLayerDisplayName(idAttr: string, tag: string, textVal: string, isEn: boolean, innerText?: string, hasImage?: boolean): string {
    if (tag === "text" && textVal) return textVal.slice(0, 22);
    const lower = idAttr.toLowerCase();
    if (/^(?:layer[-_])?(?:bg|background|backdrop|plate)$/.test(lower)) return isEn ? "Background" : "背景图";
    if (/^(?:layer[-_])?card$/.test(lower)) return isEn ? "Card" : "背景卡片";
    if (/^(?:layer[-_])?badge$/.test(lower)) return isEn ? "Badge" : "徽标图形";
    if (/^(?:layer[-_])?title$/.test(lower)) return isEn ? "Title" : "主标题";
    if (/^(?:layer[-_])?(?:sub|subtitle)$/.test(lower)) return isEn ? "Subtitle" : "副标题";
    if (/^(?:layer[-_])?kicker$/.test(lower)) return isEn ? "Kicker" : "角标文字";
    const textNum = lower.match(/^(?:layer[-_])?text[-_](\d+)$/);
    if (textNum) return isEn ? `Text ${textNum[1]}` : `文字 ${textNum[1]}`;
    const fgNum = lower.match(/^(?:layer[-_])?(?:fg|foreground|subject|object)[-_]?(\d*)$/);
    if (fgNum) return isEn ? `Subject${fgNum[1] ? ` ${fgNum[1]}` : ""}` : `主体${fgNum[1] ? ` ${fgNum[1]}` : ""}`;
    if (tag === "image") return isEn ? "Image Layer" : "图像层";
    if (tag === "text") return isEn ? "Text" : "文字";
    if (tag === "g") {
        if (innerText) return innerText.slice(0, 22);
        if (hasImage) return isEn ? "Background Group" : "背景组";
        return idAttr && !/^layer[-_]/i.test(idAttr) ? idAttr : isEn ? "Layer Group" : "图层组";
    }
    if (tag === "rect") return isEn ? "Rectangle" : "矩形";
    if (tag === "circle") return isEn ? "Circle" : "圆形";
    if (tag === "ellipse") return isEn ? "Ellipse" : "椭圆";
    if (tag === "polygon" || tag === "polyline") return isEn ? "Polygon" : "多边形";
    if (tag === "line") return isEn ? "Line" : "线条";
    if (tag === "path") return isEn ? "Vector Shape" : "矢量图形";
    return idAttr || tag.toUpperCase();
}

function collectEditableLayers(svg: SVGSVGElement, isEn: boolean): LayerEntry[] {
    const entries: LayerEntry[] = [];
    const pushElement = (el: Element) => {
        const tag = localTag(el);
        if (IGNORED_TAGS.has(tag)) return;
        const uid = el.getAttribute("data-rasgo-uid") || "";
        if (!uid) return;
        const visible = el.getAttribute("display") !== "none" && (el as HTMLElement).style?.display !== "none";
        const isText = tag === "text";
        const isImage = tag === "image";
        const isShape = SHAPE_TAGS.has(tag);
        const textVal = isText ? (el.textContent || "").trim() : "";
        const idAttr = (el.getAttribute("id") || "").trim();
        const innerText = tag === "g" ? el.querySelector("text")?.textContent?.trim() : undefined;
        const hasImage = tag === "g" ? Boolean(el.querySelector("image")) : false;
        const label = formatLayerDisplayName(idAttr, tag, textVal, isEn, innerText, hasImage);
        const fontSizeRaw = parseFloat(el.getAttribute("font-size") || (el as HTMLElement).style?.fontSize || "36");
        const fillRaw = el.getAttribute("fill") || (el as HTMLElement).style?.fill || "#111827";
        entries.push({
            uid,
            tag,
            label,
            visible,
            isText,
            isShape,
            isImage,
            textValue: textVal,
            fontSize: Number.isFinite(fontSizeRaw) && fontSizeRaw > 0 ? Math.round(fontSizeRaw) : 36,
            fontWeight: el.getAttribute("font-weight") || (el as HTMLElement).style?.fontWeight || "600",
            fontFamily: el.getAttribute("font-family") || (el as HTMLElement).style?.fontFamily || VECTOR_FONT_OPTIONS[0].value,
            fill: /^#[0-9a-f]{3,8}$/i.test(fillRaw.trim()) ? fillRaw.trim() : "#111827",
            transform: readLayerTransform(el),
        });
    };
    // 顶层节点按渲染顺序（先底后顶）；如果顶层仅包了一层 <g> 则向下展开一层以便直接操作子图层
    const topKids = Array.from(svg.children).filter((el) => !IGNORED_TAGS.has(localTag(el)));
    if (topKids.length === 1 && localTag(topKids[0]) === "g" && topKids[0].children.length > 1) {
        for (const child of Array.from(topKids[0].children)) pushElement(child);
    } else {
        for (const child of topKids) pushElement(child);
    }
    return entries;
}

function normalizeColorForInput(value: string): string {
    const v = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(v)) return v;
    if (/^#[0-9a-f]{3}$/i.test(v)) {
        return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
    }
    return "#111827";
}

function serializeSvgElement(svg: SVGSVGElement): string {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    if (!clone.getAttribute("xmlns")) clone.setAttribute("xmlns", SVG_NS);
    return new XMLSerializer().serializeToString(clone);
}

async function rasterizeSvgToPng(svg: SVGSVGElement): Promise<{ pngDataUrl: string; width: number; height: number }> {
    const dims = getSvgDims(svg);
    // 严格按 SVG 原始 viewBox 像素尺寸无损导出，不做缩放压缩。
    const width = Math.max(1, Math.round(dims.width));
    const height = Math.max(1, Math.round(dims.height));
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute("xmlns", SVG_NS);
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));
    if (!clone.getAttribute("viewBox")) {
        clone.setAttribute("viewBox", `0 0 ${dims.width} ${dims.height}`);
    }
    const xml = new XMLSerializer().serializeToString(clone);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.crossOrigin = "anonymous";
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("SVG 渲染失败"));
            el.src = objectUrl;
        });
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 不可用");
        ctx.drawImage(img, 0, 0, width, height);
        return { pngDataUrl: canvas.toDataURL("image/png"), width, height };
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

async function dataUrlToUint8Array(dataUrl: string): Promise<Uint8Array> {
    const res = await fetch(dataUrl);
    return new Uint8Array(await res.arrayBuffer());
}

async function rasterizeSingleLayerToPng(svg: SVGSVGElement, targetUid: string): Promise<{ pngDataUrl: string; width: number; height: number }> {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const allWithUid = Array.from(clone.querySelectorAll("[data-rasgo-uid]"));
    let targetEl: Element | null = null;
    for (const el of allWithUid) {
        if (el.getAttribute("data-rasgo-uid") === targetUid) {
            targetEl = el;
            break;
        }
    }
    if (!targetEl) throw new Error("找不到目标图层");
    const keepAncestors = new Set<Element>();
    let cur: Element | null = targetEl;
    while (cur && cur !== clone) {
        keepAncestors.add(cur);
        cur = cur.parentElement;
    }
    for (const el of allWithUid) {
        if (el === targetEl || keepAncestors.has(el) || targetEl.contains(el)) {
            continue;
        }
        el.setAttribute("display", "none");
        (el as HTMLElement).style.display = "none";
    }
    return rasterizeSvgToPng(clone);
}

function safeFileSegment(text: string): string {
    return (text || "layer").replace(/[^\w\u4e00-\u9fa5.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "layer";
}

export async function rasterizeSvgXmlToPng(svgXml: string): Promise<{ pngDataUrl: string; width: number; height: number }> {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgXml, "image/svg+xml");
    const svg = doc.documentElement;
    if (!svg || svg.nodeName.toLowerCase() !== "svg") {
        throw new Error("无效的 SVG 文档");
    }
    return rasterizeSvgToPng(svg as unknown as SVGSVGElement);
}

export type SvgLayeringGenerateRequest = {
    isNative: boolean;
    nativeChannel: SvgChannelInfo | null;
    effectiveModel: string;
    effectiveVisionModel: string;
    resolution: string;
    prompt: string;
    nodeTitle?: string;
};

export function CanvasNodeSvgEditorDialog({
    dataUrl,
    existingSvgUrl,
    nodeTitle,
    config,
    onMissingConfig,
    open,
    onClose,
    onApply,
    onExportLayers,
    onSvgGenerated,
    onStartGenerate,
}: {
    dataUrl: string;
    existingSvgUrl?: string;
    nodeTitle?: string;
    config?: AiConfig;
    onMissingConfig?: () => void;
    open: boolean;
    onClose: () => void;
    onApply: (payload: SvgEditorApplyPayload) => Promise<void> | void;
    onExportLayers?: (layers: SvgExportedLayer[]) => Promise<void> | void;
    onSvgGenerated?: (meta: { svgUrl: string; svgStorageKey: string }) => void;
    onStartGenerate?: (req: SvgLayeringGenerateRequest) => void;
}) {
    const { message, modal } = App.useApp();
    const { i18n } = useTranslation();
    const isEn = String(i18n.language || "").toLowerCase().startsWith("en");
    const colorTheme = useThemeStore((s) => s.theme);
    const isDark = colorTheme === "dark";
    const p = useSettingsPalette();
    const creditsEnabled = useSettingsStore((s) => s.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((s) => s.user?.credits ?? 0);

    const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 680, height: 540 });

    const [mode, setMode] = useState<"generate" | "edit">("generate");
    const [resolution, setResolution] = useState<string>("auto");
    const [prompt, setPrompt] = useState("");
    const [loading, setLoading] = useState(false);
    const [loadingStage, setLoadingStage] = useState<"" | "vision" | "erase" | "assemble">("");
    const [loadingExisting, setLoadingExisting] = useState(false);
    const [applying, setApplying] = useState(false);
    const [exportingLayers, setExportingLayers] = useState(false);
    const [zipping, setZipping] = useState(false);
    const [channels, setChannels] = useState<SvgChannelInfo[]>([]);
    const [modelValue, setModelValue] = useState("");
    const [visionModel, setVisionModel] = useState("");
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const [localFonts, setLocalFonts] = useState<string[]>(() => cachedLocalFonts || []);
    const [loadingLocalFonts, setLoadingLocalFonts] = useState(false);

    const supportsLocalFonts =
        typeof window !== "undefined" && typeof (window as WindowWithLocalFonts).queryLocalFonts === "function";

    const handleLoadLocalFonts = useCallback(async () => {
        const query = (window as WindowWithLocalFonts).queryLocalFonts;
        if (typeof query !== "function" || loadingLocalFonts) return;
        setLoadingLocalFonts(true);
        try {
            const list = await query.call(window);
            const set = new Set<string>();
            for (const item of list || []) {
                const family = (item?.family || "").trim();
                if (family) set.add(family);
            }
            const sorted = Array.from(set).sort((a, b) => a.localeCompare(b, "zh-CN"));
            cachedLocalFonts = sorted;
            setLocalFonts(sorted);
            if (!sorted.length) {
                message.info(isEn ? "No local fonts found" : "未读取到本机字体");
            }
        } catch {
            message.warning(isEn ? "Font access denied or unavailable" : "未能读取本机字体，请检查浏览器权限");
        } finally {
            setLoadingLocalFonts(false);
        }
    }, [isEn, loadingLocalFonts, message]);

    const fontSelectOptions = useMemo(() => {
        const presets = VECTOR_FONT_OPTIONS.map((opt) => ({
            value: opt.value,
            searchText: `${opt.label} ${opt.labelEn}`.toLowerCase(),
            label: <span style={{ fontFamily: opt.value }}>{isEn ? opt.labelEn : opt.label}</span>,
        }));
        const groups = [{ label: isEn ? "Presets" : "预设字体", options: presets }];
        if (localFonts.length) {
            groups.push({
                label: isEn ? `Local fonts (${localFonts.length})` : `本机字体 (${localFonts.length})`,
                options: localFonts.map((family) => {
                    const cssValue = `'${family.replace(/'/g, "\\'")}', sans-serif`;
                    return {
                        value: cssValue,
                        searchText: family.toLowerCase(),
                        label: <span style={{ fontFamily: cssValue }}>{family}</span>,
                    };
                }),
            });
        }
        return groups;
    }, [isEn, localFonts]);

    const [history, setHistory] = useState<string[]>([]);
    const [historyIndex, setHistoryIndex] = useState(-1);
    const [layers, setLayers] = useState<LayerEntry[]>([]);
    const [selectedUid, setSelectedUid] = useState<string | null>(null);
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [zoom, setZoom] = useState(1);
    const [editingText, setEditingText] = useState<{ uid: string; value: string; box: SelectionBox } | null>(null);

    const stageRef = useRef<HTMLDivElement | null>(null);
    const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
    const svgHostRef = useRef<HTMLDivElement | null>(null);
    const [svgHostEl, setSvgHostEl] = useState<HTMLDivElement | null>(null);
    const svgElRef = useRef<SVGSVGElement | null>(null);
    const handleStageRef = useCallback((el: HTMLDivElement | null) => {
        stageRef.current = el;
        setStageEl(el);
    }, []);
    const handleSvgHostRef = useCallback((el: HTMLDivElement | null) => {
        svgHostRef.current = el;
        setSvgHostEl(el);
    }, []);
    const abortRef = useRef<AbortController | null>(null);
    const zoomAnchorRef = useRef<{
        ratioX: number;
        ratioY: number;
        cursorInStageX: number;
        cursorInStageY: number;
    } | null>(null);
    const dragRef = useRef<{
        kind: "move" | "scale";
        uid: string;
        pointerId: number;
        captured: boolean;
        moved: boolean;
        startX: number;
        startY: number;
        startTx: number;
        startTy: number;
        startScale: number;
        centerX: number;
        centerY: number;
        startDist: number;
        viewScaleX: number;
        viewScaleY: number;
    } | null>(null);

    const currentSvgXml = historyIndex >= 0 ? history[historyIndex] : "";

    const updateSelectionOverlay = useCallback((uid: string | null) => {
        const host = svgHostRef.current;
        const svg = svgElRef.current;
        if (!host || !svg || !uid) {
            setSelectionBox(null);
            return;
        }
        const el = svg.querySelector(`[data-rasgo-uid="${uid}"]`) as Element | null;
        if (!el || el.getAttribute("display") === "none") {
            setSelectionBox(null);
            return;
        }
        const hostRect = host.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        if (elRect.width <= 0 && elRect.height <= 0) {
            setSelectionBox(null);
            return;
        }
        setSelectionBox({
            left: elRect.left - hostRect.left,
            top: elRect.top - hostRect.top,
            width: elRect.width,
            height: elRect.height,
        });
    }, []);

    const mountSvg = useCallback((xml: string, targetHost?: HTMLDivElement | null) => {
        const host = targetHost ?? svgHostRef.current;
        if (!host) return;
        host.innerHTML = "";
        if (!xml) {
            svgElRef.current = null;
            setLayers([]);
            setSelectionBox(null);
            return;
        }
        try {
            const doc = new DOMParser().parseFromString(xml, "image/svg+xml");
            const parseErr = doc.querySelector("parsererror");
            const parsed = doc.documentElement;
            if (parseErr || !parsed || localTag(parsed) !== "svg") {
                svgElRef.current = null;
                setLayers([]);
                setSelectionBox(null);
                message.error(isEn ? "Failed to parse SVG document" : "SVG 解析失败");
                return;
            }
            const svg = document.importNode(parsed, true) as unknown as SVGSVGElement;
            svg.style.width = "100%";
            svg.style.height = "100%";
            svg.style.display = "block";
            svg.style.userSelect = "none";
            host.appendChild(svg);
            svgElRef.current = svg;
            setLayers(collectEditableLayers(svg, isEn));
        } catch (err) {
            svgElRef.current = null;
            setLayers([]);
            setSelectionBox(null);
            message.error(err instanceof Error ? err.message : isEn ? "Failed to render SVG" : "SVG 渲染失败");
        }
    }, [isEn, message]);

    const pushHistory = useCallback((xml: string, reset = false) => {
        const maxSnapshots = xml.length > 4_000_000 ? 5 : 30;
        if (reset) {
            setHistory([xml]);
            setHistoryIndex(0);
            return;
        }
        setHistory((prev) => {
            if (prev[historyIndex] === xml) return prev;
            const base = prev.slice(0, historyIndex + 1);
            const next = [...base, xml].slice(-maxSnapshots);
            setHistoryIndex(next.length - 1);
            return next;
        });
    }, [historyIndex]);

    const commitSvgMutation = useCallback((mutate: (svg: SVGSVGElement) => void) => {
        const svg = svgElRef.current;
        if (!svg) return;
        mutate(svg);
        const xml = serializeSvgElement(svg);
        setLayers(collectEditableLayers(svg, isEn));
        pushHistory(xml);
        requestAnimationFrame(() => updateSelectionOverlay(selectedUid));
    }, [isEn, pushHistory, selectedUid, updateSelectionOverlay]);

    useEffect(() => {
        if (!open) {
            abortRef.current?.abort();
            abortRef.current = null;
            svgElRef.current = null;
            setLayers([]);
            setEditingText(null);
            return;
        }
        setZoom(1);
        setSelectedUid(null);
        setSelectionBox(null);
        setEditingText(null);
        setPrompt("");
        setLoadingStage("");

        const prefs = readSmartToolPrefs("svgLayering");
        if (config) {
            const availableImage = canvasModelsByCapability(config, "image");
            const defaultImg = config.imageModel || config.model || availableImage[0] || "";
            setModelValue(resolvePreferredImageModel(prefs.model, availableImage, defaultImg));
            const availableText = canvasModelsByCapability(config, "text");
            const storedVision = readStoredLayerVisionModel();
            const preferredVision = storedVision && availableText.includes(storedVision)
                ? storedVision
                : config.textModel && availableText.includes(config.textModel)
                  ? config.textModel
                  : availableText[0] || "";
            setVisionModel(preferredVision);
        }
        if (prefs.resolution) {
            setResolution(prefs.resolution.toLowerCase());
        } else {
            setResolution("1k");
        }

        fetchToolsCapabilities()
            .then((cap) => {
                const list = cap?.svgLayering?.channels || [];
                setChannels(list);
                // 若用户尚未保存偏好模型，且当前存在原生 Gemini nano-banana-3 通道，则默认优先选中它
                if (!prefs.model && list.length > 0 && config) {
                    const availableImage = canvasModelsByCapability(config, "image");
                    const nativeOpt = availableImage.find((opt) => {
                        const optName = modelOptionName(opt).toLowerCase();
                        const optLabel = modelOptionLabel(config, opt).toLowerCase();
                        return list.some(
                            (ch) =>
                                optName === `${ch.model}（${ch.name}）`.toLowerCase() ||
                                optName === `${ch.model}（${ch.aliasId}）`.toLowerCase() ||
                                optName === `${ch.model}@${ch.id}`.toLowerCase() ||
                                optName === `${ch.model}@${ch.aliasId}`.toLowerCase() ||
                                (ch.label && optLabel === ch.label.toLowerCase()),
                        );
                    });
                    if (nativeOpt) setModelValue(nativeOpt);
                }
            })
            .catch(() => setChannels([]));

        if (creditsEnabled) {
            fetchPriceRules()
                .then((rules) => setPriceRules(Array.isArray(rules) ? rules : []))
                .catch(() => setPriceRules([]));
        }

        let cancelled = false;
        const loadController = new AbortController();
        if (existingSvgUrl) {
            setHistory([]);
            setHistoryIndex(-1);
            setLoadingExisting(true);
            setMode("edit");
            fetchSvgText(existingSvgUrl, loadController.signal)
                .then((raw) => {
                    if (cancelled) return;
                    const sanitized = clientSanitizeSvg(raw);
                    pushHistory(sanitized, true);
                })
                .catch((err) => {
                    if (cancelled || loadController.signal.aborted) return;
                    message.error(err instanceof Error ? err.message : isEn ? "Failed to load SVG" : "加载 SVG 失败");
                    setMode("generate");
                })
                .finally(() => {
                    if (!cancelled) setLoadingExisting(false);
                });
        } else {
            setLoadingExisting(false);
            setHistory([]);
            setHistoryIndex(-1);
            setMode("generate");
        }
        return () => {
            cancelled = true;
            loadController.abort();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, existingSvgUrl]);

    useEffect(() => {
        // 使用 callback ref (svgHostEl) 确保 AntD Modal Portal 重建或缓存秒回时，
        // 只要真实 DOM 容器挂载就立刻渲染 SVG；绝不把 selectedUid 放进依赖。
        if (!open || mode !== "edit" || loadingExisting || !currentSvgXml || !svgHostEl) return;
        mountSvg(currentSvgXml, svgHostEl);
    }, [open, mode, loadingExisting, currentSvgXml, svgHostEl, mountSvg]);

    useEffect(() => {
        if (!open || mode !== "edit" || loadingExisting) return;
        const id = requestAnimationFrame(() => updateSelectionOverlay(selectedUid));
        return () => cancelAnimationFrame(id);
    }, [open, mode, loadingExisting, selectedUid, updateSelectionOverlay]);

    useEffect(() => {
        if (!open || mode !== "edit" || loadingExisting || !stageEl) return;
        const measure = () => {
            const rect = stageEl.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                setStageSize({ width: rect.width, height: rect.height });
            }
        };
        measure();
        const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
        ro?.observe(stageEl);
        const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            const host = svgHostRef.current;
            const stageRect = stageEl.getBoundingClientRect();
            if (host) {
                const boxRect = host.getBoundingClientRect();
                zoomAnchorRef.current = {
                    ratioX: (event.clientX - boxRect.left) / Math.max(1, boxRect.width),
                    ratioY: (event.clientY - boxRect.top) / Math.max(1, boxRect.height),
                    cursorInStageX: event.clientX - stageRect.left,
                    cursorInStageY: event.clientY - stageRect.top,
                };
            }
            const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
            setZoom((z) => {
                const next = Math.max(0.3, Math.min(4.0, Math.round(z * factor * 100) / 100));
                if (next === z) zoomAnchorRef.current = null;
                return next;
            });
        };
        stageEl.addEventListener("wheel", onWheel, { passive: false });
        return () => {
            ro?.disconnect();
            stageEl.removeEventListener("wheel", onWheel);
        };
    }, [open, mode, loadingExisting, stageEl]);

    useLayoutEffect(() => {
        const anchor = zoomAnchorRef.current;
        if (!anchor || !stageEl || !svgHostEl) return;
        zoomAnchorRef.current = null;
        const stageRect = stageEl.getBoundingClientRect();
        const boxRect = svgHostEl.getBoundingClientRect();
        const pointNowX = boxRect.left + anchor.ratioX * boxRect.width - stageRect.left;
        const pointNowY = boxRect.top + anchor.ratioY * boxRect.height - stageRect.top;
        stageEl.scrollLeft += pointNowX - anchor.cursorInStageX;
        stageEl.scrollTop += pointNowY - anchor.cursorInStageY;
    }, [zoom, stageEl, svgHostEl]);

    const handleButtonZoom = useCallback((deltaFn: (z: number) => number) => {
        const stage = stageRef.current;
        const host = svgHostRef.current;
        if (stage && host) {
            const stageRect = stage.getBoundingClientRect();
            const boxRect = host.getBoundingClientRect();
            const cx = stageRect.left + stageRect.width / 2;
            const cy = stageRect.top + stageRect.height / 2;
            zoomAnchorRef.current = {
                ratioX: (cx - boxRect.left) / Math.max(1, boxRect.width),
                ratioY: (cy - boxRect.top) / Math.max(1, boxRect.height),
                cursorInStageX: stageRect.width / 2,
                cursorInStageY: stageRect.height / 2,
            };
        }
        setZoom((z) => {
            const next = deltaFn(z);
            if (next === z) zoomAnchorRef.current = null;
            return next;
        });
    }, []);

    useEffect(() => {
        if (mode !== "edit") return;
        const id = requestAnimationFrame(() => updateSelectionOverlay(selectedUid));
        return () => cancelAnimationFrame(id);
    }, [zoom, stageSize, mode, selectedUid, updateSelectionOverlay]);

    const handleUndo = useCallback(() => {
        if (historyIndex <= 0) return;
        setEditingText(null);
        setHistoryIndex((i) => Math.max(0, i - 1));
    }, [historyIndex]);

    const handleRedo = useCallback(() => {
        if (historyIndex >= history.length - 1) return;
        setEditingText(null);
        setHistoryIndex((i) => Math.min(history.length - 1, i + 1));
    }, [history.length, historyIndex]);

    const handleDeleteLayer = useCallback((uid: string) => {
        commitSvgMutation((svg) => {
            const el = svg.querySelector(`[data-rasgo-uid="${uid}"]`);
            if (el) el.remove();
        });
        if (selectedUid === uid) {
            setSelectedUid(null);
            setSelectionBox(null);
        }
    }, [commitSvgMutation, selectedUid]);

    useEffect(() => {
        if (!open || mode !== "edit") return;
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
                return;
            }
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
                event.preventDefault();
                if (event.shiftKey) handleRedo();
                else handleUndo();
                return;
            }
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "y") {
                event.preventDefault();
                handleRedo();
                return;
            }
            if (!selectedUid) return;
            if (event.key === "Delete" || event.key === "Backspace") {
                event.preventDefault();
                handleDeleteLayer(selectedUid);
                return;
            }
            const step = event.shiftKey ? 10 : 2;
            const deltaMap: Record<string, [number, number]> = {
                ArrowLeft: [-step, 0],
                ArrowRight: [step, 0],
                ArrowUp: [0, -step],
                ArrowDown: [0, step],
            };
            const delta = deltaMap[event.key];
            if (delta) {
                event.preventDefault();
                commitSvgMutation((svg) => {
                    const el = svg.querySelector(`[data-rasgo-uid="${selectedUid}"]`) as SVGGraphicsElement | null;
                    if (!el) return;
                    const t = readLayerTransform(el);
                    applyCenterTransform(el, { tx: t.tx + delta[0], ty: t.ty + delta[1] });
                });
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, mode, selectedUid, handleUndo, handleRedo, handleDeleteLayer, commitSvgMutation]);

    useEffect(() => {
        if (!editingText || !svgElRef.current) return;
        const el = svgElRef.current.querySelector(`[data-rasgo-uid="${editingText.uid}"]`) as SVGGraphicsElement | null;
        if (!el) return;
        const prevVis = el.getAttribute("visibility");
        el.setAttribute("visibility", "hidden");
        return () => {
            if (prevVis === null) el.removeAttribute("visibility");
            else el.setAttribute("visibility", prevVis);
        };
    }, [editingText]);

    const effectiveModel = modelValue || config?.imageModel || config?.model || "";
    const textModelOptions = useMemo(() => (config ? canvasModelsByCapability(config, "text") : []), [config]);
    const effectiveVisionModel =
        visionModel && textModelOptions.includes(visionModel)
            ? visionModel
            : config?.textModel && textModelOptions.includes(config.textModel)
              ? config.textModel
              : textModelOptions[0] || "";
    const matchedNativeChannel = useMemo(() => {
        if (!channels.length || !effectiveModel) return null;
        const optName = modelOptionName(effectiveModel).toLowerCase();
        const optNameFull = optName.replace(/\(([^)]+)\)$/, "（$1）");
        const optLabel = config ? modelOptionLabel(config, effectiveModel).toLowerCase() : "";
        return (
            channels.find(
                (ch) =>
                    optNameFull === `${ch.model}（${ch.name}）`.toLowerCase() ||
                    optNameFull === `${ch.model}（${ch.aliasId}）`.toLowerCase() ||
                    optName === `${ch.model}@${ch.id}`.toLowerCase() ||
                    optName === `${ch.model}@${ch.aliasId}`.toLowerCase() ||
                    optName === `${ch.model} (${ch.name})`.toLowerCase() ||
                    Boolean(ch.label && optLabel === ch.label.toLowerCase()),
            ) || null
        );
    }, [channels, config, effectiveModel]);
    const isNativeSvgModel = Boolean(matchedNativeChannel);
    const channelLabel = useMemo(() => {
        if (!effectiveModel || !config) return "";
        const base = modelOptionLabel(config, effectiveModel);
        if (matchedNativeChannel?.name) return `${matchedNativeChannel.name} · ${base}`;
        const rawName = modelOptionName(effectiveModel);
        const match = rawName.match(/[（(]([^）)]+)[）)]\s*$/);
        if (match && match[1]) return `${match[1]} · ${base}`;
        return base;
    }, [config, effectiveModel, matchedNativeChannel]);
    const activeResolution = config
        ? effectiveImageResolution(config, effectiveModel, resolution)
        : resolution === "8k"
          ? "4k"
          : resolution;
    const resolutionItems = getImageModelResolutionOptions(config, effectiveModel);

    const imagePoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveModel) return null;
        const pricingRes = activeResolution === "auto" ? undefined : activeResolution;
        return estimatePoints(priceRules, effectiveModel, pricingRes);
    }, [creditsEnabled, priceRules, effectiveModel, activeResolution]);
    const visionPoints = useMemo(() => {
        if (isNativeSvgModel || !creditsEnabled || !priceRules.length || !effectiveVisionModel) return 0;
        return estimateTextPoints(priceRules, effectiveVisionModel);
    }, [isNativeSvgModel, creditsEnabled, priceRules, effectiveVisionModel]);
    const totalPoints = imagePoints === null ? null : imagePoints + visionPoints;
    const creditsInsufficient = creditsEnabled && totalPoints !== null && totalPoints > 0 && creditsBalance < totalPoints;

    const handleRequestClose = () => {
        if (mode === "edit" && historyIndex > 0) {
            modal.confirm({
                title: isEn ? "Discard unsaved edits?" : "放弃未保存的编辑？",
                content: isEn ? "Your edits inside the vector editor have not been applied yet." : "当前矢量编辑修改尚未保存，关闭后将丢失。",
                okText: isEn ? "Discard" : "关闭并放弃",
                cancelText: isEn ? "Continue editing" : "继续编辑",
                okButtonProps: { danger: true },
                centered: true,
                onOk: onClose,
            });
            return;
        }
        onClose();
    };

    const handleGenerate = async () => {
        if (loading || creditsInsufficient) return;
        if (!effectiveModel) {
            onMissingConfig?.();
            return;
        }
        if (onStartGenerate) {
            if (!(isNativeSvgModel && matchedNativeChannel)) {
                if (!config || !effectiveVisionModel) {
                    message.warning(isEn ? "Non-native models require a text/vision LLM to detect text" : "非原生模型需要配合文本（视觉）模型识别文字，请先配置文本模型");
                    return;
                }
            }
            onStartGenerate({
                isNative: Boolean(isNativeSvgModel && matchedNativeChannel),
                nativeChannel: matchedNativeChannel,
                effectiveModel,
                effectiveVisionModel,
                resolution: activeResolution,
                prompt: prompt.trim(),
                nodeTitle,
            });
            return;
        }
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        setLoading(true);
        setLoadingStage("");
        try {
            if (isNativeSvgModel && matchedNativeChannel) {
                const resUpper = (activeResolution === "auto" ? "1K" : activeResolution.toUpperCase()) as SvgLayeringResolution;
                const nativeModelRef = `${matchedNativeChannel.model}（${matchedNativeChannel.name}）`;
                const res = await requestSvgLayering(
                    {
                        image: dataUrl,
                        prompt: prompt.trim() || undefined,
                        model: nativeModelRef,
                        resolution: resUpper,
                        size: "auto",
                        name: nodeTitle || "layered",
                    },
                    controller.signal,
                );
                const rawXml = await fetchSvgText(res.svgUrl, controller.signal);
                const sanitized = clientSanitizeSvg(rawXml);
                pushHistory(sanitized, true);
                onSvgGenerated?.({ svgUrl: res.svgUrl, svgStorageKey: res.svgStorageKey });
            } else {
                if (!config || !effectiveVisionModel) {
                    message.warning(isEn ? "Non-native models require a text/vision LLM to detect text" : "非原生模型需要配合文本（视觉）模型识别文字，请先配置文本模型");
                    return;
                }
                const nonNative = await generateNonNativeLayeredSvg({
                    config,
                    imageUrl: dataUrl,
                    imageModel: effectiveModel,
                    visionModel: effectiveVisionModel,
                    resolution: activeResolution,
                    userHint: prompt.trim() || undefined,
                    signal: controller.signal,
                    onStage: (stage) => setLoadingStage(stage),
                });
                const saved = await saveEditedSvg({ svgText: nonNative.svgText, name: nodeTitle || "layered" }, controller.signal);
                const rawXml = await fetchSvgText(saved.svgUrl, controller.signal);
                const sanitized = clientSanitizeSvg(rawXml);
                pushHistory(sanitized, true);
                onSvgGenerated?.({ svgUrl: saved.svgUrl, svgStorageKey: saved.svgStorageKey });
                if (nonNative.textCount === 0) {
                    message.info(isEn ? "No editable text detected; imported base image" : "未检测到可编辑文字，已导入底图");
                }
            }
            setSelectedUid(null);
            setSelectionBox(null);
            setMode("edit");
        } catch (error) {
            if ((error as { name?: string })?.name === "CanceledError" || controller.signal.aborted) return;
            message.error(error instanceof Error ? error.message : isEn ? "Vector generation failed" : "矢量生成失败");
        } finally {
            setLoading(false);
            setLoadingStage("");
        }
    };

    const handleApply = async () => {
        const svg = svgElRef.current;
        if (!svg || applying) return;
        setApplying(true);
        try {
            const serialized = serializeSvgElement(svg);
            const [{ pngDataUrl, width, height }, saved] = await Promise.all([
                rasterizeSvgToPng(svg),
                saveEditedSvg({ svgText: serialized, name: nodeTitle || "svg-edited" }),
            ]);
            await onApply({
                pngDataUrl,
                width,
                height,
                svgUrl: saved.svgUrl,
                svgStorageKey: saved.svgStorageKey,
            });
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "合成失败");
        } finally {
            setApplying(false);
        }
    };

    const collectVisibleRasterLayers = async (svg: SVGSVGElement): Promise<SvgExportedLayer[]> => {
        const visible = layers.filter((l) => l.visible);
        if (!visible.length) throw new Error("没有可导出的可见图层");
        const exported: SvgExportedLayer[] = [];
        for (let i = 0; i < visible.length; i += 1) {
            const layer = visible[i];
            const rendered = await rasterizeSingleLayerToPng(svg, layer.uid);
            exported.push({
                index: i + 1,
                label: layer.label,
                pngDataUrl: rendered.pngDataUrl,
                width: rendered.width,
                height: rendered.height,
                isBackground: i === 0 && layer.isImage,
            });
        }
        return exported;
    };

    const handleExportLayers = async () => {
        const svg = svgElRef.current;
        if (!svg || !onExportLayers || exportingLayers) return;
        setExportingLayers(true);
        try {
            const exported = await collectVisibleRasterLayers(svg);
            await onExportLayers(exported);
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "拆层导出失败");
        } finally {
            setExportingLayers(false);
        }
    };

    const handleDownloadZip = async () => {
        const svg = svgElRef.current;
        if (!svg || zipping) return;
        setZipping(true);
        try {
            const zip = new JSZip();
            const serialized = serializeSvgElement(svg);
            zip.file("source.svg", serialized);
            const composite = await rasterizeSvgToPng(svg);
            zip.file("composite.png", await dataUrlToUint8Array(composite.pngDataUrl));
            const exported = await collectVisibleRasterLayers(svg);
            const folder = zip.folder("layers");
            for (const layer of exported) {
                const fileName = `${String(layer.index).padStart(2, "0")}-${safeFileSegment(layer.label)}.png`;
                folder?.file(fileName, await dataUrlToUint8Array(layer.pngDataUrl));
            }
            const blob = await zip.generateAsync({ type: "blob" });
            saveAs(blob, `${safeFileSegment(nodeTitle || "svg-layers")}.zip`);
            message.success(`已打包 ${exported.length} 个图层`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "打包下载失败");
        } finally {
            setZipping(false);
        }
    };

    const handleAddText = () => {
        const newUid = `t-${Date.now().toString(36)}`;
        commitSvgMutation((svg) => {
            const dims = getSvgDims(svg);
            const t = document.createElementNS(SVG_NS, "text");
            t.setAttribute("data-rasgo-uid", newUid);
            t.setAttribute("x", String(Math.round(dims.width * 0.5)));
            t.setAttribute("y", String(Math.round(dims.height * 0.5)));
            t.setAttribute("text-anchor", "middle");
            t.setAttribute("font-size", String(Math.round(Math.min(dims.width, dims.height) * 0.075)));
            t.setAttribute("font-weight", "700");
            t.setAttribute("font-family", "'PingFang SC', 'Microsoft YaHei', sans-serif");
            t.setAttribute("fill", "#ffffff");
            t.textContent = "双击编辑";
            svg.appendChild(t);
        });
        setSelectedUid(newUid);
    };

    const handleReorder = (uid: string, direction: "up" | "down") => {
        commitSvgMutation((svg) => {
            const el = svg.querySelector(`[data-rasgo-uid="${uid}"]`);
            if (!el || !el.parentNode) return;
            const parent = el.parentNode;
            if (direction === "up") {
                const next = el.nextElementSibling;
                if (next) parent.insertBefore(next, el);
            } else {
                const prev = el.previousElementSibling;
                if (prev && !IGNORED_TAGS.has(localTag(prev))) parent.insertBefore(el, prev);
            }
        });
    };

    const handleToggleVisible = (uid: string, currentlyVisible: boolean) => {
        commitSvgMutation((svg) => {
            const el = svg.querySelector(`[data-rasgo-uid="${uid}"]`) as HTMLElement | null;
            if (!el) return;
            if (currentlyVisible) {
                el.setAttribute("display", "none");
                el.style.display = "none";
            } else {
                el.removeAttribute("display");
                el.style.display = "";
            }
        });
    };

    const selectedLayer = useMemo(
        () => layers.find((l) => l.uid === selectedUid) || null,
        [layers, selectedUid],
    );

    const resolveClickedUid = (target: EventTarget | null): string | null => {
        let cur = target as Element | null;
        const svg = svgElRef.current;
        if (!svg) return null;
        const editableSet = new Set(layers.map((l) => l.uid));
        while (cur && cur !== svg) {
            const uid = cur.getAttribute?.("data-rasgo-uid");
            if (uid && editableSet.has(uid)) return uid;
            cur = cur.parentElement;
        }
        return null;
    };

    const handleSvgPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || mode !== "edit") return;
        const uid = resolveClickedUid(event.target);
        setSelectedUid(uid);
        setEditingText(null);
        if (!uid) {
            setSelectionBox(null);
            return;
        }
        const svg = svgElRef.current;
        const el = svg?.querySelector(`[data-rasgo-uid="${uid}"]`) as SVGGraphicsElement | null;
        if (!svg || !el) return;
        const rect = svg.getBoundingClientRect();
        const dims = getSvgDims(svg);
        const t = readLayerTransform(el);
        dragRef.current = {
            kind: "move",
            uid,
            pointerId: event.pointerId,
            captured: false,
            moved: false,
            startX: event.clientX,
            startY: event.clientY,
            startTx: t.tx,
            startTy: t.ty,
            startScale: t.scale,
            centerX: 0,
            centerY: 0,
            startDist: 1,
            viewScaleX: dims.width / Math.max(1, rect.width),
            viewScaleY: dims.height / Math.max(1, rect.height),
        };
    };

    const handleScaleHandleDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        event.stopPropagation();
        if (!selectedUid || !selectionBox || !svgHostRef.current || !svgElRef.current) return;
        const hostRect = svgHostRef.current.getBoundingClientRect();
        const cx = hostRect.left + selectionBox.left + selectionBox.width / 2;
        const cy = hostRect.top + selectionBox.top + selectionBox.height / 2;
        const startDist = Math.max(12, Math.hypot(event.clientX - cx, event.clientY - cy));
        const el = svgElRef.current.querySelector(`[data-rasgo-uid="${selectedUid}"]`) as SVGGraphicsElement | null;
        if (!el) return;
        const t = readLayerTransform(el);
        dragRef.current = {
            kind: "scale",
            uid: selectedUid,
            pointerId: event.pointerId,
            captured: true,
            moved: false,
            startX: event.clientX,
            startY: event.clientY,
            startTx: t.tx,
            startTy: t.ty,
            startScale: t.scale,
            centerX: cx,
            centerY: cy,
            startDist,
            viewScaleX: 1,
            viewScaleY: 1,
        };
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    };

    const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        const svg = svgElRef.current;
        if (!drag || !svg) return;
        if (!drag.moved) {
            const distMoved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
            if (distMoved < 3) return;
            drag.moved = true;
            if (!drag.captured && svgHostRef.current) {
                try {
                    svgHostRef.current.setPointerCapture(drag.pointerId);
                    drag.captured = true;
                } catch {
                    /* ignore */
                }
            }
        }
        const el = svg.querySelector(`[data-rasgo-uid="${drag.uid}"]`) as SVGGraphicsElement | null;
        if (!el) return;
        if (drag.kind === "move") {
            const dx = (event.clientX - drag.startX) * drag.viewScaleX;
            const dy = (event.clientY - drag.startY) * drag.viewScaleY;
            applyCenterTransform(el, { tx: drag.startTx + dx, ty: drag.startTy + dy });
        } else {
            const dist = Math.max(12, Math.hypot(event.clientX - drag.centerX, event.clientY - drag.centerY));
            const nextScale = Math.max(0.15, Math.min(4, drag.startScale * (dist / drag.startDist)));
            applyCenterTransform(el, { scale: nextScale });
        }
        updateSelectionOverlay(drag.uid);
    };

    const handlePointerUp = () => {
        const drag = dragRef.current;
        dragRef.current = null;
        if (!drag || !drag.moved || !svgElRef.current) return;
        const xml = serializeSvgElement(svgElRef.current);
        setLayers(collectEditableLayers(svgElRef.current, isEn));
        pushHistory(xml);
    };

    const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
        const svg = svgElRef.current;
        const host = svgHostRef.current;
        if (!svg || !host) return;
        const findTextEl = (start: Element | null): Element | null => {
            let cur = start;
            while (cur && cur !== svg) {
                if (localTag(cur) === "text" && cur.getAttribute("data-rasgo-uid")) return cur;
                cur = cur.parentElement;
            }
            return null;
        };
        let targetEl = findTextEl(event.target as Element | null);
        if (!targetEl && typeof document.elementsFromPoint === "function") {
            for (const candidate of document.elementsFromPoint(event.clientX, event.clientY)) {
                const found = findTextEl(candidate);
                if (found) {
                    targetEl = found;
                    break;
                }
            }
        }
        if (!targetEl) return;
        const uid = targetEl.getAttribute("data-rasgo-uid")!;
        const hostRect = host.getBoundingClientRect();
        const elRect = targetEl.getBoundingClientRect();
        setSelectedUid(uid);
        setEditingText({
            uid,
            value: (targetEl.textContent || "").trim(),
            box: {
                left: Math.max(0, elRect.left - hostRect.left),
                top: Math.max(0, elRect.top - hostRect.top),
                width: Math.max(140, elRect.width + 28),
                height: Math.max(34, elRect.height + 8),
            },
        });
    };

    const commitInlineText = () => {
        if (!editingText) return;
        const { uid, value } = editingText;
        setEditingText(null);
        commitSvgMutation((svg) => {
            const el = svg.querySelector(`[data-rasgo-uid="${uid}"]`);
            if (el) el.textContent = value;
        });
    };

    const borderColor = p.divider;
    const modalBg = isDark ? "#101114" : "#ffffff";
    const panelBg = isDark ? "#15161a" : "#fafafa";
    const rowBgActive = isDark ? "rgba(255,255,255,0.095)" : "rgba(0,0,0,0.065)";
    const iconBtnHoverBg = p.hoverBg;
    const primaryBtnStyle: CSSProperties = {
        background: isDark ? "#f3f4f6" : "#171717",
        color: isDark ? "#15161a" : "#fafafa",
        borderColor: isDark ? "#f3f4f6" : "#171717",
        borderRadius: 7,
    };
    const svgDims = useMemo(() => parseSvgDimsFromXml(currentSvgXml), [currentSvgXml]);
    const canvasBoxStyle = useMemo<CSSProperties>(() => {
        const availW = Math.max(200, stageSize.width - 48);
        const availH = Math.max(200, stageSize.height - 48);
        const ratio = svgDims.width / Math.max(1, svgDims.height);
        let fitW = availW;
        let fitH = fitW / ratio;
        if (fitH > availH) {
            fitH = availH;
            fitW = fitH * ratio;
        }
        return {
            width: Math.max(64, Math.round(fitW * zoom)),
            height: Math.max(64, Math.round(fitH * zoom)),
            flexShrink: 0,
            margin: "auto",
            boxShadow: isDark ? "0 12px 32px rgba(0,0,0,0.45)" : "0 8px 24px rgba(0,0,0,0.12)",
        };
    }, [svgDims.width, svgDims.height, stageSize.width, stageSize.height, zoom, isDark]);

    return (
        <Modal
            open={open}
            onCancel={handleRequestClose}
            keyboard={!editingText}
            footer={null}
            closable={false}
            centered
            width={1040}
            destroyOnHidden
            styles={{
                container: { padding: 0, overflow: "hidden", background: modalBg, border: `1px solid ${borderColor}`, borderRadius: 10 },
                body: { padding: 0 },
            }}
        >
            <div className="flex h-[620px] max-h-[88vh] flex-col" style={{ color: p.text }}>
                {/* 顶栏 */}
                <div
                    className="flex h-12 shrink-0 items-center justify-between px-4"
                    style={{ borderBottom: `1px solid ${borderColor}` }}
                >
                    <div className="flex items-center gap-2.5">
                        <FileCode2 className="size-4" style={{ color: p.text }} />
                        <span className="text-sm font-semibold">{isEn ? "Vector edit" : "矢量编辑"}</span>
                        {channelLabel ? (
                            <span
                                className="rounded-[6px] px-2 py-0.5 text-[11px] font-medium"
                                style={{
                                    background: p.trackBg,
                                    color: p.muted,
                                }}
                            >
                                {channelLabel}
                            </span>
                        ) : null}
                    </div>

                    {mode === "edit" ? (
                        <div className="flex items-center gap-1">
                            <Tooltip title="撤销">
                                <Button size="small" type="text" icon={<Undo2 className="size-3.5" />} disabled={historyIndex <= 0} onClick={handleUndo} />
                            </Tooltip>
                            <Tooltip title="重做">
                                <Button size="small" type="text" icon={<Redo2 className="size-3.5" />} disabled={historyIndex >= history.length - 1} onClick={handleRedo} />
                            </Tooltip>
                            <div className="mx-1 h-4 w-px" style={{ background: borderColor }} />
                            <Tooltip title="缩小预览">
                                <Button size="small" type="text" icon={<ZoomOut className="size-3.5" />} onClick={() => handleButtonZoom((z) => Math.max(0.3, Math.round((z / 1.15) * 100) / 100))} />
                            </Tooltip>
                            <Tooltip title={isEn ? "Reset zoom" : "重置缩放"}>
                                <button
                                    type="button"
                                    className="w-11 cursor-pointer rounded-[5px] py-0.5 text-center text-xs tabular-nums"
                                    style={{ color: p.muted }}
                                    onClick={() => {
                                        zoomAnchorRef.current = null;
                                        setZoom(1);
                                        if (stageRef.current) {
                                            stageRef.current.scrollLeft = 0;
                                            stageRef.current.scrollTop = 0;
                                        }
                                    }}
                                >
                                    {Math.round(zoom * 100)}%
                                </button>
                            </Tooltip>
                            <Tooltip title="放大预览">
                                <Button size="small" type="text" icon={<ZoomIn className="size-3.5" />} onClick={() => handleButtonZoom((z) => Math.min(4.0, Math.round((z * 1.15) * 100) / 100))} />
                            </Tooltip>
                            <div className="mx-1 h-4 w-px" style={{ background: borderColor }} />
                            <Tooltip title="重新分层">
                                <Button size="small" type="text" icon={<RefreshCw className="size-3.5" />} onClick={() => setMode("generate")} />
                            </Tooltip>
                        </div>
                    ) : <div />}

                    <Button size="small" type="text" icon={<X className="size-4" />} onClick={handleRequestClose} />
                </div>

                {/* 主体 */}
                <div className="flex min-h-0 flex-1">
                    {/* 左侧舞台 */}
                    <div
                        ref={handleStageRef}
                        className="relative flex min-w-0 flex-1 overflow-auto p-6"
                        style={isDark ? CHECKER_DARK : CHECKER_LIGHT}
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerUp}
                        onPointerCancel={handlePointerUp}
                    >
                        {mode === "generate" ? (
                            <div className="m-auto flex h-full w-full items-center justify-center">
                                <img
                                    src={dataUrl}
                                    alt=""
                                    className="max-h-full max-w-full rounded-[8px] object-contain"
                                    draggable={false}
                                />
                            </div>
                        ) : loadingExisting ? (
                            <div className="m-auto flex items-center gap-2 text-sm" style={{ color: p.muted }}>
                                <LoaderCircle className="size-4 animate-spin" />
                                <span>{isEn ? "Loading layers…" : "加载图层…"}</span>
                            </div>
                        ) : (
                            <div
                                className="relative"
                                style={canvasBoxStyle}
                            >
                                <div
                                    ref={handleSvgHostRef}
                                    className="h-full w-full cursor-pointer"
                                    onPointerDown={handleSvgPointerDown}
                                    onDoubleClick={handleDoubleClick}
                                />
                                {selectionBox && !editingText ? (
                                    <div
                                        className="pointer-events-none absolute"
                                        style={{
                                            left: selectionBox.left,
                                            top: selectionBox.top,
                                            width: selectionBox.width,
                                            height: selectionBox.height,
                                            border: `1.5px solid ${isDark ? "#eceef2" : "#171717"}`,
                                            boxShadow: isDark ? "0 0 0 1px rgba(0,0,0,0.55)" : "0 0 0 1px rgba(255,255,255,0.75)",
                                        }}
                                    >
                                        {(
                                            [
                                                "-left-1.5 -top-1.5 cursor-nwse-resize",
                                                "-right-1.5 -top-1.5 cursor-nesw-resize",
                                                "-left-1.5 -bottom-1.5 cursor-nesw-resize",
                                                "-right-1.5 -bottom-1.5 cursor-nwse-resize",
                                            ] as const
                                        ).map((posClass) => (
                                            <div
                                                key={posClass}
                                                className={`pointer-events-auto absolute size-3 rounded-full ${posClass}`}
                                                style={{
                                                    background: isDark ? "#15161a" : "#fafafa",
                                                    border: `2px solid ${isDark ? "#eceef2" : "#171717"}`,
                                                }}
                                                onPointerDown={handleScaleHandleDown}
                                            />
                                        ))}
                                    </div>
                                ) : null}
                                {editingText ? (
                                    <input
                                        autoFocus
                                        value={editingText.value}
                                        onChange={(e) => setEditingText((prev) => (prev ? { ...prev, value: e.target.value } : null))}
                                        onBlur={commitInlineText}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                                e.stopPropagation();
                                                commitInlineText();
                                            }
                                            if (e.key === "Escape") {
                                                e.stopPropagation();
                                                e.preventDefault();
                                                setEditingText(null);
                                            }
                                        }}
                                        className="absolute rounded-[6px] px-1.5 text-sm outline-none"
                                        style={{
                                            left: editingText.box.left,
                                            top: editingText.box.top,
                                            width: editingText.box.width,
                                            minHeight: editingText.box.height,
                                            background: isDark ? "#18191e" : "#ffffff",
                                            color: p.text,
                                            border: `1.5px solid ${isDark ? "#eceef2" : "#171717"}`,
                                        }}
                                    />
                                ) : null}
                            </div>
                        )}
                    </div>

                    {/* 右侧工作台 */}
                    <div
                        className="flex w-[300px] shrink-0 flex-col overflow-hidden"
                        style={{ background: panelBg, borderLeft: `1px solid ${borderColor}` }}
                    >
                        {mode === "generate" ? (
                            <div className="flex flex-1 flex-col gap-4 p-4">
                                <SettingsSection title="模型">
                                    {config ? (
                                        <ModelPicker
                                            modelScope="builtin"
                                            config={config}
                                            value={effectiveModel}
                                            onChange={(next) => {
                                                setModelValue(next);
                                                writeSmartToolPrefs("svgLayering", { model: next });
                                            }}
                                            capability="image"
                                            onMissingConfig={onMissingConfig}
                                            fullWidth
                                        />
                                    ) : (
                                        <Select size="middle" className="w-full" disabled placeholder="未配置模型" />
                                    )}
                                </SettingsSection>

                                {!isNativeSvgModel ? (
                                    <SettingsSection title="识图模型">
                                        <Select
                                            size="middle"
                                            className="w-full"
                                            value={effectiveVisionModel || undefined}
                                            disabled={!textModelOptions.length}
                                            placeholder="配置文本模型"
                                            labelRender={({ value }) => (config ? modelOptionLabel(config, String(value || "")) : String(value || ""))}
                                            options={textModelOptions.map((value) => ({
                                                value,
                                                label: config ? modelOptionLabel(config, value) : value,
                                            }))}
                                            onChange={(value) => {
                                                setVisionModel(value);
                                                saveStoredLayerVisionModel(value);
                                            }}
                                        />
                                    </SettingsSection>
                                ) : null}

                                {resolutionItems && resolutionItems.length > 0 ? (
                                    <SettingsSection title="分辨率">
                                        <SettingsSegmented
                                            value={activeResolution}
                                            items={resolutionItems.map((item) => ({ label: item.label, key: item.value }))}
                                            onChange={(next) => {
                                                setResolution(next);
                                                writeSmartToolPrefs("svgLayering", { resolution: next });
                                            }}
                                        />
                                    </SettingsSection>
                                ) : null}

                                <SettingsSection title="调整意图">
                                    <Input.TextArea
                                        value={prompt}
                                        onChange={(e) => setPrompt(e.target.value)}
                                        placeholder="可选，留空自动分层"
                                        autoSize={{ minRows: 2, maxRows: 4 }}
                                        style={{
                                            fontSize: 12,
                                            borderRadius: 7,
                                            background: p.trackBg,
                                            borderColor: p.inputBorder,
                                            color: p.text,
                                        }}
                                    />
                                </SettingsSection>

                                <div className="mt-auto flex items-center justify-end gap-3">
                                    {creditsEnabled && totalPoints !== null ? (
                                        <Tooltip
                                            placement="top"
                                            title={
                                                creditsInsufficient
                                                    ? `积分不足：本次需 ${totalPoints}，可用 ${creditsBalance}`
                                                    : totalPoints === 0
                                                      ? "当前档位暂未配置定价"
                                                      : visionPoints > 0 && imagePoints !== null
                                                        ? `生图 ${imagePoints} + 识图 ${visionPoints} = ${totalPoints} 积分`
                                                        : `预计消耗 ${totalPoints} 积分`
                                            }
                                        >
                                            <span
                                                className="inline-flex cursor-default items-center gap-1 text-xs font-medium tabular-nums"
                                                style={{
                                                    color: creditsInsufficient
                                                        ? "#dc2626"
                                                        : totalPoints === 0
                                                          ? p.faint
                                                          : p.muted,
                                                }}
                                            >
                                                <CreditSymbol className="text-[12px] leading-none" />
                                                <span>{totalPoints}</span>
                                            </span>
                                        </Tooltip>
                                    ) : null}
                                    <Button
                                        type="primary"
                                        style={loading || !effectiveModel || creditsInsufficient ? { borderRadius: 7 } : primaryBtnStyle}
                                        icon={loading ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
                                        disabled={loading || !effectiveModel || creditsInsufficient}
                                        onClick={() => void handleGenerate()}
                                    >
                                        {loading
                                            ? loadingStage === "vision"
                                                ? "识别文字…"
                                                : loadingStage === "erase"
                                                  ? "擦除文字…"
                                                  : loadingStage === "assemble"
                                                    ? "组装图层…"
                                                    : "分层中…"
                                            : isEn
                                              ? "Generate vector"
                                              : "生成矢量图"}
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <div className="flex min-h-0 flex-1 flex-col">
                                {/* 图层列表 */}
                                <div className="flex items-center justify-between px-3 py-2.5" style={{ borderBottom: `1px solid ${borderColor}` }}>
                                    <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: p.rowLabel }}>
                                        <Layers className="size-3.5" style={{ color: p.muted }} />
                                        <span>图层</span>
                                        <span className="tabular-nums" style={{ color: p.faint }}>{layers.length}</span>
                                    </div>
                                    <Tooltip title="新增文字" placement="left">
                                        <Button size="small" type="text" icon={<Plus className="size-3.5" />} onClick={handleAddText} />
                                    </Tooltip>
                                </div>

                                <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
                                    {[...layers].reverse().map((layer, revIdx) => {
                                        const isActive = layer.uid === selectedUid;
                                        const canMoveUp = revIdx > 0;
                                        const canMoveDown = revIdx < layers.length - 1;
                                        const Icon = layer.isText ? Type : layer.isImage ? ImageIcon : layer.isShape ? Shapes : Layers;
                                        return (
                                            <div
                                                key={layer.uid}
                                                className="group flex items-center gap-1.5 rounded-[7px] px-2 py-1.5 text-xs transition-colors"
                                                style={{
                                                    background: isActive ? rowBgActive : "transparent",
                                                    color: p.rowLabel,
                                                    opacity: layer.visible ? 1 : 0.42,
                                                    cursor: "pointer",
                                                }}
                                                onClick={() => {
                                                    setSelectedUid(layer.uid);
                                                    setEditingText(null);
                                                }}
                                            >
                                                <Icon className="size-3.5 shrink-0" style={{ color: p.muted }} />
                                                <span className="min-w-0 flex-1 truncate">{layer.label}</span>
                                                <div className={`flex items-center gap-0.5 ${isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}>
                                                    <button
                                                        type="button"
                                                        disabled={!canMoveUp}
                                                        className="rounded-[5px] p-0.5 disabled:opacity-25"
                                                        style={{ color: p.muted }}
                                                        onMouseEnter={(e) => { if (canMoveUp) e.currentTarget.style.background = iconBtnHoverBg; }}
                                                        onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            handleReorder(layer.uid, "up");
                                                        }}
                                                    >
                                                        <ArrowUp className="size-3" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={!canMoveDown}
                                                        className="rounded-[5px] p-0.5 disabled:opacity-25"
                                                        style={{ color: p.muted }}
                                                        onMouseEnter={(e) => { if (canMoveDown) e.currentTarget.style.background = iconBtnHoverBg; }}
                                                        onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            handleReorder(layer.uid, "down");
                                                        }}
                                                    >
                                                        <ArrowDown className="size-3" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="rounded-[5px] p-0.5"
                                                        style={{ color: p.muted }}
                                                        onMouseEnter={(e) => { e.currentTarget.style.background = iconBtnHoverBg; }}
                                                        onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            handleToggleVisible(layer.uid, layer.visible);
                                                        }}
                                                    >
                                                        {layer.visible ? <Eye className="size-3" /> : <EyeOff className="size-3" />}
                                                    </button>
                                                    <Popconfirm
                                                        title="删除该图层？"
                                                        okText="删除"
                                                        cancelText="取消"
                                                        placement="left"
                                                        okButtonProps={{ danger: true, size: "small" }}
                                                        cancelButtonProps={{ size: "small" }}
                                                        onConfirm={(e) => {
                                                            e?.stopPropagation();
                                                            handleDeleteLayer(layer.uid);
                                                        }}
                                                        onCancel={(e) => e?.stopPropagation()}
                                                    >
                                                        <button
                                                            type="button"
                                                            className="rounded-[5px] p-0.5"
                                                            style={{ color: isDark ? "#fca5a5" : "#dc2626" }}
                                                            onMouseEnter={(e) => { e.currentTarget.style.background = isDark ? "rgba(239,68,68,0.16)" : "rgba(220,38,38,0.10)"; }}
                                                            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                                                            onClick={(e) => e.stopPropagation()}
                                                        >
                                                            <Trash2 className="size-3" />
                                                        </button>
                                                    </Popconfirm>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>

                                {/* 选中图层属性 */}
                                {selectedLayer ? (
                                    <div className="shrink-0 space-y-3 p-3" style={{ borderTop: `1px solid ${borderColor}` }}>
                                        <div className="flex items-center justify-between">
                                            <span className="truncate text-xs font-semibold" style={{ color: p.rowLabel }}>{selectedLayer.label}</span>
                                            <Tooltip title="重置变换">
                                                <Button
                                                    size="small"
                                                    type="text"
                                                    icon={<RotateCcw className="size-3" />}
                                                    onClick={() =>
                                                        commitSvgMutation((svg) => {
                                                            const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`) as SVGGraphicsElement | null;
                                                            if (el) applyCenterTransform(el, { tx: 0, ty: 0, scale: 1, rotate: 0, opacity: 1 });
                                                        })
                                                    }
                                                />
                                            </Tooltip>
                                        </div>

                                        {selectedLayer.isText ? (
                                            <div className="flex flex-col gap-2.5">
                                                <Input
                                                    size="small"
                                                    value={selectedLayer.textValue}
                                                    style={{
                                                        height: 28,
                                                        borderRadius: 6,
                                                        background: p.trackBg,
                                                        borderColor: p.inputBorder,
                                                        color: p.text,
                                                    }}
                                                    onChange={(e) =>
                                                        commitSvgMutation((svg) => {
                                                            const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`);
                                                            if (el) el.textContent = e.target.value;
                                                        })
                                                    }
                                                />
                                                <div className="flex items-center gap-2">
                                                    <Select
                                                        size="small"
                                                        className="min-w-0 flex-1"
                                                        style={{ height: 28 }}
                                                        showSearch
                                                        optionFilterProp="searchText"
                                                        placeholder={isEn ? "Font" : "字体"}
                                                        value={selectedLayer.fontFamily || VECTOR_FONT_OPTIONS[0].value}
                                                        options={fontSelectOptions}
                                                        popupRender={(menu) => (
                                                            <div>
                                                                {menu}
                                                                {supportsLocalFonts && !localFonts.length ? (
                                                                    <div
                                                                        className="border-t p-1"
                                                                        style={{ borderColor }}
                                                                    >
                                                                        <button
                                                                            type="button"
                                                                            disabled={loadingLocalFonts}
                                                                            onMouseDown={(e) => e.preventDefault()}
                                                                            onClick={() => void handleLoadLocalFonts()}
                                                                            className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[5px] py-1 text-xs transition-colors hover:bg-black/[0.06] disabled:cursor-wait dark:hover:bg-white/[0.08]"
                                                                            style={{ color: p.text }}
                                                                        >
                                                                            {loadingLocalFonts ? (
                                                                                <LoaderCircle className="size-3 animate-spin" />
                                                                            ) : null}
                                                                            <span>
                                                                                {loadingLocalFonts
                                                                                    ? isEn
                                                                                        ? "Reading…"
                                                                                        : "读取中…"
                                                                                    : isEn
                                                                                      ? "Load local fonts"
                                                                                      : "读取本机字体"}
                                                                            </span>
                                                                        </button>
                                                                    </div>
                                                                ) : null}
                                                            </div>
                                                        )}
                                                        onChange={(val) =>
                                                            commitSvgMutation((svg) => {
                                                                const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`);
                                                                if (el) el.setAttribute("font-family", String(val));
                                                            })
                                                        }
                                                    />
                                                    <Tooltip title={isEn ? "Toggle bold" : "切换粗细"}>
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                const isBold = Number(selectedLayer.fontWeight) >= 600 || selectedLayer.fontWeight === "bold";
                                                                const nextWeight = isBold ? "400" : "700";
                                                                commitSvgMutation((svg) => {
                                                                    const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`);
                                                                    if (el) el.setAttribute("font-weight", nextWeight);
                                                                });
                                                            }}
                                                            className="flex h-6 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border text-xs transition-colors"
                                                            style={{
                                                                background:
                                                                    Number(selectedLayer.fontWeight) >= 600 || selectedLayer.fontWeight === "bold"
                                                                        ? isDark
                                                                            ? "rgba(255,255,255,0.16)"
                                                                            : "rgba(0,0,0,0.1)"
                                                                        : p.trackBg,
                                                                borderColor: p.inputBorder,
                                                                color: p.text,
                                                                fontWeight:
                                                                    Number(selectedLayer.fontWeight) >= 600 || selectedLayer.fontWeight === "bold"
                                                                        ? 700
                                                                        : 400,
                                                            }}
                                                            aria-label={isEn ? "Bold" : "加粗"}
                                                        >
                                                            B
                                                        </button>
                                                    </Tooltip>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <input
                                                        type="color"
                                                        value={normalizeColorForInput(selectedLayer.fill)}
                                                        onChange={(e) =>
                                                            commitSvgMutation((svg) => {
                                                                const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`);
                                                                if (el) el.setAttribute("fill", e.target.value);
                                                            })
                                                        }
                                                        className="h-6 w-8 cursor-pointer rounded-[6px] border-0 bg-transparent p-0"
                                                    />
                                                    <Slider
                                                        className="flex-1"
                                                        min={12}
                                                        max={180}
                                                        value={selectedLayer.fontSize}
                                                        onChange={(val) => {
                                                            const el = svgElRef.current?.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`);
                                                            if (el) el.setAttribute("font-size", String(val));
                                                            setLayers((prev) => prev.map((l) => (l.uid === selectedLayer.uid ? { ...l, fontSize: val } : l)));
                                                            requestAnimationFrame(() => updateSelectionOverlay(selectedLayer.uid));
                                                        }}
                                                        onChangeComplete={(val) =>
                                                            commitSvgMutation((svg) => {
                                                                const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`);
                                                                if (el) el.setAttribute("font-size", String(val));
                                                            })
                                                        }
                                                    />
                                                    <span className="w-8 text-right text-[11px] tabular-nums" style={{ color: p.muted }}>{selectedLayer.fontSize}</span>
                                                </div>
                                            </div>
                                        ) : null}

                                        {selectedLayer.isShape ? (
                                            <div className="flex items-center justify-between text-xs">
                                                <span style={{ color: p.muted }}>填充</span>
                                                <input
                                                    type="color"
                                                    value={normalizeColorForInput(selectedLayer.fill)}
                                                    onChange={(e) =>
                                                        commitSvgMutation((svg) => {
                                                            const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`);
                                                            if (el) el.setAttribute("fill", e.target.value);
                                                        })
                                                    }
                                                    className="h-6 w-10 cursor-pointer rounded-[6px] border-0 bg-transparent p-0"
                                                />
                                            </div>
                                        ) : null}

                                        <div className="space-y-1.5 text-[11px]">
                                            <div className="flex items-center gap-2">
                                                <span className="w-8" style={{ color: p.muted }}>{isEn ? "Scale" : "缩放"}</span>
                                                <Slider
                                                    className="flex-1"
                                                    min={0.2}
                                                    max={3}
                                                    step={0.05}
                                                    value={selectedLayer.transform.scale}
                                                    onChange={(val) => {
                                                        const el = svgElRef.current?.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`) as SVGGraphicsElement | null;
                                                        if (el) applyCenterTransform(el, { scale: val });
                                                        setLayers((prev) =>
                                                            prev.map((l) =>
                                                                l.uid === selectedLayer.uid
                                                                    ? { ...l, transform: { ...l.transform, scale: val } }
                                                                    : l,
                                                            ),
                                                        );
                                                        requestAnimationFrame(() => updateSelectionOverlay(selectedLayer.uid));
                                                    }}
                                                    onChangeComplete={(val) =>
                                                        commitSvgMutation((svg) => {
                                                            const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`) as SVGGraphicsElement | null;
                                                            if (el) applyCenterTransform(el, { scale: val });
                                                        })
                                                    }
                                                />
                                                <span className="w-9 text-right tabular-nums" style={{ color: p.muted }}>{Math.round(selectedLayer.transform.scale * 100)}%</span>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <span className="w-8" style={{ color: p.muted }}>{isEn ? "Rotate" : "旋转"}</span>
                                                <Slider
                                                    className="flex-1"
                                                    min={-180}
                                                    max={180}
                                                    step={1}
                                                    value={selectedLayer.transform.rotate}
                                                    onChange={(val) => {
                                                        const el = svgElRef.current?.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`) as SVGGraphicsElement | null;
                                                        if (el) applyCenterTransform(el, { rotate: val });
                                                        setLayers((prev) =>
                                                            prev.map((l) =>
                                                                l.uid === selectedLayer.uid
                                                                    ? { ...l, transform: { ...l.transform, rotate: val } }
                                                                    : l,
                                                            ),
                                                        );
                                                        requestAnimationFrame(() => updateSelectionOverlay(selectedLayer.uid));
                                                    }}
                                                    onChangeComplete={(val) =>
                                                        commitSvgMutation((svg) => {
                                                            const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`) as SVGGraphicsElement | null;
                                                            if (el) applyCenterTransform(el, { rotate: val });
                                                        })
                                                    }
                                                />
                                                <span className="w-9 text-right tabular-nums" style={{ color: p.muted }}>{Math.round(selectedLayer.transform.rotate)}°</span>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <span className="w-8" style={{ color: p.muted }}>{isEn ? "Opacity" : "透明"}</span>
                                                <Slider
                                                    className="flex-1"
                                                    min={0}
                                                    max={1}
                                                    step={0.02}
                                                    value={selectedLayer.transform.opacity}
                                                    onChange={(val) => {
                                                        const el = svgElRef.current?.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`) as SVGGraphicsElement | null;
                                                        if (el) applyCenterTransform(el, { opacity: val });
                                                        setLayers((prev) =>
                                                            prev.map((l) =>
                                                                l.uid === selectedLayer.uid
                                                                    ? { ...l, transform: { ...l.transform, opacity: val } }
                                                                    : l,
                                                            ),
                                                        );
                                                    }}
                                                    onChangeComplete={(val) =>
                                                        commitSvgMutation((svg) => {
                                                            const el = svg.querySelector(`[data-rasgo-uid="${selectedLayer.uid}"]`) as SVGGraphicsElement | null;
                                                            if (el) applyCenterTransform(el, { opacity: val });
                                                        })
                                                    }
                                                />
                                                <span className="w-9 text-right tabular-nums" style={{ color: p.muted }}>{Math.round(selectedLayer.transform.opacity * 100)}%</span>
                                            </div>
                                        </div>
                                    </div>
                                ) : null}
                            </div>
                        )}
                    </div>
                </div>

                {/* 底栏 */}
                {mode === "edit" ? (
                    <div
                        className="flex h-13 shrink-0 items-center justify-between px-4"
                        style={{ borderTop: `1px solid ${borderColor}` }}
                    >
                        <div className="flex items-center gap-2 text-xs tabular-nums" style={{ color: p.faint }}>
                            <Layers className="size-3.5" />
                            <span>{layers.length}</span>
                        </div>
                        <div className="flex items-center gap-2">
                            <Button
                                style={{ borderRadius: 7 }}
                                icon={<Package className="size-3.5" />}
                                loading={zipping}
                                disabled={loadingExisting || !currentSvgXml || layers.every((l) => !l.visible)}
                                onClick={() => void handleDownloadZip()}
                            >
                                打包下载
                            </Button>
                            {onExportLayers ? (
                                <Button
                                    style={{ borderRadius: 7 }}
                                    icon={<LayoutGrid className="size-3.5" />}
                                    loading={exportingLayers}
                                    disabled={loadingExisting || !currentSvgXml || layers.every((l) => !l.visible)}
                                    onClick={() => void handleExportLayers()}
                                >
                                    拆为画布节点
                                </Button>
                            ) : null}
                            <Button style={{ borderRadius: 7 }} onClick={onClose}>取消</Button>
                            <Button
                                type="primary"
                                style={loadingExisting || !currentSvgXml ? { borderRadius: 7 } : primaryBtnStyle}
                                loading={applying}
                                disabled={loadingExisting || !currentSvgXml}
                                onClick={() => void handleApply()}
                            >
                                合成新图
                            </Button>
                        </div>
                    </div>
                ) : null}
            </div>
        </Modal>
    );
}
