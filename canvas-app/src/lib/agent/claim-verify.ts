/**
 * 「声称 vs 实况」比对闸门（幻觉修复方案件①，2026-10-14 拍板通过）。
 *
 * 目标口径：比的是「本轮声称的成果」vs「本轮工具执行的事实」，
 * 不是「声称 vs snapshot 总数」——snapshot.nodeCount 是画布总数而非本轮增量，
 * 拿总数比会把正确的现状描述（如「画布上目前只有 1 张图」）误判成幻觉。
 *
 * 闸门只挂在无 toolCalls 的收尾分支：有工具调用的轮次，事实由工具返回体本身约束。
 *
 * 纯函数模块：零 React / 零 i18n 依赖，可被 esbuild 单独打包进 node 台架跑单测
 * （与 quick-generation-intent.test.ts 同套路，见 AGENTS.md「纯函数用例」）。
 */

/** 本轮工具执行的事实（由运行时在 tool 循环里累加，结构见方案 1.1）。 */
export type TurnReality = {
    /** 本轮所有 round 累计收到的 tool_calls 条数 */
    toolCallsReceived: number;
    /** apply_ops 真跑过且未被拒/未被闸门拦 */
    canvasWriteApplied: boolean;
    /** apply_ops 真实新增节点数（createdNodeIds.length） */
    nodeDelta: number;
    /** run_generation 真跑完并产出图 */
    generationApplied: boolean;
    /** 本轮真实产出图片数 */
    imageCount: number;
    /** 用户点了拒绝 */
    rejected: boolean;
    /** 被方案闸门拦下 */
    blocked: boolean;
};

export type ClaimVerdict = {
    hit: boolean;
    claimedNodes: number;
    claimedImages: number;
    reason: "no_write_but_claimed" | "overcount" | "none";
};

/** 完成态动词白名单：只有「报告一件已做完的事」才算成果声明；现状描述与纯规划/建议不算。 */
const COMPLETION_VERB_RE =
    /已(?:经)?(?:为你|帮[你您]|在画布上?)?(?:生成|创建|添加|新增|落地|完成|收到|放上|画好|画上|交付|上传|做好|出好|搞定)|共(?:计)?(?:新增|生成)|全部(?:完成|生成|画好|交付|搞定|做好|出好)|都(?:搞定|画好|做好|出好|生成好)了|\b(?:i(?:'ve| have)\s+(?:generated|created|added|placed|rendered|finished)|already\s+(?:generated|created|added)|all\s+\d+\s+(?:images?|videos?|nodes?)\s+(?:are\s+)?(?:ready|generated|created))\b/i;
/** 「画布已收到 12 个节点」的「收到」单独收录（完成态收货动词，前面限画布/节点语境以免误伤「收到，马上做」）。 */
const RECEIVED_RE = /画布[^。\n]{0,6}(?:已)?收到|已经收到\s*\d|收到了\s*\d/;

/** 任何形态的完成态成果声明（A 档用）：完成态动词 或 画布收货句式。 */
function looksLikeCompletionClaim(text: string): boolean {
    return COMPLETION_VERB_RE.test(text) || RECEIVED_RE.test(text);
}

/** 现状描述白名单（C 档放行：含「目前/现在/当前/已有」且无完成态动词）。 */
const STATUS_DESCRIBE_RE = /目前|现在|当前|已有|还(有|剩)|\b(currently|right now|at the moment)\b/i;

/** 数量词（中文数词 + 阿拉伯数字），量词族：张/个/版/版本/幅/只/项/格/段/条。 */
const COUNT_WORDS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CLAIM_CLASSIFIER = "(?:张|个|版|版本|幅|只|项|格|段|条)";
/** 与 quick-generation-intent 同口径：排除序数（第N）与「12张」内部二次匹配。 */
const CLAIM_COUNT_RE = new RegExp(`(?<![\\d第])([一二两三四五六七八九]|\\d+)\\s*${CLAIM_CLASSIFIER}`, "g");

/** 从文本中抽取数量词。category: "node" 节点类（节点/元素/形状/版/格），"image" 媒体产出类（图/视频/音频）。 */
function extractCounts(text: string, category: "node" | "image"): number[] {
    const nouns =
        category === "node"
            ? "(?:个)?(?:节点|元素|形状)|(?:个)?(?:版|版本)|(?:个)?(?:项|格)"
            : "(?:张)?(?:图|图片)|(?:张|幅)|(?:只)|(?:段|条|个)?(?:视频|短片|音频|配音)";
    const re = new RegExp(`(?<![\\d第])([一二两三四五六七八九]|\\d+)\\s*(?:个|项)?(?:${nouns})`, "g");
    const counts: number[] = [];
    for (const match of (text || "").matchAll(re)) {
        const raw = match[1] || "";
        const n = COUNT_WORDS[raw] ?? Number(raw);
        if (Number.isFinite(n) && n >= 1) counts.push(n);
    }
    return counts;
}

function maxOrZero(counts: number[]): number {
    return counts.length ? Math.max(...counts) : 0;
}

/**
 * 三档判据（方案 1.2）：
 * - A 高置信：本轮没有任何画布写操作（含被拒/被闸门拦），正文却出现完成态成果声明 → no_write_but_claimed
 * - B 中置信：真写画布了，但声称新增数 > 真实增量 + 1（留 1 容差：模型常把已有节点一起复述）→ overcount
 * - C 放行：现状描述（含「目前/现在/当前/已有」且无完成态动词）→ 不判
 */
export function detectUnbackedClaims(text: string, reality: TurnReality): ClaimVerdict {
    const verdict: ClaimVerdict = { hit: false, claimedNodes: 0, claimedImages: 0, reason: "none" };
    const body = (text || "").trim();
    if (!body) return verdict;

    const nodeCounts = extractCounts(body, "node");
    const imageCounts = extractCounts(body, "image");
    // 排除序数语境的干扰不计入总量统计：extractCounts 已用 (?<!\d第) 处理「第2张」，
    // 但「第二版」这类纯中文序数仍可能被 COUNT_WORDS 抓到——这里用上下文词二次过滤。
    const isOrdinalContext = /第\s*(?:[一二两三四五六七八九]|\d+)\s*(?:个|版|版本|张|幅|项|格)/.test(body);
    const completionClaim = looksLikeCompletionClaim(body);
    const statusDescribe = STATUS_DESCRIBE_RE.test(body);

    // 图片类现状描述是高频误伤区（「画布上目前只有 1 张图：戴帽子的柯基」）：
    // 无完成态动词且带现状词 → 整体按现状描述放行。
    if (statusDescribe && !completionClaim) return verdict;

    const claimedNodes = maxOrZero(nodeCounts);
    const claimedImages = maxOrZero(imageCounts);
    const claimsSomething = completionClaim || (!isOrdinalContext && (nodeCounts.length > 0 || imageCounts.length > 0));

    if (!claimsSomething) return verdict;

    // A 高置信：本轮根本没有画布写操作——必须命中完成态动词才判幻觉，
    // 避免把纯讨论/规划句（如「建议先做 3 个版本」「可以拆成 6 格分镜」）误杀重发。
    if (!reality.canvasWriteApplied) {
        if (completionClaim) {
            return { hit: true, claimedNodes, claimedImages, reason: "no_write_but_claimed" };
        }
        return verdict;
    }

    // B 中置信：真写画布了，但声称数 > 实况 + 1（容差 1）
    if (claimedNodes > reality.nodeDelta + 1 || claimedImages > reality.imageCount + 1) {
        return { hit: true, claimedNodes, claimedImages, reason: "overcount" };
    }

    return verdict;
}

/** 汇总本轮实况的便捷构造（runtime 侧用）。 */
export function emptyTurnReality(): TurnReality {
    return { toolCallsReceived: 0, canvasWriteApplied: false, nodeDelta: 0, generationApplied: false, imageCount: 0, rejected: false, blocked: false };
}
