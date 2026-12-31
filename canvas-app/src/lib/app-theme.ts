import type { ThemeConfig } from "antd";
import { theme as antdTheme } from "antd";

const neutral = {
    light: {
        primary: "#171717",
        primaryHover: "#262626",
        primaryText: "#ffffff",
        elevatedBg: "#ffffff",
        containerBg: "#ffffff",
        border: "rgba(0, 0, 0, 0.09)",
        borderSecondary: "rgba(0, 0, 0, 0.06)",
        itemHoverBg: "rgba(23, 23, 23, 0.055)",
        itemSelectedBg: "rgba(23, 23, 23, 0.09)",
        itemSelectedHoverBg: "rgba(23, 23, 23, 0.13)",
        itemText: "#171717",
        tableSelectedBg: "rgba(17, 17, 17, 0.04)",
        tableSelectedHoverBg: "rgba(17, 17, 17, 0.07)",
        trackBg: "rgba(0, 0, 0, 0.048)",
        thumbBg: "#ffffff",
        focusShadow: "0 0 0 2px rgba(23, 23, 23, 0.08)",
    },
    dark: {
        primary: "#f3f4f6",
        primaryHover: "#e2e4e9",
        primaryText: "#15161a",
        elevatedBg: "#18191e",
        containerBg: "#18191e",
        border: "rgba(255, 255, 255, 0.10)",
        borderSecondary: "rgba(255, 255, 255, 0.07)",
        itemHoverBg: "rgba(255, 255, 255, 0.06)",
        itemSelectedBg: "rgba(255, 255, 255, 0.105)",
        itemSelectedHoverBg: "rgba(255, 255, 255, 0.14)",
        itemText: "#eceef2",
        tableSelectedBg: "rgba(255, 255, 255, 0.06)",
        tableSelectedHoverBg: "rgba(255, 255, 255, 0.095)",
        trackBg: "rgba(255, 255, 255, 0.05)",
        thumbBg: "#3b3e47",
        focusShadow: "0 0 0 2px rgba(255, 255, 255, 0.12)",
    },
};

/**
 * 全站 Ant Design 主题基线：统一收口到 shadcn/ui 现代中性灰规范
 * （8px 主控件圆角、6px 次级圆角、12px 弹窗/卡片圆角、细描边、柔和凹槽滑块）。
 */
export function getAntThemeConfig(dark: boolean): ThemeConfig {
    const color = dark ? neutral.dark : neutral.light;

    return {
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        cssVar: { key: dark ? "infinite-canvas-dark" : "infinite-canvas-light" },
        token: {
            colorPrimary: color.primary,
            colorInfo: color.primary,
            colorLink: color.primary,
            colorLinkHover: color.primaryHover,
            colorLinkActive: color.primary,
            colorTextLightSolid: color.primaryText,
            colorBgElevated: color.elevatedBg,
            colorBgContainer: color.containerBg,
            colorBorder: color.border,
            colorBorderSecondary: color.borderSecondary,
            controlItemBgHover: color.itemHoverBg,
            controlItemBgActive: color.itemSelectedBg,
            controlItemBgActiveHover: color.itemSelectedHoverBg,
            borderRadius: 8,
            borderRadiusSM: 6,
            borderRadiusLG: 12,
            borderRadiusXS: 4,
            controlOutlineWidth: 1,
            controlOutline: dark ? "rgba(255, 255, 255, 0.14)" : "rgba(23, 23, 23, 0.10)",
            boxShadowSecondary: dark
                ? "0 6px 16px -4px rgba(0, 0, 0, 0.45), 0 2px 6px -2px rgba(0, 0, 0, 0.30), 0 0 0 1px rgba(255, 255, 255, 0.09)"
                : "0 6px 16px -4px rgba(0, 0, 0, 0.10), 0 2px 6px -2px rgba(0, 0, 0, 0.06), 0 0 0 1px rgba(0, 0, 0, 0.06)",
        },
        components: {
            Button: {
                primaryShadow: "none",
                defaultShadow: "none",
                dangerShadow: "none",
                borderRadius: 8,
                borderRadiusSM: 6,
                borderRadiusLG: 8,
                defaultBorderColor: color.border,
                defaultBg: dark ? "rgba(255, 255, 255, 0.04)" : "#ffffff",
                defaultHoverBg: dark ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.04)",
                defaultHoverBorderColor: dark ? "rgba(255, 255, 255, 0.26)" : "rgba(0, 0, 0, 0.24)",
            },
            Input: {
                borderRadius: 8,
                borderRadiusSM: 6,
                borderRadiusLG: 8,
                activeShadow: color.focusShadow,
                hoverBorderColor: dark ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.22)",
                activeBorderColor: dark ? "rgba(255, 255, 255, 0.30)" : "rgba(0, 0, 0, 0.30)",
            },
            Select: {
                borderRadius: 8,
                borderRadiusSM: 6,
                borderRadiusLG: 8,
                optionActiveBg: color.itemHoverBg,
                optionSelectedBg: color.itemSelectedBg,
                optionSelectedColor: color.itemText,
            },
            Segmented: {
                trackBg: color.trackBg,
                itemSelectedBg: color.thumbBg,
                itemSelectedColor: dark ? "#ffffff" : color.itemText,
                itemColor: dark ? "#a1a1a1" : "#737373",
                itemHoverColor: dark ? "#f5f5f5" : color.itemText,
                itemHoverBg: dark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.04)",
                borderRadius: 8,
                borderRadiusSM: 6,
                borderRadiusXS: 5,
            },
            Modal: {
                borderRadiusLG: 12,
                contentBg: color.elevatedBg,
                headerBg: color.elevatedBg,
                footerBg: color.elevatedBg,
            },
            Drawer: {
                colorBgElevated: color.elevatedBg,
            },
            Dropdown: {
                borderRadiusLG: 10,
                borderRadiusSM: 6,
                colorBgElevated: color.elevatedBg,
                colorText: color.itemText,
                controlItemBgHover: color.itemHoverBg,
                controlItemBgActive: color.itemSelectedBg,
                controlItemBgActiveHover: color.itemSelectedHoverBg,
            },
            Menu: {
                itemBorderRadius: 6,
                popupBg: color.elevatedBg,
                itemActiveBg: color.itemSelectedBg,
                itemHoverBg: color.itemHoverBg,
                itemSelectedBg: color.itemSelectedBg,
                itemSelectedColor: color.itemText,
                darkPopupBg: neutral.dark.elevatedBg,
                darkItemHoverBg: neutral.dark.itemHoverBg,
                darkItemSelectedBg: neutral.dark.itemSelectedBg,
                darkItemSelectedColor: neutral.dark.itemText,
            },
            Popover: {
                borderRadiusLG: 10,
                colorBgElevated: color.elevatedBg,
            },
            Tabs: {
                inkBarColor: color.primary,
                itemSelectedColor: color.itemText,
                itemHoverColor: color.itemText,
                itemColor: dark ? "#a1a1a1" : "#737373",
            },
            Tag: {
                borderRadiusSM: 6,
            },
            Tooltip: {
                borderRadius: 8,
                colorBgSpotlight: dark ? "#1f2229" : "#171717",
                colorTextLightSolid: "#eceef2",
            },
            Table: {
                borderRadiusLG: 10,
                rowSelectedBg: color.tableSelectedBg,
                rowSelectedHoverBg: color.tableSelectedHoverBg,
                headerBg: dark ? "rgba(255, 255, 255, 0.03)" : "rgba(0, 0, 0, 0.02)",
            },
            // 图片预览层（antd Image preview / 节点放大预览 / 对话缩略图点开）：
            // 该层始终是「深色蒙版 + 浅色图标」，显式把预览层图标钉死为白底半透明。
            Image: {
                previewOperationColor: "rgba(255, 255, 255, 0.65)",
                previewOperationHoverColor: "rgba(255, 255, 255, 0.85)",
                previewOperationColorDisabled: "rgba(255, 255, 255, 0.25)",
            },
        },
    };
}
