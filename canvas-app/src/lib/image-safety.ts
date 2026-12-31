/**
 * 提示词敏感内容判定（2026-11-14，提示词库「隐藏敏感内容」用）。
 *
 * 主方案 = **关键词匹配**（标题/描述/标签含 NSFW/内衣/比基尼等即判敏感）：
 * 全量 1374 条实测命中 9 条、零误杀——本库的敏感提示词标题都自带标记或关键词。
 *
 * 备用方案 = 肤色像素占比（computeSkinRatio，阈值 0.45）：**已实测否决**——
 * 全量扫描 375 条命中（23%）里混着大量米色调手绘插画/流程图误杀（旅行手账 0.88、
 * 3D 办公室 0.91、生物标本 0.94），且加纹理判别也无法分离（手绘笔触纹理度 0.44
 * 高于真人照片 0.40）。保留导出仅作参考，页面当前不使用。
 */

/** localStorage 开关键（提示词页读、设置页写，storage 事件跨文档同步）。 */
export const PROMPTS_HIDE_SENSITIVE_KEY = "infinite-canvas:prompts-hide-sensitive";

/**
 * 同文档同步事件：storage 事件只在「其它文档」写入时触发，设置弹窗与提示词页常在同一文档内，
 * 因此写入侧额外派发该事件，页面监听它才能立刻生效（跨标签页仍由 storage 事件兜底）。
 */
export const PROMPTS_HIDE_SENSITIVE_EVENT = "infinite-canvas:prompts-hide-sensitive-change";

/** 敏感关键词表（大小写不敏感，匹配标题/描述/标签）。 */
export const SENSITIVE_KEYWORDS = ["nsfw", "内衣", "比基尼", "泳装", "吊带袜", "费洛蒙", "情趣", "裸", "色情", "情色", "诱惑"];

/** 文本命中敏感关键词即判敏感（关键词方案，零误杀，页面主用）。 */
export function isSensitivePromptText(parts: string[]): boolean {
    const text = parts.join(" ").toLowerCase();
    return SENSITIVE_KEYWORDS.some((k) => text.includes(k));
}

/** 判定为敏感的肤色像素占比阈值（肤色方案已否决，仅备用）。 */
export const SENSITIVE_SKIN_RATIO = 0.45;

/** 检测结果缓存（按封面 URL），同一会话内不重复分析。 */
const ratioCache = new Map<string, number>();

/** 肤色像素判定：RGB 规则覆盖浅色/深色肤色，再加高亮肤色段（近拍泛白）。 */
function isSkinPixel(r: number, g: number, b: number): boolean {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const basic = r > 95 && g > 40 && b > 20 && r > g && r > b && max - min > 15;
    const brightSkin = (r + g + b) > 250 && r > 200 && g > 170 && b > 140 && max - min > 15 && r - g > 10;
    return basic || brightSkin;
}

/** 计算封面图的肤色像素占比（0~1）；跨域污染/加载失败返回 -1 表示未知。 */
export async function computeSkinRatio(src: string): Promise<number> {
    if (!src) return -1;
    const cached = ratioCache.get(src);
    if (cached !== undefined) return cached;
    try {
        const res = await fetch(src);
        if (!res.ok) return -1;
        const blob = await res.blob();
        const bitmap = await createImageBitmap(blob);
        // 缩到 96px 分析：像素级噪声抹平，速度够快（单张 <5ms）
        const maxDim = Math.max(bitmap.width, bitmap.height);
        const scale = maxDim > 96 ? 96 / maxDim : 1;
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
            bitmap.close();
            return -1;
        }
        ctx.drawImage(bitmap, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        let skin = 0;
        const total = w * h;
        for (let i = 0; i < data.length; i += 4) {
            if (isSkinPixel(data[i], data[i + 1], data[i + 2])) skin += 1;
        }
        bitmap.close();
        const ratio = total > 0 ? skin / total : -1;
        ratioCache.set(src, ratio);
        return ratio;
    } catch {
        return -1;
    }
}
