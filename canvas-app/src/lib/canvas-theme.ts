export type CanvasColorTheme = "light" | "dark";
export type CanvasBackgroundMode = "dots" | "lines" | "blank";

/**
 * 画布色板（2026-11-14 色板统一：暖石系 → 纯中性灰，对标即梦）。
 * 层次结构保持与原 stone 版一致：画布底最沉、面板/工具栏亮一档、选中态反色。
 * 灰阶一律用 Tailwind neutral 同值（#fafafa/#f5f5f5/#e5e5e5/#d4d4d4/#a3a3a3/#737373/#525252/#404040/#262626/#171717）。
 */
export const canvasThemes = {
    light: {
        canvas: {
            background: "#f5f5f5",
            dot: "rgba(82,82,82,.28)",
            line: "rgba(82,82,82,.12)",
            selectionStroke: "#171717",
            selectionFill: "rgba(23,23,23,.06)",
        },
        node: {
            label: "#525252",
            fill: "#e5e5e5",
            panel: "#ffffff",
            stroke: "rgba(23,23,23,.12)",
            activeStroke: "#171717",
            placeholder: "#737373",
            text: "#262626",
            muted: "#737373",
            faint: "#a3a3a3",
            /**
             * 生成中节点上那条扫光的颜色。
             *
             * 用户 2026-09-20 指定深色用**白**。浅色下白色扫光几乎看不见 ——
             * 浅色卡底 `#e5e5e5` 本身已经很亮，白点扫过去没有对比 ——
             * 所以浅色改用产品自己的墨色（与 `activeStroke` 同值）。
             * 这个取舍记在 `生成节点流动背景方案-2026-09-20.md` §8.4，仍待用户拍板。
             */
            loadingWave: "#171717",
            /**
             * 生成中右下角那枚胶囊（链路文案 + 百分比）的描边与底色。
             *
             * 底色是**半透明**的，配 `backdrop-filter: blur()` 把下面的点阵糊成一层雾，
             * 数字因此始终清晰（用户 2026-09-20 在六个方案里选的「2 磨砂」）。
             * 描边只给 0.20 上下的透明度，浅色下不会抢卡片的边框。
             */
            loadingPillLine: "rgba(23,23,23,.20)",
            loadingPillFill: "rgba(255,255,255,.62)",
        },
        toolbar: {
            panel: "rgba(255,255,255,.86)",
            border: "rgba(23,23,23,.10)",
            item: "#525252",
            itemHover: "#e5e5e5",
            activeBg: "#e5e5e5",
            activeText: "#262626",
        },
        chat: {
            // 用户消息气泡：比面板底**深一档**的中性半透明底（旧值与面板底几乎同色，只靠 1px
            // 描边辨认——2026-10-25 用户报「不够美观」后加的对比层）。按主题给内联值，不用 dark: 变体。
            userBubble: "rgba(38,38,38,.07)",
            // 工具调用等系统事件卡的极轻底色：透明底在浅色画布上只有描边可辨，加一点填充出层次。
            cardBg: "rgba(38,38,38,.028)",
        },
    },
    dark: {
        canvas: {
            background: "#0c0d10",
            dot: "rgba(236,238,242,.20)",
            line: "rgba(236,238,242,.09)",
            selectionStroke: "#f3f4f6",
            selectionFill: "rgba(243,244,246,.09)",
        },
        node: {
            label: "#d3d7e0",
            fill: "#18191e",
            panel: "#18191e",
            stroke: "rgba(255,255,255,.10)",
            activeStroke: "#f3f4f6",
            placeholder: "#9ba0ad",
            text: "#eceef2",
            muted: "#b8bdc9",
            faint: "#7d8392",
            /** 深色主题下扫光是纯白，用户 2026-09-20 指定。 */
            loadingWave: "#ffffff",
            /** 见浅色主题里同名 token 的说明。深色底用纸色描边，比墨色可见。 */
            loadingPillLine: "rgba(236,238,242,.22)",
            loadingPillFill: "rgba(12,13,16,.58)",
        },
        toolbar: {
            panel: "rgba(24,25,30,.84)",
            border: "rgba(255,255,255,.10)",
            item: "#c6cad4",
            itemHover: "rgba(255,255,255,.075)",
            activeBg: "rgba(255,255,255,.13)",
            activeText: "#f3f4f6",
        },
        chat: {
            // 与 light 同义：深色面板底上用户气泡用**亮一档**的中性半透明底。
            userBubble: "rgba(236,238,242,.085)",
            cardBg: "rgba(236,238,242,.04)",
        },
    },
} as const;

export type CanvasTheme = (typeof canvasThemes)[CanvasColorTheme];
