/**
 * 提示词标签整理（2026-11-14，用户拍板：标签行「莫名其妙英文」整理 + 中文语言显示中文）。
 *
 * 标签来自导入的 GitHub 提示词包，混有三类噪声：
 *   ① 作者署名（@xxx / LINUX DO@xxx / Wechat@xxx / 英文人名）——不是内容分类，不上筛选条；
 *   ② 模型名 / 仓库 slug（gpt-image-2 / gpt4o / nano-banana-pro / moosl/...）——同上；
 *   ③ 有意义的内容标签——白名单放行，中文语言下经 TAG_ZH_MAP 显示中文（筛选值仍用原文）。
 *
 * 原则：映射只改**显示**，不改筛选值；英文原名在英文语言下原样显示。
 */

/** 中文语言下的标签显示映射（英文原文 → 中文）。 */
export const TAG_ZH_MAP: Record<string, string> = {
    official: "官方",
    nsfw: "NSFW",
    cosplay: "角色扮演",
    advertising: "广告",
    portrait: "人像",
    "3d_cute": "3D 萌系",
    scene: "场景",
    "3d_render": "3D 渲染",
    creative: "创意",
    product: "产品",
    illustration: "插画",
    text_render: "文字渲染",
    poster: "海报",
    card: "卡片",
    food: "美食",
    logo: "Logo",
    ui: "UI 界面",
    architecture: "建筑",
    infographic: "信息图",
    character: "角色",
    photography: "摄影",
    ancient: "古风",
    "3d": "3D",
    document: "文档",
    anime: "动漫",
    anime_illustration: "动漫插画",
    product_poster: "产品海报",
    game_ui: "游戏界面",
    illustration_map: "插画地图",
    social_poster: "社交海报",
    animation: "动画",
    wuxia_history: "武侠历史",
    dance_action: "舞蹈动作",
    short_video: "短视频",
    cinematic: "电影感",
    game_scifi: "游戏科幻",
    vfx_fantasy: "特效奇幻",
    anime_adaptation: "动漫改编",
    social_dance: "社交舞蹈",
    "character-portrait": "角色肖像",
    realistic: "写实",
    tech: "科技",
    commerce: "商业",
    education: "教育",
    fashion: "时尚",
    brand: "品牌",
    travel: "旅行",
    social: "社交",
    story: "故事叙事",
    classical: "古典",
    history: "历史",
    charts: "图表",
    scenes: "场景",
    documents: "文档",
    products: "产品",
    "other use cases": "其他用途",
    featured: "精选",
    article: "文章",
    "charts & infographics": "图表与信息图",
    "photography & realism": "摄影与写实",
    "ui & interfaces": "UI 界面",
    "illustration & art": "插画与艺术",
    "products & e-commerce": "电商与产品",
    "brand & logos": "品牌与 Logo",
    "scenes & storytelling": "场景与叙事",
    "characters & people": "角色与人物",
    "posters & typography": "海报与排版",
    "nanobanana labs": "NanoBanana",
    "ai imagined": "AI 想象",
    "busy works beats": "Busy Works",
    "visual ai club": "Visual AI Club",
    "ai art gallery": "AI 艺术廊",
    "super prompts": "Super Prompts",
    "mainstream madness": "Mainstream Madness",
    "soulful ai": "Soulful Ai",
    "aniya intelligence": "Aniya Intelligence",
    "kevin tech labs": "Kevin Tech Labs",
    "popcraft ai": "Popcraft AI",
    "nano banana pro": "Nano Banana Pro",
    "dreamy digital arts": "Dreamy Digital Arts",
    "candy sculpture": "糖果雕塑",
    "harry potter": "哈利波特",
    "super pinto": "Super PINTO",
};

/** 不上筛选条的标签判定：作者署名（含 @）/ 模型名 / 仓库 slug / 无意义占位。 */
const JUNK_TAG_SET = new Set([
    "unknown",
    "unkown",
    "rezzycheck",
    "rezzycheck (sora)",
    "photis (sora)",
    "open-design",
    "original",
    "featured",
    "gpt-image-2",
    "gpt4o",
    "nano-banana-pro",
    "freestylefly",
    "freestylefly/awesome-gpt-image-2",
    "moosl/awsome-gpt-image-2-prompts",
    "-zho-",
    "ai imagined",
    "amira zairi",
    "gizakdag",
    "terry623",
    "animeai",
]);

/** chip 是否上筛选条：作者署名（含 @）/ 模型名 / 仓库 slug / 无意义占位一律不上。 */
export function isMeaningfulTag(tag: string): boolean {
    const lower = tag.toLowerCase();
    if (lower.includes("@")) {
        return false;  // 作者署名（@xxx / LINUX DO@xxx / Wechat@xxx）
    }
    if (lower.startsWith("moosl/")) {
        return false;  // 仓库 slug
    }
    return !JUNK_TAG_SET.has(lower);
}

/** 中文语言下的标签显示：有映射显示中文，无映射显示原文；英文语言显示原文。 */
export function displayTag(tag: string, zhLocale: boolean): string {
    if (!zhLocale) {
        return tag;
    }
    const mapped = TAG_ZH_MAP[tag.toLowerCase()];
    return mapped || tag;
}
