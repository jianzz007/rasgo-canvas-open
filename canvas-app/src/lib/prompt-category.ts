/**
 * 提示词单层通用分类体系（8 个核心分类 + 其他兜底）：
 * 匹配优先级按「专类优先于泛类」顺序推导；UI 展示按自然创作顺序固定排列，且「其他」始终置尾。
 */
import { PROMPT_CATEGORY_OVERRIDES } from "./prompt-category-overrides";
export type PromptCategoryKey =
    | "portrait"
    | "photo"
    | "video"
    | "illust"
    | "fig3d"
    | "poster"
    | "ecom"
    | "brand"
    | "info"
    | "other";

export const PROMPT_CATEGORY_OTHER: PromptCategoryKey = "other";

/** UI 固定展示顺序（与匹配优先级解耦，避免数量波动导致顺序漂移或「其他」跑到中间）。 */
export const PROMPT_CATEGORY_DISPLAY_ORDER: PromptCategoryKey[] = [
    "portrait",
    "photo",
    "video",
    "illust",
    "fig3d",
    "poster",
    "ecom",
    "brand",
    "info",
    "other",
];

/** 分类推导规则：专类优先于泛类（首个命中生效）。 */
export const PROMPT_CATEGORY_DEFS: { key: PromptCategoryKey; keywords: string[] }[] = [
    {
        key: "info",
        keywords: [
            "信息图", "图谱", "科普", "百科", "图解", "可视化", "思维导图", "导图",
            "图鉴", "解析图", "时间轴", "长卷", "关系图",
            "infographic", "charts", "illustration_map", "education",
        ],
    },
    {
        key: "brand",
        keywords: [
            "logo", "徽标", "图标", "icon", "印章", "标志", "篆刻", "brand",
            "ui", "界面", "网页", "web", "app", "仪表盘", "后台", "dashboard",
            "样机", "mockup", "instagram", "twitter", "game_ui", "ui & interfaces",
        ],
    },
    {
        key: "fig3d",
        keywords: [
            "3d", "手办", "潮玩", "盲盒", "立体", "微缩", "雕塑", "珠宝",
            "水晶球", "钥匙扣", "玩偶", "毛绒", "粘土", "claymation", "figure",
            "3d_cute", "3d_render", "candy sculpture",
        ],
    },
    {
        key: "ecom",
        keywords: [
            "电商", "产品", "商品", "带货", "试穿", "促销", "菜单", "奶茶", "饮料", "包装",
            "product", "advertising", "commerce", "product_poster", "products & e-commerce",
        ],
    },
    {
        key: "poster",
        keywords: [
            "海报", "poster", "封面", "cover", "banner", "展架", "kv",
            "招贴", "宣传单", "广告图", "广告海报", "广告页", "邀请函", "主视觉",
            "排版", "杂志", "报纸", "文案", "手账", "手帐", "笔记", "日志", "推文", "日记", "小报",
            "text_render", "social_poster", "posters & typography", "card", "document", "documents",
        ],
    },
    {
        key: "portrait",
        keywords: [
            "人像", "写真", "肖像", "头像", "portrait", "coser", "cosplay",
            "时尚", "模特", "发型", "试妆", "自拍", "穿搭", "街拍", "lookbook",
            "character-portrait", "characters & people", "fashion",
        ],
    },
    {
        key: "illust",
        keywords: [
            "插画", "漫画", "分镜", "手绘", "涂鸦", "卡通", "q版", "二次元",
            "动漫", "表情包", "绘本", "水彩", "水墨", "壁绘", "梗图", "条漫", "线稿", "涂鸦风",
            "古风", "武侠", "奇幻", "传统艺术", "illustration", "anime", "anime_illustration", "wuxia_history",
        ],
    },
    {
        key: "photo",
        keywords: [
            "摄影", "胶片", "ccd", "相机", "拍立得", "照片",
            "风景", "建筑", "空间", "庭园", "内景", "美食", "写实", "夜景", "室内",
            "photo", "photography", "realistic", "architecture", "food", "scene", "scenes", "travel",
        ],
    },
];

const CATEGORY_SCAN_DESC_CHARS = 200;

/**
 * brand 抢类的「有界改判」证据词（只用于 first-match 落到 brand 时纠偏）：
 * brand 在优先级里高于 poster/ecom，会把「品牌海报」「品牌包装」「菜单」这类
 * 带品牌/UI 标签但本质是版式或电商物的条目先抢走。命中 brand 后：
 *  - 带明确「版式类」证据 → poster；带明确「电商/包装类」证据 → ecom；
 *  - 两者都没有 → 维持 brand（真正的 logo/VI/图标/UI 界面不动）。
 * 只用强证据词，不含「产品/product」等过泛词，避免把品牌视觉误推去电商。
 */
const BRAND_RESCUE_POSTER = ["海报", "poster", "封面", "banner", "展架", "kv", "招贴", "宣传单", "广告图", "广告海报", "广告页", "邀请函", "主视觉", "排版", "杂志", "报纸", "小报", "推文", "卡片", "posters & typography", "typography"];
const BRAND_RESCUE_ECOM = ["电商", "商品", "带货", "试穿", "促销", "菜单", "奶茶", "饮料", "包装", "product_poster", "products & e-commerce", "packaging", "e-commerce"];

/** 「截图 / 直播 / 游戏画面」类条目归「其他」（不是品牌 UI / 海报）。"直播带货"等电商场景除外。 */
const SCREENSHOT_LIKE_RE = /截图|直播|游戏画面/;
/** 电商的「弱」通用词：只在 tags 里出现不足以判电商，需标题或其它电商/包装强证据。 */
const ECOM_WEAK_KEYWORDS = ["product", "advertising", "commerce"];

/**
 * 套模板跨类通用标签集合（UI/Poster/Commerce/Tech/Realistic/Food 这类）。
 * 有些源（如 freestylefly-gpt-image-2）给几乎每条都挂一长串这种通用词，
 * 它们只代表"话题相关"、不代表内容主类；命中关键词会把写真/插画误分进 brand/ecom/poster。
 * 规则：一条的 tags 里同时出现 ≥4 个此类通用词时，视为"模板标签"，标签不参与主判（改由 title 主导）。
 */
const TEMPLATE_GENERIC_TAGS = new Set([
    "ui", "poster", "commerce", "tech", "realistic", "food", "product", "travel", "fashion", "social", "story", "scenes", "scene",
    "minimal", "retro", "cinematic", "advertising", "card", "cover", "banner", "document", "documents",
    "photography & realism", "scenes & storytelling", "illustration", "character", "infographic", "3d", "brand",
]);
function genericTagCount(tags?: string[]): number {
    if (!tags || !tags.length) return 0;
    const seen = new Set<string>();
    for (const tag of tags) {
        const key = String(tag).trim().toLowerCase();
        if (TEMPLATE_GENERIC_TAGS.has(key)) seen.add(key);
    }
    return seen.size;
}

/**
 * 英文关键词按「词边界」匹配，中文关键词按子串匹配。
 * 中文没有词边界，子串即正确；英文若用裸子串，`ui` 会命中 quick/guide/build/huime 等词内片段、
 * `app` 会命中 happy/apparel，把大量无关条目误判进 brand（实测 2499 条里这类假命中数百条）。
 */
const ASCII_KEYWORD_RE = new Map<string, RegExp>();
function isAsciiKeyword(keyword: string): boolean {
    return /^[\x00-\x7F]+$/.test(keyword);
}
function keywordHits(haystack: string, keyword: string): boolean {
    if (!isAsciiKeyword(keyword)) return haystack.includes(keyword);
    let re = ASCII_KEYWORD_RE.get(keyword);
    if (!re) {
        const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, "i");
        ASCII_KEYWORD_RE.set(keyword, re);
    }
    return re.test(haystack);
}

/** 与 first-match 相同，但跳过 ecom（用于把「只有 product 标签」的误判电商回退到其它类）。 */
function findMatchSkippingEcom(haystack: string): PromptCategoryKey | null {
    for (const def of PROMPT_CATEGORY_DEFS) {
        if (def.key === "ecom") continue;
        if (def.keywords.some((keyword) => keywordHits(haystack, keyword))) return def.key;
    }
    return null;
}

/**
 * 单条提示词的通用分类推导（优先级：覆盖表 > 视频 > 关键词）：
 * 1. 覆盖表命中直接用；imageMode=video 直接 video；
 * 2. 套模板通用标签（tags ≥4 个跨类通用词）时标签不参与，改由 title 主导、标题无命中再用标签兜底；
 *    否则在 title + tags 中按优先级匹配，未命中再回退 description 前 N 字；
 * 3. 命中 brand 时做「有界改判」：带版式证据→poster、带电商/包装证据→ecom；含「截图」→other。
 */
export function derivePromptCategory(prompt: {
    id?: string;
    title: string;
    description?: string;
    tags?: string[];
    imageMode?: string;
    videoUrl?: string;
}): PromptCategoryKey {
    // 显式覆盖表优先级最高：命中即用，便于逐条修正具体错例而不动关键词词表。
    if (prompt.id && PROMPT_CATEGORY_OVERRIDES[prompt.id]) {
        return PROMPT_CATEGORY_OVERRIDES[prompt.id];
    }
    if (prompt.imageMode === "video" || Boolean(prompt.videoUrl)) {
        return "video";
    }
    const titleHaystack = String(prompt.title || "").toLowerCase();
    const tagsHaystack = (prompt.tags || []).join(" ").toLowerCase();
    const bothHaystack = `${titleHaystack} ${tagsHaystack}`;
    // 「视频模板」条目（标题/标签含该词）归视频：其内容是视频模板，不是静帧海报/摄影。
    if (/视频模板|video template/.test(bothHaystack)) {
        return "video";
    }
    // 套模板通用标签（≥4 个）时，标签不参与主判，改由 title 主导；标题无命中再用标签兜底。
    const isTemplateTagged = genericTagCount(prompt.tags) >= 4;
    const primaryHaystack = isTemplateTagged ? titleHaystack : bothHaystack;
    const findMatch = (hay: string): PromptCategoryKey | null => {
        for (const def of PROMPT_CATEGORY_DEFS) {
            if (def.keywords.some((keyword) => keywordHits(hay, keyword))) return def.key;
        }
        return null;
    };
    let matched = findMatch(primaryHaystack);
    if (!matched && isTemplateTagged) matched = findMatch(tagsHaystack);
    if (!matched) {
        const descHaystack = (prompt.description || "").slice(0, CATEGORY_SCAN_DESC_CHARS).toLowerCase();
        if (descHaystack) matched = findMatch(descHaystack);
    }
    // 「截图 / 直播 / 游戏画面」→ 其他（不进品牌/海报；"直播带货"等电商场景除外）。
    if (matched !== "video" && SCREENSHOT_LIKE_RE.test(bothHaystack) && !BRAND_RESCUE_ECOM.some((keyword) => keywordHits(bothHaystack, keyword))) {
        return PROMPT_CATEGORY_OTHER;
    }
    // 电商弱词（product/advertising/commerce）只出现在标签里不足以判电商：若另有更明确的类别则改判，
    // 否则保留电商（避免把 meigen 这类只有 product 标签、标题无强证据的正常电商图误丢进「其他」）。
    if (matched === "ecom") {
        const ecomKeywords = PROMPT_CATEGORY_DEFS.find((def) => def.key === "ecom")?.keywords || [];
        const strongHit = ecomKeywords.some((keyword) => !ECOM_WEAK_KEYWORDS.includes(keyword) && keywordHits(bothHaystack, keyword));
        const weakInTitle = ECOM_WEAK_KEYWORDS.some((keyword) => keywordHits(titleHaystack, keyword));
        if (!strongHit && !weakInTitle) {
            const descHaystack = (prompt.description || "").slice(0, CATEGORY_SCAN_DESC_CHARS).toLowerCase();
            const alt =
                findMatchSkippingEcom(primaryHaystack) ??
                (isTemplateTagged ? findMatchSkippingEcom(tagsHaystack) : null) ??
                (descHaystack ? findMatchSkippingEcom(descHaystack) : null);
            if (alt) matched = alt;
        }
    }
    // brand 有界改判：命中 brand 但带明确版式证据→poster、明确电商/包装证据→ecom，否则维持 brand。
    if (matched === "brand") {
        if (BRAND_RESCUE_POSTER.some((keyword) => keywordHits(bothHaystack, keyword))) return "poster";
        if (BRAND_RESCUE_ECOM.some((keyword) => keywordHits(bothHaystack, keyword))) return "ecom";
    }
    return matched ?? PROMPT_CATEGORY_OTHER;
}
