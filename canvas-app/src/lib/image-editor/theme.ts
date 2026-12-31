import { canvasThemes, type CanvasColorTheme } from "@/lib/canvas-theme";

/**
 * Filerobot 编辑器的主题（2026-11-15）。
 *
 * 它用 `@scaleflex/ui` 的 palette token 上色，默认是**蓝色强调色 + 冷灰底**，和本项目
 * 「纯中性灰 + 选中反色」不是一套。这里按 `canvasThemes` 的灰阶把 token 映射过去：
 * - 浅色：画布底 #f5f5f5、面板 #ffffff、强调 = 墨色 #171717（与选中态一致，不用蓝）
 * - 深色：画布底 #0d0d0d、面板 #1a1a1a、强调 = 纸色 #fafafa（按钮文字反过来用深色）
 *
 * token 名来自 `@scaleflex/ui/utils/types/palette/color.js`（`Color` 枚举），不是自造的。
 * 只覆盖会真正影响观感的那些；`extra-*` / 渐变 / 阴影保留默认（它们是遮罩与边缘渐隐，跟灰阶无关）。
 */

const FONT_FAMILY = '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

const lightPalette: Record<string, string> = {
    // 文字
    "txt-primary": "#262626",
    "txt-secondary": "#737373",
    "txt-secondary-invert": "#fafafa",
    "txt-placeholder": "#a3a3a3",
    "txt-warning": "#525252",
    "txt-error": "#b91c1c",
    "txt-info": "#0369a1",

    // 强调色：项目里「选中 = 反色」，所以用墨色而不是蓝
    "accent-primary": "#171717",
    "accent-primary-hover": "#262626",
    "accent-primary-active": "#000000",
    "accent-primary-disabled": "#e5e5e5",
    "accent-secondary-disabled": "#fafafa",
    "accent-stateless": "#171717",
    "accent-stateless_0_4_opacity": "rgba(23,23,23,.40)",
    "accent_0_5_5_opacity": "rgba(23,23,23,.55)",
    "accent_0_5_opacity": "rgba(23,23,23,.05)",
    "accent_0_7_opacity": "rgba(23,23,23,.70)",
    "accent_1_2_opacity": "rgba(23,23,23,.12)",
    "accent_1_8_opacity": "rgba(23,23,23,.18)",
    "accent_2_8_opacity": "rgba(23,23,23,.28)",
    "accent_4_0_opacity": "rgba(23,23,23,.40)",

    // 背景
    "bg-grey": "#e5e5e5",
    "bg-stateless": "#ffffff",
    "bg-active": "#e5e5e5",
    "bg-base-light": "#f0f0f0",
    "bg-base-medium": "#e5e5e5",
    "bg-primary": "#f5f5f5",
    "bg-primary-light": "#fafafa",
    "bg-primary-hover": "#f0f0f0",
    "bg-primary-active": "#404040",
    "bg-primary-stateless": "#d4d4d4",
    "bg-primary-0-5-opacity": "rgba(255,255,255,.50)",
    "bg-secondary": "#ffffff",
    "bg-hover": "#f5f5f5",
    "bg-green": "#ecfdf5",
    "bg-green-medium": "#d1fae5",
    "bg-blue": "#eff6ff",
    "bg-red": "#fef2f2",
    "bg-red-light": "#fef2f2",
    "background-red-medium": "#fee2e2",
    "bg-orange": "#f5f5f5",
    // 确认弹窗里图标底圈的「警示底色」：包里写死用 orange-0-1-overlay，
    // 产品规范没有黄/橙，压成中性墨色浅底。
    "orange-0-1-overlay": "rgba(23,23,23,.07)",
    "bg-tooltip": "#262626",

    // 图标
    "icon-primary": "#525252",
    "icons-primary-opacity-0-6": "rgba(82,82,82,.60)",
    "icons-secondary": "#a3a3a3",
    "icons-placeholder": "#d4d4d4",
    "icons-invert": "#ffffff",
    "icons-muted": "#a3a3a3",
    "icons-primary-hover": "#171717",
    "icons-secondary-hover": "#525252",

    // 按钮
    "btn-primary-text": "#fafafa",
    "btn-primary-text-0-6": "rgba(250,250,250,.60)",
    "btn-primary-text-0-4": "rgba(250,250,250,.40)",
    "btn-disabled-text": "#a3a3a3",
    "btn-secondary-text": "#262626",

    // 链接
    "link-primary": "#525252",
    "link-stateless": "#525252",
    "link-hover": "#171717",
    "link-active": "#171717",
    "link-muted": "#a3a3a3",

    // 描边
    "borders-primary": "#d4d4d4",
    "borders-primary-hover": "#a3a3a3",
    "borders-secondary": "#e5e5e5",
    "borders-strong": "#d4d4d4",
    "borders-invert": "#525252",
    "border-hover-bottom": "rgba(23,23,23,.18)",
    "border-active-bottom": "#171717",
    "border-primary-stateless": "#d4d4d4",
    "borders-disabled": "rgba(23,23,23,.40)",
    "borders-button": "#a3a3a3",
    "borders-item": "#e5e5e5",
    "borders-base-light": "#e5e5e5",
    "borders-base-medium": "#d4d4d4",

    // 选中项
    "active-secondary": "#e5e5e5",
    "active-secondary-hover": "#f0f0f0",
    tag: "#e5e5e5",

    // 边缘渐隐（默认是白色渐变，深色下会糊成白雾）
    "gradient-right": "linear-gradient(270deg, #ffffff 1.56%, rgba(255,255,255,.89) 52.4%, rgba(255,255,255,.53) 76.04%, rgba(255,255,255,0) 100%)",
    "gradient-right-active": "linear-gradient(270deg, #f0f0f0 1.56%, #f0f0f0 52.4%, rgba(240,240,240,.53) 76.04%, rgba(240,240,240,0) 100%)",
    "gradient-right-hover": "linear-gradient(270deg, #f5f5f5 1.56%, #f5f5f5 52.4%, rgba(245,245,245,.53) 76.04%, rgba(245,245,245,0) 100%)",

    // 阴影（默认带蓝调，换成中性墨色）
    "light-shadow": "rgba(23,23,23,.06)",
    "medium-shadow": "rgba(23,23,23,.10)",
    "large-shadow": "rgba(23,23,23,.14)",
    "x-large-shadow": "rgba(23,23,23,.20)",


    // 状态
    "states-error-disabled-text": "#a3a3a3",
    error: "#b91c1c",
    "error-0-28-opacity": "rgba(185,28,28,.28)",
    "error-0-12-opacity": "rgba(185,28,28,.12)",
    "error-hover": "#991b1b",
    "error-active": "#7f1d1d",
    success: "#15803d",
    "success-hover": "#166534",
    "success-Active": "#14532d",
    // 警示色统一成产品的「选中反色」：确认按钮跟主按钮同色，不用黄
    warning: "#171717",
    "warning-hover": "#262626",
    "warning-active": "#000000",
    info: "#0369a1",
};

const darkPalette: Record<string, string> = {
    // 文字（用的是项目深色节点的灰阶：标题 #f5f5f5、次要 #a3a3a3）
    "txt-primary": "#f5f5f5",
    "txt-secondary": "#a3a3a3",
    "txt-secondary-invert": "#171717",
    "txt-placeholder": "#737373",
    "txt-warning": "#d4d4d4",
    "txt-error": "#f87171",
    "txt-info": "#60a5fa",

    // 强调色反过来用纸色：深色下「选中 = 白」，按钮文字压深
    "accent-primary": "#fafafa",
    "accent-primary-hover": "#e5e5e5",
    "accent-primary-active": "#d4d4d4",
    "accent-primary-disabled": "#404040",
    "accent-secondary-disabled": "#262626",
    "accent-stateless": "#fafafa",
    "accent-stateless_0_4_opacity": "rgba(250,250,250,.40)",
    "accent_0_5_5_opacity": "rgba(250,250,250,.55)",
    "accent_0_5_opacity": "rgba(250,250,250,.06)",
    "accent_0_7_opacity": "rgba(250,250,250,.70)",
    "accent_1_2_opacity": "rgba(250,250,250,.12)",
    "accent_1_8_opacity": "rgba(250,250,250,.18)",
    "accent_2_8_opacity": "rgba(250,250,250,.28)",
    "accent_4_0_opacity": "rgba(250,250,250,.40)",

    // 背景
    "bg-grey": "#404040",
    "bg-stateless": "#1a1a1a",
    "bg-active": "#3f3f3f",
    "bg-base-light": "#262626",
    "bg-base-medium": "#3f3f3f",
    "bg-primary": "#0d0d0d",
    "bg-primary-light": "#1a1a1a",
    "bg-primary-hover": "#262626",
    "bg-primary-active": "#525252",
    "bg-primary-stateless": "#525252",
    "bg-primary-0-5-opacity": "rgba(13,13,13,.50)",
    "bg-secondary": "#1a1a1a",
    "bg-hover": "#262626",
    "bg-green": "#0f2a1c",
    "bg-green-medium": "#123524",
    "bg-blue": "#0f1d2b",
    "bg-red": "#2a1113",
    "bg-red-light": "#2a1113",
    "background-red-medium": "#3a1518",
    "bg-orange": "#262626",
    // 见浅色同名 token：警示图标底圈压成中性亮灰，别用橙黄
    "orange-0-1-overlay": "rgba(250,250,250,.10)",
    "bg-tooltip": "#404040",

    // 图标
    "icon-primary": "#d4d4d4",
    "icons-primary-opacity-0-6": "rgba(212,212,212,.60)",
    "icons-secondary": "#a3a3a3",
    "icons-placeholder": "#525252",
    "icons-invert": "#171717",
    "icons-muted": "#a3a3a3",
    "icons-primary-hover": "#fafafa",
    "icons-secondary-hover": "#d4d4d4",

    // 按钮
    "btn-primary-text": "#171717",
    "btn-primary-text-0-6": "rgba(23,23,23,.60)",
    "btn-primary-text-0-4": "rgba(23,23,23,.40)",
    "btn-disabled-text": "#737373",
    "btn-secondary-text": "#f5f5f5",

    // 链接
    "link-primary": "#d4d4d4",
    "link-stateless": "#d4d4d4",
    "link-hover": "#fafafa",
    "link-active": "#fafafa",
    "link-muted": "#737373",

    // 描边
    "borders-primary": "#404040",
    "borders-primary-hover": "#a3a3a3",
    "borders-secondary": "#262626",
    "borders-strong": "#525252",
    "borders-invert": "#d4d4d4",
    "border-hover-bottom": "rgba(250,250,250,.18)",
    "border-active-bottom": "#fafafa",
    "border-primary-stateless": "#404040",
    "borders-disabled": "rgba(250,250,250,.40)",
    "borders-button": "#737373",
    "borders-item": "#262626",
    "borders-base-light": "#262626",
    "borders-base-medium": "#404040",

    // 选中项
    "active-secondary": "#3f3f3f",
    "active-secondary-hover": "#404040",
    tag: "#3f3f3f",

    // 边缘渐隐：默认是白色渐变，深色下会在面板右缘糊出一条白雾，必须换成面板色
    "gradient-right": "linear-gradient(270deg, #1a1a1a 1.56%, rgba(26,26,26,.89) 52.4%, rgba(26,26,26,.53) 76.04%, rgba(26,26,26,0) 100%)",
    "gradient-right-active": "linear-gradient(270deg, #262626 1.56%, #262626 52.4%, rgba(38,38,38,.53) 76.04%, rgba(38,38,38,0) 100%)",
    "gradient-right-hover": "linear-gradient(270deg, #1f1f1f 1.56%, #1f1f1f 52.4%, rgba(31,31,31,.53) 76.04%, rgba(31,31,31,0) 100%)",

    // 遮罩/阴影：默认是半透明蓝灰，深色下一律压成纯黑
    "extra-0-3-overlay": "rgba(0,0,0,.45)",
    "extra-0-5-overlay": "rgba(0,0,0,.60)",
    "extra-0-7-overlay": "rgba(0,0,0,.75)",
    "extra-0-9-overlay": "rgba(0,0,0,.90)",
    "light-shadow": "rgba(0,0,0,.40)",
    "medium-shadow": "rgba(0,0,0,.50)",
    "large-shadow": "rgba(0,0,0,.60)",
    "x-large-shadow": "rgba(0,0,0,.70)",


    // 状态
    "states-error-disabled-text": "#737373",
    error: "#f87171",
    "error-0-28-opacity": "rgba(248,113,113,.28)",
    "error-0-12-opacity": "rgba(248,113,113,.12)",
    "error-hover": "#ef4444",
    "error-active": "#dc2626",
    success: "#4ade80",
    "success-hover": "#22c55e",
    "success-Active": "#16a34a",
    // 警示色同浅色：深色下用纸色（与深色主按钮一致），不用黄
    warning: "#fafafa",
    "warning-hover": "#e5e5e5",
    "warning-active": "#d4d4d4",
    info: "#60a5fa",
};

export function imageEditorTheme(mode: CanvasColorTheme) {
    return {
        palette: mode === "dark" ? darkPalette : lightPalette,
        typography: { fontFamily: FONT_FAMILY },
    };
}

/** 编辑器的底色：跟随画布底色，避免弹层里露出默认的冷灰。 */
export function imageEditorSurface(mode: CanvasColorTheme) {
    return canvasThemes[mode].canvas.background;
}