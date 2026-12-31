/**
 * 通用审美规则正交层（craft/，借鉴 OpenDesign 第四轴设计）。
 * 纯函数模块，零 React / i18n 依赖，可直接 esbuild → node 单测。
 *
 * 与具体技能（skills）和品牌套件（brand kits）解耦：
 * 运行时按意图与技能类别按需拼装，避免每份技能重复堆砌审美纪律浪费 token。
 */

export type CraftRuleId = "composition" | "color" | "typography" | "anti-slop" | "motion";

export type CraftRuleSection = {
    id: CraftRuleId;
    title: string;
    rules: string[];
};

export const CRAFT_RULE_LIBRARY: Record<CraftRuleId, CraftRuleSection> = {
    composition: {
        id: "composition",
        title: "构图与层级",
        rules: [
            "单帧只确立 1 个视觉焦点，配角元素不超过 2 组，视线动线清晰。",
            "留足 25%–40% 负空间，不靠堆装饰填满画面；需要强调时优先放大尺度或拉高明暗反差。",
            "主体与背景保持明确景深/明度分离，避免边缘黏连。",
        ],
    },
    color: {
        id: "color",
        title: "配色克制",
        rules: [
            "遵循 60-30-10（主底色 / 辅助色 / 单一点缀色），系列作品统一色温与光向。",
            "禁止默认紫蓝/蓝青塑料渐变；高饱和色仅作小面积引导或焦点。",
            "若已绑定品牌套件，严格以品牌主色/辅色/禁用词为准，不再另起炉灶。",
        ],
    },
    typography: {
        id: "typography",
        title: "排版与可读性",
        rules: [
            "标题与正文保持明确字号反差（≥2×），文字与底色对比度充足，禁止把浅灰小字压在杂乱背景上。",
            "海报/封面单屏信息层级不超过 3 级（主标题 / 副标或卖点 / 落款），留白大于行距。",
            "全大写英文与短标题适当放宽字距，避免中文标题贴边裁切。",
        ],
    },
    "anti-slop": {
        id: "anti-slop",
        title: "反 AI 塑料感",
        rules: [
            "拒绝过度磨皮、油亮肤质、无源霓虹轮廓光与无意义的悬浮光粒子。",
            "禁止用 emoji 当设计图标；禁止编造无依据的数据指标或占位文案（Lorem / 示例文本）。",
            "保留真实材质纹理（纸纤维/织物/磨砂金属/自然噪点）与物理合理的投影。",
        ],
    },
    motion: {
        id: "motion",
        title: "动效与节奏",
        rules: [
            "每段镜头锁定开场、中段剪影、落定三态；相邻元素进场保留 30%–50% 动作重叠。",
            "运镜服务叙事而非炫技：推/拉/移保持匀速或自然缓动，避免无动机急晃与生硬切跳。",
            "字幕与口播对齐，单行字数克制，转场前后留出呼吸帧。",
        ],
    },
};

export const ALL_CRAFT_RULE_IDS: CraftRuleId[] = ["composition", "color", "typography", "anti-slop", "motion"];

const POSTER_RE = /海报|封面|详情页|主图|banner|展板|信息图|排版|文字|字体|poster|cover|infographic|slide|deck|logo/i;
const VIDEO_RE = /视频|短片|分镜|镜头|动效|片头|片尾|转场|剪辑|配音|口播|短剧|mv|video|motion|film|storyboard|shot/i;
const IMAGE_RE = /画|图|照片|插画|手办|场景|产品|肖像|写真|壁纸|设计|配色|image|photo|draw|render|design|poster|portrait/i;

/**
 * 根据本轮文本、是否存在图片/视频意图，正交挑选需要的 craft 规则 id。
 * 不相关的维度不注入，节省系统提示 token。
 */
export function inferCraftRuleIds(params: {
    text?: string;
    hasImageIntent?: boolean;
    hasVideoIntent?: boolean;
    explicitIds?: readonly CraftRuleId[];
}): CraftRuleId[] {
    const picked = new Set<CraftRuleId>(params.explicitIds || []);
    const src = String(params.text || "");
    const wantsVideo = Boolean(params.hasVideoIntent) || VIDEO_RE.test(src);
    const wantsPoster = POSTER_RE.test(src);
    const wantsImage = Boolean(params.hasImageIntent) || IMAGE_RE.test(src) || wantsPoster;

    if (wantsImage || wantsVideo) {
        picked.add("composition");
        picked.add("color");
        picked.add("anti-slop");
    }
    if (wantsPoster) {
        picked.add("typography");
    }
    if (wantsVideo) {
        picked.add("motion");
    }
    return ALL_CRAFT_RULE_IDS.filter((id) => picked.has(id));
}

/** 将挑选出的 craft 规则编译为紧凑的 Markdown 系统提示段；无命中返回空串。 */
export function composeCraftSection(ids: readonly CraftRuleId[]): string {
    const valid = [...new Set(ids)].filter((id): id is CraftRuleId => id in CRAFT_RULE_LIBRARY);
    if (!valid.length) return "";
    const blocks = valid.map((id) => {
        const section = CRAFT_RULE_LIBRARY[id];
        return `### ${section.title}\n${section.rules.map((r) => `- ${r}`).join("\n")}`;
    });
    return `\n\n## 通用创作工艺准则\n${blocks.join("\n\n")}`;
}
