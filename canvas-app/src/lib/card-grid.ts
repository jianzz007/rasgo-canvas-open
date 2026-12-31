/**
 * 全站卡片网格统一缩放尺度（方案 A · 参照 Pinterest 目标卡宽驱动，取消 5/6/8 列硬封顶）：
 *
 * 1. 媒体视觉卡（创作页灵感区 / 提示词库 / 生图工作台 / 我的资产 / 生成历史）：
 *    - 最小列宽 216px，单卡稳定落在 ~216–265px（波动 < 15%）；
 *    - 窄窗（>= 448px）至少保 2 列，2K / 4K 及浏览器缩小至 67% 时自动平滑增列（9–15+ 列），永不拉胖变形；
 *    - 列/行间距统一：窄屏 12px（gap-3），常规/大屏 16px（gap-4）。
 * 2. 技能内容卡（技能中心）：
 *    - 封面 + 标题 + 简介需要更充裕横向空间，最小列宽 260px，同款 12px/16px 间距，取消 5 列硬封顶。
 * 3. 使用 `auto-fill`（而非 `auto-fit`），确保只有 1–2 张卡片时也保持标准卡宽，不被撑满整行。
 */

export const MEDIA_CARD_MIN_WIDTH = 216;
export const MEDIA_CARD_MOBILE_MIN_WIDTH = 152;
export const SKILL_CARD_MIN_WIDTH = 260;
const MEDIA_CARD_GAP = 16;
const MEDIA_CARD_MOBILE_GAP = 10;

/** JS 瀑布流列数公式：桌面端维持 216px 口径，移动端（<640px）按 152px 保证 340px+ 手机稳定 2 列。 */
export function resolveMediaColumnCount(width: number): number {
    if (width < 640) {
        if (width < MEDIA_CARD_MOBILE_MIN_WIDTH * 2 + MEDIA_CARD_MOBILE_GAP) return 1;
        return Math.max(2, Math.floor((width + MEDIA_CARD_MOBILE_GAP) / (MEDIA_CARD_MOBILE_MIN_WIDTH + MEDIA_CARD_MOBILE_GAP)));
    }
    if (width < MEDIA_CARD_MIN_WIDTH * 2 + MEDIA_CARD_GAP) return 1;
    return Math.max(2, Math.floor((width + MEDIA_CARD_GAP) / (MEDIA_CARD_MIN_WIDTH + MEDIA_CARD_GAP)));
}

/** 媒体视觉卡通用网格类（生图工作台 / 我的资产 / 生成历史 共用）。 */
export const MEDIA_CARD_GRID_CLASS =
    "grid gap-2.5 sm:gap-4 grid-cols-[repeat(auto-fill,minmax(min(100%,152px),1fr))] sm:grid-cols-[repeat(auto-fill,minmax(min(100%,216px),1fr))]";

/** 技能中心卡片网格类（内容型卡片移动端 160px 双列，桌面 260px，纯容器自适应）。 */
export const SKILL_CARD_GRID_CLASS =
    "grid gap-2.5 sm:gap-4 grid-cols-[repeat(auto-fill,minmax(min(100%,160px),1fr))] sm:grid-cols-[repeat(auto-fill,minmax(min(100%,260px),1fr))]";
