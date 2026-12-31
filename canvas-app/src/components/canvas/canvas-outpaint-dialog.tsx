import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Button, Modal, Tooltip } from "antd";
import { Maximize2, RotateCcw, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CreditSymbol } from "@/constant/credits";
import { readImageMeta } from "@/lib/image-utils";
import { readSmartToolPrefs, sanitizeQualityPref, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { ModelPicker } from "@/components/model-picker";
import { getImageModelQualityOptions, getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { findCustomImageModelSpec, specImageQualityFor } from "@/lib/image/image-model-spec";
import { SettingsAspectTile, SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import { canvasThemes } from "@/lib/canvas-theme";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";

/**
 * 画布端「扩图」弹窗（2026-11-19 第五轮定稿）。
 *
 * 风格：融入画布项目自身设计语言（画布主题色板 canvas/node/toolbar token、与遮罩编辑等弹窗同规格的
 * 卡片/圆角/描边/胶囊/输入），不照抄插件配色；插件只作布局密度参考。
 *
 * 几何（与风格无关）：预览缩放 fit-frame 动态 contain——输出框整体等比填满舞台，扩多少框就多大、
 * 原图随框等比缩小（PS 生成式扩展观感）；扩边上限与预览几何解耦、所有图统一：任一边最多扩原图该边
 * 100%，输出每轴不超过原图 3 倍。屏幕 px ↔ 图像 px 收敛到单一 scale，把手拖动/移图/缩略图共用。
 *
 * 发送：点「开始扩图」时前端用 offscreen canvas 把原图贴到白底大画布、整体压到 2048 上限内导出 JPEG
 * 参考图，交给上层走现有 i2i（服务端零改动）。
 */

export type CanvasOutpaintParams = {
    referenceDataUrl: string;
    prompt: string;
    outputWidth: number;
    outputHeight: number;
    model?: string;
    quality?: string;
    resolution?: string;
};

type Edges = { top: number; right: number; bottom: number; left: number };

const MAX_LONG_EDGE = 2048;
const ZERO_EDGES: Edges = { top: 0, right: 0, bottom: 0, left: 0 };
const STAGE_H = 260;
// 舞台内边距：必须容得下把手伸到画框外的半个命中区（HANDLE_HIT / 2 = 16），
// 否则贴边的上下/四角把手会被 overflow-hidden 裁掉（2026-12-04 用户实测竖图上下点消失）。
const STAGE_PAD = 32;
// 扩边上限（与预览几何解耦，所有图统一）：单边最多扩到原图该边的 2 倍，输出每轴不超过原图的 6 倍。
// 2026-12-04 用户反馈「扁图拉不高」后放宽（原 1 / 3）：原值下 2880×391 最高只到 1173，拉不成竖构图。
const MAX_SIDE_RATIO = 2;
const MAX_AXIS_RATIO = 6;
// 目标画布的长边上限：再大上游多半按自己的档位缩回去，反而白等一趟（保守取值，先按 2560）。
const MAX_TARGET_LONG_EDGE = 2560;
// 目标比例允许范围：9:16 ~ 16:9（用户 2026-12-04 拍板）。
// 更夸张的比例上游要么拒收、要么强行拉伸出废图；常规竖/横构图才是稳定可用的区间。
const MIN_TARGET_ASPECT = 9 / 16;
const MAX_TARGET_ASPECT = 16 / 9;
// 比例预设（顺序即胶囊排列顺序）：orig=回到原图不扩，其余按目标比例开画布。
const ASPECT_PRESETS = ["orig", "1:1", "3:4", "4:3", "9:16", "16:9"] as const;
const HANDLE_HIT = 32;
const HANDLE_DOT = 20;
// 输出框永远是白底，框线固定用墨色；把手高亮采用全站统一纯中性深灰，去淡紫。
const ACCENT = "rgba(23,23,23,.92)";
const ACCENT_SOFT = "rgba(23,23,23,.16)";
const INK_LINE = "rgba(38,38,38,.45)";
const INK_LINE_ACTIVE = "rgba(23,23,23,.9)";

/**
 * 按**实际扩了哪几边**生成提示词：只写真正延展的方向，并对「原画面不许动」加强约束。
 *
 * 两条都是踩过的：
 * ① 只写真正扩的边 —— 只往下拉时上方没有留白，写「上下」等于让模型凭空补上方
 *   （2026-12-04 用户反馈「舞台只往下拉，提示词却写了上下」）。
 * ② 必须明确「原图内容不许移动/缩放/重绘、未扩展的边保持原样」—— 图生图模型是整图重绘，
 *   只给一句「向下方延续」时它常把主体缩小居中、四周都补一点，用户看到的就是「明明只拉下方，
 *   出来上下都变了」（2026-12-04 用户提问）。模型不会读 edges，只能靠提示词把边界说死。
 *
 * 四边全有时不写「保持原样」（没有哪一边该保持），只保留「内容不动」的约束。
 */
function templateForEdges(edges: Edges, english = false): string {
    const has = { top: edges.top > 0, bottom: edges.bottom > 0, left: edges.left > 0, right: edges.right > 0 };
    const sides: string[] = [];
    if (has.top) sides.push(english ? "upward" : "上方");
    if (has.bottom) sides.push(english ? "downward" : "下方");
    if (has.left) sides.push(english ? "leftward" : "左侧");
    if (has.right) sides.push(english ? "rightward" : "右侧");
    const kept: string[] = [];
    if (!has.top) kept.push(english ? "the top" : "上方");
    if (!has.bottom) kept.push(english ? "the bottom" : "下方");
    if (!has.left) kept.push(english ? "the left" : "左侧");
    if (!has.right) kept.push(english ? "the right" : "右侧");

    if (english) {
        const target = sides.length === 0 ? "outward" : sides.length === 4 ? "on all four sides" : sides.join(" and ");
        const parts = [`Extend only ${target} to fill the blank area.`];
        parts.push("Keep the original content's position, size and composition unchanged; do not move, scale or repaint it.");
        if (kept.length > 0 && kept.length < 4) {
            const keptText = kept.length === 1 ? kept[0] : `${kept.slice(0, -1).join(", ")} and ${kept[kept.length - 1]}`;
            parts.push(`Leave ${keptText} untouched.`);
        }
        parts.push("Match the original style, lighting and perspective, seamless seams.");
        return parts.join(" ");
    }

    const target = sides.length === 0 ? "外围" : sides.length === 4 ? "四周" : sides.join("和");
    const parts = [sides.length === 4 ? "仅向画面四周扩展补全留白。" : `仅向画面${target}扩展补全留白。`];
    parts.push("原画面内容的位置、大小、构图保持不变，不要移动、缩放或重绘。");
    if (kept.length > 0 && kept.length < 4) parts.push(`${kept.join("、")}保持原样。`);
    parts.push("保持原有风格、光线与透视一致，接缝自然无缝。");
    return parts.join("");
}

function activeSides(handle: string): string[] {
    if (handle === "body") return [];
    const sides: string[] = [];
    if (handle.includes("n")) sides.push("top");
    if (handle.includes("s")) sides.push("bottom");
    if (handle.includes("e")) sides.push("right");
    if (handle.includes("w")) sides.push("left");
    return sides;
}

/** 把扩展量钳到各轴上限：优先缩「正在拖的边」，其余按比例；返回是否触及上限。 */
function clampEdges(edges: Edges, limits: { x: number; y: number }, active: string[]): { edges: Edges; clamped: boolean } {
    const e: Edges = {
        left: Math.round(Math.max(0, edges.left || 0)),
        top: Math.round(Math.max(0, edges.top || 0)),
        right: Math.round(Math.max(0, edges.right || 0)),
        bottom: Math.round(Math.max(0, edges.bottom || 0)),
    };
    let clamped = false;
    const axis = (a: "left" | "right" | "top" | "bottom", b: "left" | "right" | "top" | "bottom", limit: number) => {
        if (e[a] + e[b] <= limit + 0.5) return;
        clamped = true;
        const actA = active.includes(a);
        const actB = active.includes(b);
        if (actA && !actB) e[a] = Math.max(0, Math.round(limit - e[b]));
        else if (actB && !actA) e[b] = Math.max(0, Math.round(limit - e[a]));
        else {
            const sum = e[a] + e[b];
            const k = sum > 0 ? limit / sum : 0;
            e[a] = Math.floor(e[a] * k);
            e[b] = Math.floor(e[b] * k);
        }
    };
    axis("left", "right", limits.x);
    axis("top", "bottom", limits.y);
    return { edges: e, clamped };
}

/** 应用一次拖拽位移（图像像素）：边/角改变单侧或两侧；本体=移图（等效反向扩边）。 */
function applyDrag(base: Edges, handle: string, dx: number, dy: number, origW: number, origH: number): { edges: Edges; clamped: boolean } {
    const sideW = origW * MAX_SIDE_RATIO;
    const sideH = origH * MAX_SIDE_RATIO;
    const total = { x: origW * (MAX_AXIS_RATIO - 1), y: origH * (MAX_AXIS_RATIO - 1) };

    if (handle === "body") {
        const left = Math.min(sideW, Math.max(0, base.left + dx));
        const right = Math.min(sideW, Math.max(0, base.right - dx));
        const top = Math.min(sideH, Math.max(0, base.top + dy));
        const bottom = Math.min(sideH, Math.max(0, base.bottom - dy));
        const active: string[] = [];
        if (dx > 0) active.push("left");
        else if (dx < 0) active.push("right");
        if (dy > 0) active.push("top");
        else if (dy < 0) active.push("bottom");
        return clampAll({ left, right, top, bottom }, total, active, origW, origH);
    }

    let { top, right, bottom, left } = base;
    if (handle.includes("e")) right = Math.min(sideW, base.right + dx);
    if (handle.includes("w")) left = Math.min(sideW, base.left - dx);
    if (handle.includes("s")) bottom = Math.min(sideH, base.bottom + dy);
    if (handle.includes("n")) top = Math.min(sideH, base.top - dy);
    return clampAll(
        { top: Math.max(0, top), right: Math.max(0, right), bottom: Math.max(0, bottom), left: Math.max(0, left) },
        total,
        activeSides(handle),
        origW,
        origH,
    );
}

/** 像素上限 + 比例区间两道钳制合成一步（顺序固定：先像素上限，再比例区间）。 */
function clampAll(edges: Edges, limits: { x: number; y: number }, active: string[], origW: number, origH: number): { edges: Edges; clamped: boolean } {
    const byPixels = clampEdges(edges, limits, active);
    const byAspect = clampAspect(byPixels.edges, origW, origH, active);
    return { edges: byAspect.edges, clamped: byPixels.clamped || byAspect.clamped };
}

/**
 * 输出比例**硬限制**：最终输出比例只能落在 16:9（横向上限）~ 9:16（竖向上限）之间。
 *
 * 用户 2026-12-04 拍板：「直接显示死就好了，顶多能横向竖向拉 16:9 和 9:16」——
 * 拖到边界就停住，不给提示、不打扰。所以这里没有「按原图放宽」的分支：
 * 极扁/极高的原图由 `fitInitialEdges` 在打开时先补到边界，之后一律只能在区间内动。
 *
 * 超范围时按「正在拖的那条边」回收（与 clampEdges 同一取向）。
 */
function clampAspect(edges: Edges, origW: number, origH: number, active: string[]): { edges: Edges; clamped: boolean } {
    if (!origW || !origH) return { edges, clamped: false };
    const outW = origW + edges.left + edges.right;
    const outH = origH + edges.top + edges.bottom;
    if (outW <= 0 || outH <= 0) return { edges, clamped: false };
    const minAspect = MIN_TARGET_ASPECT;
    const maxAspect = MAX_TARGET_ASPECT;
    const aspect = outW / outH;
    if (aspect <= maxAspect && aspect >= minAspect) return { edges, clamped: false };
    const e: Edges = { ...edges };
    if (aspect > maxAspect) {
        // 太宽：收窄 —— 优先收正在拖的那条横边，否则左右均摊。
        const targetW = Math.round(outH * maxAspect);
        let shrink = outW - targetW;
        const actL = active.includes("left");
        const actR = active.includes("right");
        if (actL && !actR) e.left = Math.max(0, e.left - shrink);
        else if (actR && !actL) e.right = Math.max(0, e.right - shrink);
        else {
            const half = Math.floor(shrink / 2);
            const l = Math.min(e.left, half);
            e.left -= l;
            shrink -= l;
            e.right = Math.max(0, e.right - shrink);
        }
    } else {
        // 太高：收矮 —— 优先收正在拖的那条纵边，否则上下均摊。
        const targetH = Math.round(outW / minAspect);
        let shrink = outH - targetH;
        const actT = active.includes("top");
        const actB = active.includes("bottom");
        if (actT && !actB) e.top = Math.max(0, e.top - shrink);
        else if (actB && !actT) e.bottom = Math.max(0, e.bottom - shrink);
        else {
            const half = Math.floor(shrink / 2);
            const t = Math.min(e.top, half);
            e.top -= t;
            shrink -= t;
            e.bottom = Math.max(0, e.bottom - shrink);
        }
    }
    return { edges: e, clamped: true };
}

/**
 * 打开弹窗时的初始画框：原图比例若已越界（比 16:9 更扁 / 比 9:16 更高），
 * 先按最近边界把画框补进允许区间，避免一进来就是一个「拉不动」的越界框。
 *
 * 注意这里只**补**不裁：极扁的图补高到 16:9，极高的图补宽到 9:16，原图像素一格不丢。
 */
function fitInitialEdges(origW: number, origH: number): Edges {
    if (!origW || !origH) return ZERO_EDGES;
    const aspect = origW / origH;
    if (aspect > MAX_TARGET_ASPECT) {
        // 太扁：上下补到 16:9。
        const need = Math.round(origW / MAX_TARGET_ASPECT) - origH;
        if (need <= 0) return ZERO_EDGES;
        return { top: Math.floor(need / 2), right: 0, bottom: Math.ceil(need / 2), left: 0 };
    }
    if (aspect < MIN_TARGET_ASPECT) {
        // 太高：左右补到 9:16。
        const need = Math.round(origH * MIN_TARGET_ASPECT) - origW;
        if (need <= 0) return ZERO_EDGES;
        return { top: 0, right: Math.ceil(need / 2), bottom: 0, left: Math.floor(need / 2) };
    }
    return ZERO_EDGES;
}

/**
 * 目标画布 → 扩边量 + 原图在画布内的绘制比例。
 *
 * 「把扁图拉成竖构图」不能靠拖边凑（单边有上限），所以直接给定目标画布，把原图**等比放入、居中**，
 * 四周差额交给 AI 补。原图**只缩不放**（放大会糊）；原图比目标还大时按比例缩小塞进去。
 * 返回 null 表示目标不比原图大、无需扩图。
 */
function edgesForTarget(targetW: number, targetH: number, origW: number, origH: number): { edges: Edges; contentScale: number } | null {
    if (!origW || !origH || !targetW || !targetH) return null;
    // 原图在目标画布内等比适配（只缩不放）。
    const contentScale = Math.min(1, targetW / origW, targetH / origH);
    const drawW = Math.max(1, Math.round(origW * contentScale));
    const drawH = Math.max(1, Math.round(origH * contentScale));
    const extraX = Math.max(0, targetW - drawW);
    const extraY = Math.max(0, targetH - drawH);
    if (extraX <= 0 && extraY <= 0) return null;
    return {
        contentScale,
        edges: {
            left: Math.floor(extraX / 2),
            right: Math.ceil(extraX / 2),
            top: Math.floor(extraY / 2),
            bottom: Math.ceil(extraY / 2),
        },
    };
}

/**
 * 按比例算目标画布（图像像素）：长边贴近上限 MAX_TARGET_LONG_EDGE，比例先钳到 1:4~4:1。
 * 注意这里**不要求**目标装得下原图原尺寸 —— 装不下时由 edgesForTarget 等比缩小原图，
 * 否则极扁的图（如 2880×391）永远算不出 9:16 的竖画布。
 */
function targetSizeForAspect(aspect: number, origW: number, origH: number): { width: number; height: number } {
    const safeAspect = Math.min(MAX_TARGET_ASPECT, Math.max(MIN_TARGET_ASPECT, aspect));
    // 长边取「原图长边」与上限的较小值：比原图大没意义（原图只会被缩小），比上限大上游不认。
    const long = Math.min(MAX_TARGET_LONG_EDGE, Math.max(origW, origH));
    if (safeAspect >= 1) return { width: long, height: Math.max(1, Math.round(long / safeAspect)) };
    return { width: Math.max(1, Math.round(long * safeAspect)), height: long };
}

function loadImage(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("图片加载失败"));
        image.src = src;
    });
}

/**
 * 把原图贴到白底画布、整体等比缩到发送尺寸，导出 JPEG dataURL（作 i2i 参考图）。
 *
 * `contentScale` 是预设路径下原图在输出画布内的缩放（只缩不放）：目标画布比原图比例更方/更竖时，
 * 原图等比缩小后居中，四周留白交给 AI 补。拖边路径恒为 1。
 */
async function composeReference(dataUrl: string, edges: Edges, origW: number, origH: number, scale: number, contentScale = 1): Promise<string> {
    const image = await loadImage(dataUrl);
    const innerW = Math.max(1, Math.round(origW * contentScale));
    const innerH = Math.max(1, Math.round(origH * contentScale));
    const outputW = Math.max(1, Math.round((innerW + edges.left + edges.right) * scale));
    const outputH = Math.max(1, Math.round((innerH + edges.top + edges.bottom) * scale));
    const canvas = document.createElement("canvas");
    canvas.width = outputW;
    canvas.height = outputH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("画布不可用");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, edges.left * scale, edges.top * scale, innerW * scale, innerH * scale);
    return canvas.toDataURL("image/jpeg", 0.92);
}

export function CanvasOutpaintDialog({
    dataUrl,
    open,
    onClose,
    onConfirm,
    config,
    model,
    onModelChange,
    onMissingConfig,
    defaultQuality,
    defaultResolution,
}: {
    dataUrl: string;
    open: boolean;
    onClose: () => void;
    onConfirm: (params: CanvasOutpaintParams) => void;
    config?: AiConfig;
    model?: string;
    onModelChange?: (model: string) => void;
    onMissingConfig?: () => void;
    defaultQuality?: string;
    defaultResolution?: string;
}) {
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];
    const { t, i18n } = useTranslation();
    const english = Boolean(i18n.language && i18n.language.toLowerCase().startsWith("en"));
    const [meta, setMeta] = useState<{ width: number; height: number } | null>(null);
    const [edges, setEdges] = useState<Edges>(ZERO_EDGES);
    const [prompt, setPrompt] = useState("");
    const [promptDirty, setPromptDirty] = useState(false);
    const [busy, setBusy] = useState(false);
    const [activeHandle, setActiveHandle] = useState<string | null>(null);
    const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
    const [localModel, setLocalModel] = useState("");
    const [quality, setQuality] = useState("auto");
    const [resolution, setResolution] = useState("auto");
    const [boxSize, setBoxSize] = useState({ w: 360, h: STAGE_H });
    // 目标比例预设：""=自由（只靠拖边）；"orig"=原图比例；"1:1" 等为固定比例。
    const [aspectPreset, setAspectPreset] = useState("");
    // 预设路径下原图在输出画布内的等比缩放（只缩不放）；拖边路径恒为 1。
    const [contentScale, setContentScale] = useState(1);
    const stageRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<{ handle: string; startX: number; startY: number; base: Edges; scale: number; origW: number; origH: number } | null>(null);
    const [dragging, setDragging] = useState(false);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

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
    }, [open, creditsEnabled]);

    const modelValue = model !== undefined ? model : localModel;
    const setModelValue = (next: string) => {
        if (model === undefined) setLocalModel(next);
        writeSmartToolPrefs("outpaint", { model: next });
        onModelChange?.(next);
    };
    const handleQualityChange = (next: string) => {
        setQuality(next);
        writeSmartToolPrefs("outpaint", { quality: next });
    };
    const handleResolutionChange = (next: string) => {
        setResolution(next);
        writeSmartToolPrefs("outpaint", { resolution: next });
    };

    const origW = meta?.width || 0;
    const origH = meta?.height || 0;
    // 原图在输出画布内的实际绘制尺寸（预设路径下可能被等比缩小）。
    const innerW = Math.max(0, Math.round(origW * contentScale));
    const innerH = Math.max(0, Math.round(origH * contentScale));
    const outputW = innerW + edges.left + edges.right;
    const outputH = innerH + edges.top + edges.bottom;
    const sendScale = origW > 0 && origH > 0 && outputW > 0 && outputH > 0 ? Math.min(1, MAX_LONG_EDGE / Math.max(outputW, outputH), Math.sqrt((MAX_LONG_EDGE * MAX_LONG_EDGE) / (outputW * outputH))) : 1;
    const sendW = Math.max(1, Math.round(outputW * sendScale));
    const sendH = Math.max(1, Math.round(outputH * sendScale));
    const activeImageModel = modelValue || config?.imageModel || config?.model || "";
    const outpaintCustomSpec = findCustomImageModelSpec(config?.channels, activeImageModel);
    const activeQuality = outpaintCustomSpec ? specImageQualityFor(quality, outpaintCustomSpec) || "auto" : quality;
    const qualityItems = getImageModelQualityOptions(config, activeImageModel);
    const activeResolution = config ? effectiveImageResolution(config, activeImageModel, resolution) : (resolution === "8k" ? "4k" : resolution);
    const resolutionItems = getImageModelResolutionOptions(config, activeImageModel);
    const estimatedPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !activeImageModel) return null;
        const tierArg = activeResolution && activeResolution !== "auto" ? activeResolution : outputW > 0 && outputH > 0 ? `${sendW}x${sendH}` : undefined;
        return estimatePoints(priceRules, activeImageModel, tierArg);
    }, [creditsEnabled, priceRules, activeImageModel, activeResolution, outputW, outputH, sendW, sendH]);
    const creditsInsufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;
    // 可用区必须给把手留出位置：把手是 HANDLE_HIT 见方、以画框边线为中心画的，
    // 所以画框到舞台边至少要留 HANDLE_HIT/2，否则上/下/四角把手会被舞台 overflow-hidden 裁掉。
    // 取 STAGE_PAD 与「把手半径 + 2」的较大值，任何 edges 下 8 个把手都完整可见。
    const stageGutter = Math.max(STAGE_PAD, Math.ceil(HANDLE_HIT / 2) + 2);
    const availW = Math.max(40, boxSize.w - stageGutter * 2);
    const availH = Math.max(40, boxSize.h - stageGutter * 2);
    // 舞台高度由弹窗固定总高减去各行固定高反算（CSS flex 剩余空间），运行期不重算。
    // 唯一缩放基准：输出框整体 contain 填满舞台可用区。
    const scale = origW > 0 && origH > 0 && outputW > 0 && outputH > 0 ? Math.min(availW / outputW, availH / outputH) : 1;
    const frameW = outputW * scale;
    const frameH = outputH * scale;
    const hasExpansion = edges.top + edges.right + edges.bottom + edges.left > 0;
    const p = useSettingsPalette();
    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";

    useEffect(() => {
        if (!promptDirty) setPrompt(templateForEdges(edges, english));
    }, [edges, promptDirty, english]);

    useEffect(() => {
        if (!open) return;
        const prefs = readSmartToolPrefs("outpaint");
        setMeta(null);
        setEdges(ZERO_EDGES);
        setPrompt("");
        setPromptDirty(false);
        setBusy(false);
        setActiveHandle(null);
        setQuality(sanitizeQualityPref(prefs.quality) || defaultQuality || "auto");
        setResolution(sanitizeResolutionPref(prefs.resolution) || defaultResolution || "auto");
        setAspectPreset("");
        void readImageMeta(dataUrl).then((m) => {
            setMeta({ width: m.width, height: m.height });
            // 原图比例越界时，打开即补到最近边界（16:9 / 9:16），初始框永远在允许范围内。
            setEdges(fitInitialEdges(m.width, m.height));
        });
    }, [dataUrl, open, defaultQuality, defaultResolution]);

    useEffect(() => {
        if (!open) return;
        // 舞台高度来自 flex 剩余空间，且 Modal 内容在 open 变 true 的同一帧还没挂载，
        // 首帧 stageRef.current 是 null。这里必须**等它出现再量**并反复量到真实值：
        // boxSize 偏大时算出的画框会比舞台还大，8 个把手被 overflow-hidden 裁掉
        // （2026-12-04 用户截图：7680×6500，上下锚点被切）。
        let disposed = false;
        let ro: ResizeObserver | null = null;
        let raf = 0;
        const measure = () => {
            const el = stageRef.current;
            if (!el) return false;
            const w = el.clientWidth;
            const h = el.clientHeight;
            if (w < 2 || h < 2) return false;
            setBoxSize((prev) => (Math.abs(prev.w - w) < 1 && Math.abs(prev.h - h) < 1 ? prev : { w, h }));
            return true;
        };
        const attach = () => {
            if (disposed) return;
            if (!measure()) {
                raf = requestAnimationFrame(attach);
                return;
            }
            const el = stageRef.current;
            if (el && typeof ResizeObserver !== "undefined") {
                ro = new ResizeObserver(measure);
                ro.observe(el);
            }
            // 打开动画期间尺寸会连续变化，补两帧兜底。
            raf = requestAnimationFrame(() => measure());
        };
        attach();
        window.addEventListener("resize", measure);
        return () => {
            disposed = true;
            cancelAnimationFrame(raf);
            ro?.disconnect();
            window.removeEventListener("resize", measure);
        };
    }, [open]);

    useEffect(() => {
        if (!dragging) return;
        const onMove = (event: PointerEvent) => {
            const drag = dragRef.current;
            if (!drag) return;
            const dx = (event.clientX - drag.startX) / (drag.scale || 1);
            const dy = (event.clientY - drag.startY) / (drag.scale || 1);
            const next = applyDrag(drag.base, drag.handle, dx, dy, drag.origW, drag.origH);
            setEdges(next.edges);
            // 一动手就退出预设：拖边按「原图原始尺寸」计算，混着预设的缩小比例会算错边。
            if (drag.handle !== "body") setContentScale(1);
        };
        const onUp = () => {
            dragRef.current = null;
            setDragging(false);
            setActiveHandle(null);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
    }, [dragging]);

    // 键盘：方向键 1px 微调（Shift 10px）、Esc 关闭（比插件多的一层精细操作）。
    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,[contenteditable='true']")) return;
            if (event.key === "Escape") {
                event.preventDefault();
                onClose();
                return;
            }
            if (!meta) return;
            const step = event.shiftKey ? 10 : 1;
            const dir = event.key;
            if (dir !== "ArrowLeft" && dir !== "ArrowRight" && dir !== "ArrowUp" && dir !== "ArrowDown") return;
            event.preventDefault();
            const next: Edges = {
                left: dir === "ArrowLeft" ? Math.min(origW * MAX_SIDE_RATIO, edges.left + step) : edges.left,
                right: dir === "ArrowRight" ? Math.min(origW * MAX_SIDE_RATIO, edges.right + step) : edges.right,
                top: dir === "ArrowUp" ? Math.min(origH * MAX_SIDE_RATIO, edges.top + step) : edges.top,
                bottom: dir === "ArrowDown" ? Math.min(origH * MAX_SIDE_RATIO, edges.bottom + step) : edges.bottom,
            };
            const result = clampAll(next, { x: origW * (MAX_AXIS_RATIO - 1), y: origH * (MAX_AXIS_RATIO - 1) }, [], origW, origH);
            setEdges(result.edges);
            setContentScale(1);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, meta, origW, origH, edges, onClose]);

    const startDrag = (handle: string) => (event: ReactPointerEvent<HTMLDivElement>) => {
        if (!meta) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { handle, startX: event.clientX, startY: event.clientY, base: edges, scale: scale || 1, origW, origH };
        setActiveHandle(handle);
        setDragging(true);
    };

    /**
     * 选一个目标比例/尺寸：算出「把原图居中放进目标画布」所需的扩边量（原图必要时等比缩小）。
     * 选完仍可拖边微调（拖动走放宽后的上限）。
     */
    const applyTarget = (preset: string) => {
        setAspectPreset(preset);
        if (!origW || !origH) return;
        if (preset === "orig") {
            // 原图比例：回到不扩的状态（用于取消预设）。
            setEdges(ZERO_EDGES);
            setContentScale(1);
            return;
        }
        const [aw, ah] = preset.split(":").map(Number);
        if (!aw || !ah) return;
        const target = targetSizeForAspect(aw / ah, origW, origH);
        if (!target) return;
        const next = edgesForTarget(target.width, target.height, origW, origH);
        if (!next) {
            // 原图本身就是这个比例（如竖图选 3:4、方图选 1:1）：无需扩图，保持选中态即可，
            // 不给用户「点了没反应」的错觉 —— 胶囊照样高亮，画框仍是原图。
            setEdges(ZERO_EDGES);
            setContentScale(1);
            return;
        }
        setEdges(next.edges);
        setContentScale(next.contentScale);
    };

    const handleConfirm = async () => {
        if (!meta || !hasExpansion || busy) return;
        setBusy(true);
        try {
            const referenceDataUrl = await composeReference(dataUrl, edges, origW, origH, sendScale, contentScale);
            onConfirm({
                referenceDataUrl,
                prompt: prompt.trim() || templateForEdges(edges, english),
                outputWidth: sendW,
                outputHeight: sendH,
                ...(modelValue ? { model: modelValue } : {}),
                ...(qualityItems ? { quality: activeQuality } : {}),
                ...(resolutionItems ? { resolution: activeResolution } : {}),
            });
            onClose();
        } finally {
            setBusy(false);
        }
    };

    const cursorFor = (handle: string): string => {
        if (handle === "body") return dragging && activeHandle === "body" ? "grabbing" : "grab";
        if (handle === "n" || handle === "s") return "ns-resize";
        if (handle === "e" || handle === "w") return "ew-resize";
        if (handle === "nw" || handle === "se") return "nwse-resize";
        return "nesw-resize";
    };
    const handleStyle = (handle: string, x: number, y: number): CSSProperties => ({
        position: "absolute",
        left: x,
        top: y,
        width: HANDLE_HIT,
        height: HANDLE_HIT,
        transform: "translate(-50%, -50%)",
        cursor: cursorFor(handle),
        touchAction: "none",
    });
    /**
     * 把手圆点：一律「白底 + 细描边」，靠描边与阴影区分，不用实心黑/实心白。
     *
     * 为什么不填实色：画框本身就是白底，浅色主题下 `theme.node.text` 是近黑色，
     * 压在白画布上就是一颗颗黑点（2026-12-04 用户反馈「很丑」）；深色主题填白点又会
     * 和留白区糊在一起。白底 + 描边两套主题都干净，hover/active 换成产品淡紫加粗。
     */
    const handleDot = (handle: string) => {
        const active = activeHandle === handle;
        const hover = hoveredHandle === handle;
        const emphasis = active || hover;
        return (
            <span
                className="pointer-events-none block rounded-full transition-transform duration-100"
                style={{
                    position: "absolute",
                    left: (HANDLE_HIT - HANDLE_DOT) / 2,
                    top: (HANDLE_HIT - HANDLE_DOT) / 2,
                    width: HANDLE_DOT,
                    height: HANDLE_DOT,
                    border: `${emphasis ? 2 : 1.5}px solid ${emphasis ? ACCENT : theme.node.muted}`,
                    background: "#ffffff",
                    boxShadow: emphasis ? `0 0 0 3px ${ACCENT_SOFT}, 0 2px 6px rgba(0,0,0,.18)` : "0 1px 3px rgba(0,0,0,.18)",
                    transform: active ? "scale(1.15)" : hover ? "scale(1.1)" : "scale(1)",
                }}
            />
        );
    };
    const stageBorder = dragging ? `1px solid ${INK_LINE_ACTIVE}` : `1px dashed ${INK_LINE}`;
    const renderHandle = (handle: string, x: number, y: number) => (
        <div
            style={handleStyle(handle, x, y)}
            onPointerEnter={() => setHoveredHandle(handle)}
            onPointerLeave={() => setHoveredHandle((cur) => (cur === handle ? null : cur))}
            onPointerDown={startDrag(handle)}
        >
            {handleDot(handle)}
        </div>
    );

    return (
        <Modal
            open={open}
            onCancel={onClose}
            centered
            width={840}
            destroyOnHidden
            closable={false}
            transitionName=""
            maskTransitionName=""
            styles={{
                container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                body: { padding: "16px 18px 0" },
                footer: { margin: 0, padding: "12px 18px 14px" },
            }}
            footer={
                <div className="flex items-center justify-end gap-3">
                    {estimatedPoints != null ? (
                        <Tooltip
                            placement="top"
                            title={
                                creditsInsufficient
                                    ? `积分不足：本次扩图需 ${estimatedPoints} 积分，当前可用 ${creditsBalance} 积分`
                                    : estimatedPoints === 0
                                      ? "当前模型扩图免费"
                                      : `本次扩图预计消耗 ${estimatedPoints} 积分`
                            }
                        >
                            <span
                                className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${creditsInsufficient ? "text-[#dc2626]" : estimatedPoints === 0 ? "opacity-55" : ""}`}
                                style={!creditsInsufficient ? { color: theme.node.muted } : undefined}
                            >
                                <CreditSymbol className="text-[12px] leading-none" />
                                <span>{estimatedPoints}</span>
                            </span>
                        </Tooltip>
                    ) : null}
                    <Button type="primary" icon={<Maximize2 className="size-4" />} loading={busy} disabled={!meta || !hasExpansion || creditsInsufficient} onClick={() => void handleConfirm()}>
                        {t("canvas.editors.outpaintStart")}
                    </Button>
                </div>
            }
        >
            <div className="flex min-h-0 flex-1 flex-col gap-3">
                {/* 头部：对齐「智能分层 / AI 多角度 / AI 打光」规范（图标徽标 + 15px 标题 + 右上重置 + 自定义 X） */}
                <div className="flex shrink-0 items-center justify-between" style={{ height: 28 }}>
                    <div className="flex items-center gap-2.5">
                        <span
                            className="flex size-7 items-center justify-center rounded-lg"
                            style={{ background: isDark ? "rgba(255,255,255,0.08)" : "#f2f3f5", color: theme.node.text }}
                        >
                            <Maximize2 className="size-3.5" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: theme.node.text }}>
                            {t("canvas.editors.outpaintTitle")}
                        </span>
                    </div>
                    <div className="flex items-center gap-1">
                        {hasExpansion ? (
                            <Tooltip title={t("canvas.editors.reset")}>
                                <button
                                    type="button"
                                    aria-label={t("canvas.editors.reset")}
                                    onClick={() => {
                                        setEdges(ZERO_EDGES);
                                        setContentScale(1);
                                        setAspectPreset("orig");
                                    }}
                                    className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                                    style={{ color: theme.node.muted }}
                                >
                                    <RotateCcw className="size-3.5" />
                                </button>
                            </Tooltip>
                        ) : null}
                        <button
                            type="button"
                            aria-label={t("common.close")}
                            title={t("common.close")}
                            onClick={onClose}
                            className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                            style={{ color: theme.node.muted }}
                        >
                            <X className="size-4" />
                        </button>
                    </div>
                </div>
                {/* 左右双栏主体：左舞台全高对齐右栏（尺寸信息收进左舞台左下磨砂胶囊，不再外挂底部行） */}
                <div className="grid items-stretch gap-4 md:grid-cols-[minmax(360px,1fr)_348px]">
                    {/* 左侧：全高交互扩图舞台 + 左下角悬浮磨砂尺寸遥测胶囊 */}
                    <div
                        ref={stageRef}
                        className="relative flex h-[436px] items-center justify-center overflow-hidden rounded-[12px]"
                        style={{ width: "100%", background: panelBg, border: `1px solid ${theme.node.stroke}` }}
                    >
                        {meta ? (
                            <div
                                className="relative"
                                style={{ width: Math.max(1, frameW), height: Math.max(1, frameH), border: stageBorder, borderRadius: 2, background: "#ffffff", boxShadow: "0 10px 30px rgba(0,0,0,.22)" }}
                            >
                                <div
                                    className="absolute overflow-hidden"
                                    style={{ left: edges.left * scale, top: edges.top * scale, width: Math.max(1, innerW * scale), height: Math.max(1, innerH * scale), cursor: cursorFor("body"), touchAction: "none" }}
                                    onPointerDown={startDrag("body")}
                                >
                                    <img src={dataUrl} alt="" className="h-full w-full object-fill select-none" draggable={false} />
                                </div>
                                {renderHandle("nw", 0, 0)}
                                {renderHandle("n", frameW / 2, 0)}
                                {renderHandle("ne", frameW, 0)}
                                {renderHandle("e", frameW, frameH / 2)}
                                {renderHandle("se", frameW, frameH)}
                                {renderHandle("s", frameW / 2, frameH)}
                                {renderHandle("sw", 0, frameH)}
                                {renderHandle("w", 0, frameH / 2)}
                            </div>
                        ) : (
                            <span className="text-xs" style={{ color: theme.node.placeholder }}>{t("canvas.editors.outpaintLoading")}</span>
                        )}

                        {/* 舞台内左下角磨砂尺寸遥测胶囊（对齐 AI 超分 / 去背景 / AI 多角度 / AI 打光） */}
                        {meta ? (
                            <Tooltip
                                placement="topLeft"
                                title={
                                    sendScale < 1
                                        ? `${t("canvas.editors.outpaintOrigSize")} ${origW}×${origH} · ${t("canvas.editors.outpaintOutputSize")} ${outputW}×${outputH} · ${t("canvas.editors.outpaintSendSize")} ${sendW}×${sendH}`
                                        : `${t("canvas.editors.outpaintOrigSize")} ${origW}×${origH} · ${t("canvas.editors.outpaintOutputSize")} ${outputW}×${outputH}`
                                }
                            >
                                <div
                                    className="absolute bottom-2.5 left-2.5 z-10 flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums"
                                    style={{
                                        backgroundColor: "rgba(18,18,20,0.72)",
                                        border: "1px solid rgba(255,255,255,0.12)",
                                        backdropFilter: "blur(8px)",
                                        color: "#f5f5f5",
                                    }}
                                >
                                    <span className="opacity-75">{origW}×{origH}</span>
                                    {hasExpansion ? (
                                        <>
                                            <span className="opacity-45">→</span>
                                            <span>{outputW}×{outputH}</span>
                                        </>
                                    ) : null}
                                </div>
                            </Tooltip>
                        ) : null}
                    </div>

                    {/* 右侧：与画布节点参数面板 100% 同源的共享原语（SettingsAspectTile + SettingsSegmented 滑动微动效） */}
                    <div className="flex h-[436px] flex-col justify-between gap-3">
                        <div className="flex min-h-0 flex-1 flex-col gap-3">
                            {/* 1. 比例（6 项单行满排，带精准比例小框图标，与画布节点同款） */}
                            <SettingsSection title={t("canvas.editors.aspectLabel")}>
                                <div className="grid grid-cols-6 gap-[5px]">
                                    {ASPECT_PRESETS.map((preset) => {
                                        const [rw, rh] = preset === "orig" ? [0, 0] : preset.split(":").map(Number);
                                        return (
                                            <SettingsAspectTile
                                                key={preset}
                                                selected={aspectPreset === preset}
                                                label={preset === "orig" ? t("canvas.editors.aspectOrig") : preset}
                                                ratioWidth={rw}
                                                ratioHeight={rh}
                                                compact
                                                onClick={() => applyTarget(preset)}
                                            />
                                        );
                                    })}
                                </div>
                            </SettingsSection>

                            {/* 2. 质量 & 分辨率（按当前模型 imageSpec 动态显隐） */}
                            {qualityItems && qualityItems.length > 0 ? (
                                <SettingsSection title={t("canvas.editors.outpaintQuality")}>
                                    <SettingsSegmented
                                        value={activeQuality}
                                        onChange={handleQualityChange}
                                        items={qualityItems.map((item) => ({ key: item.value, label: item.label }))}
                                    />
                                </SettingsSection>
                            ) : null}
                            {resolutionItems && resolutionItems.length > 0 ? (
                                <SettingsSection title={t("canvas.editors.outpaintResolution")}>
                                    <SettingsSegmented
                                        value={activeResolution}
                                        onChange={handleResolutionChange}
                                        items={resolutionItems.map((item) => ({ key: item.value, label: item.label }))}
                                    />
                                </SettingsSection>
                            ) : null}

                            {/* 3. 提示词（自适应填满剩余高度） */}
                            <SettingsSection title={english ? "Prompt" : "提示词"} className="flex min-h-0 flex-1 flex-col">
                                <textarea
                                    className="thin-scrollbar min-h-[76px] flex-1 w-full resize-none rounded-[8px] px-3 py-2 text-xs leading-5 outline-none transition"
                                    style={{
                                        background: p.trackBg,
                                        color: p.text,
                                        border: `1px solid ${p.inputBorder}`,
                                    }}
                                    placeholder={english ? "Describe extended areas (optional)" : "描述扩展区域画面内容，可留空自动延续"}
                                    value={prompt}
                                    onChange={(event) => {
                                        setPrompt(event.target.value);
                                        setPromptDirty(true);
                                    }}
                                />
                            </SettingsSection>
                        </div>

                        {/* 4. 模型选择 */}
                        {config ? (
                            <SettingsSection title={t("canvas.editors.outpaintModel")}>
                                <ModelPicker
                                    modelScope="builtin"
                                    config={config}
                                    value={modelValue}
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
        </Modal>
    );
}
