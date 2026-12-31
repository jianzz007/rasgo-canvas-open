import type { UserFeatures } from "@/services/api/auth";

export type SmartToolId =
    | "maskEdit"
    | "layerSplit"
    | "svgLayering"
    | "outpaint"
    | "superResolve"
    | "matting"
    | "angle"
    | "lighting"
    | "material";

export type SmartToolDemoMode =
    | "mask"
    | "layers"
    | "svgLayering"
    | "outpaint"
    | "splitSlider"
    | "matting"
    | "angle"
    | "lighting"
    | "material";

export type SmartToolCovers = {
    /** 静默底图 / Before 图 */
    before: string;
    /** 悬停态 / After 图 */
    after?: string;
    /** 智能分层拆出的中间主体透明层 */
    layerMid?: string;
};

export type SmartToolMeta = {
    id: SmartToolId;
    /** 复用画布既有 i18n 文案键，绝不另创文案 */
    titleKey: string;
    /** 中文兜底名称（严格与画布工具条/弹窗标题一致） */
    titleZh: string;
    /** 英文兜底名称（严格与画布工具条/弹窗标题一致） */
    titleEn: string;
    demoMode: SmartToolDemoMode;
    covers: SmartToolCovers;
    /** 画布占位加载文案类型 */
    loadingKind: "generate" | "superResolve" | "matting";
    /** 权限判据 */
    featureGate: "imageGen" | "upscale" | "matting";
};

export const SMART_TOOLS: readonly SmartToolMeta[] = [
    {
        id: "maskEdit",
        titleKey: "canvas.imageTools.maskTitle",
        titleZh: "局部修改",
        titleEn: "Local edit",
        demoMode: "mask",
        covers: {
            before: "/tool-covers/mask-before.webp",
            after: "/tool-covers/mask-after.webp",
        },
        loadingKind: "generate",
        featureGate: "imageGen",
    },
    {
        id: "layerSplit",
        titleKey: "canvas.imageTools.layerSplitTitle",
        titleZh: "智能分层",
        titleEn: "Smart layers",
        demoMode: "layers",
        covers: {
            before: "/tool-covers/layer-full.webp",
            after: "/tool-covers/layer-bg.webp",
            layerMid: "/tool-covers/layer-mid.webp",
        },
        loadingKind: "generate",
        featureGate: "imageGen",
    },
    {
        id: "svgLayering",
        titleKey: "canvas.imageTools.svgLayeringTitle",
        titleZh: "矢量编辑",
        titleEn: "Vector edit",
        demoMode: "svgLayering",
        covers: {
            before: "/tool-covers/svg-cover.jpg",
        },
        loadingKind: "generate",
        featureGate: "imageGen",
    },
    {
        id: "outpaint",
        titleKey: "canvas.editors.outpaintTitle",
        titleZh: "自由扩图",
        titleEn: "Outpaint",
        demoMode: "outpaint",
        covers: {
            before: "/tool-covers/outpaint-full.webp",
        },
        loadingKind: "generate",
        featureGate: "imageGen",
    },
    {
        id: "superResolve",
        titleKey: "canvas.editors.superResolveTitle",
        titleZh: "超清放大",
        titleEn: "Super Resolution",
        demoMode: "splitSlider",
        covers: {
            before: "/tool-covers/upscale-low.webp",
            after: "/tool-covers/upscale-hd.webp",
        },
        loadingKind: "superResolve",
        featureGate: "upscale",
    },
    {
        id: "matting",
        titleKey: "canvas.editors.mattingTitle",
        titleZh: "去除背景",
        titleEn: "Remove background",
        demoMode: "matting",
        covers: {
            before: "/tool-covers/matting-orig.webp",
            after: "/tool-covers/matting-cutout.webp",
        },
        loadingKind: "matting",
        featureGate: "matting",
    },
    {
        id: "angle",
        titleKey: "canvas.editors.angleTitle",
        titleZh: "多维视角",
        titleEn: "Multi-angle",
        demoMode: "angle",
        covers: {
            before: "/tool-covers/angle-front.webp",
            after: "/tool-covers/angle-side.webp",
        },
        loadingKind: "generate",
        featureGate: "imageGen",
    },
    {
        id: "lighting",
        titleKey: "canvas.editors.lightingTitle",
        titleZh: "自由打光",
        titleEn: "Relighting",
        demoMode: "lighting",
        covers: {
            before: "/tool-covers/lighting-flat.webp",
            after: "/tool-covers/lighting-dramatic.webp",
        },
        loadingKind: "generate",
        featureGate: "imageGen",
    },
    {
        id: "material",
        titleKey: "canvas.editors.materialTitle",
        titleZh: "材质替换",
        titleEn: "Material swap",
        demoMode: "material",
        covers: {
            before: "/tool-covers/material-before.webp",
            after: "/tool-covers/material-after.webp",
        },
        loadingKind: "generate",
        featureGate: "imageGen",
    },
] as const;

export const SMART_TOOL_BY_ID: Record<SmartToolId, SmartToolMeta> = SMART_TOOLS.reduce(
    (acc, item) => {
        acc[item.id] = item;
        return acc;
    },
    {} as Record<SmartToolId, SmartToolMeta>,
);

/** 根据账号功能权限判定工具是否可用（与生图工作台/画布保持同口径）。 */
export function isSmartToolAllowed(toolId: SmartToolId, features: UserFeatures): boolean {
    const meta = SMART_TOOL_BY_ID[toolId];
    if (!meta) return false;
    if (meta.featureGate === "upscale") return Boolean(features.upscale);
    if (meta.featureGate === "matting") return Boolean(features.matting);
    return Boolean(features.imageGen);
}
