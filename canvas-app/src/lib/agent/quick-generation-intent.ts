/**
 * 快速生图通道的数量词解析（纯函数，零依赖，可在 node 台架跑用例）。
 *
 * 背景（2026-10-13 用户实测）：输入「生成两个版本雨后的广州夜景图」，快速通道命中意图后
 * 张数直接取设置里的 config.count（默认 1），文本里的「两个」被无视，只出一张。
 * 本模块把「文本里显式说了几张」解析出来，让快速通道在 count>1 时也直通（生成管线
 * 本来就支持 N 张 = N 个子节点摊开，问题只在张数源头）。
 *
 * 解析规则（Chief 拍板的三点）：
 * 1. 中文数量词 `(一|二|两|三|四…)\s*(张|个|版|版本|幅|只)` + 纯数字「2张/3张」；
 * 2. 「两个版本」按版本数出图（每个版本一张）；
 * 3. 防误伤：「画一只猫」是显式 1 张，不是多张；「第二版」是版本号不是张数（序数排除）。
 *
 * 返回值三态（调用方语义）：
 * - { kind: "unset" }    文本没说数量 → 沿用设置里的张数（旧行为不变）
 * - { kind: "explicit" } 文本显式说了数量（含 1）→ 按文本，覆盖设置
 * - { kind: "ambiguous" } 多个不同数量并存（「2张海报和3张壁纸」）→ 别猜，退回 LLM 链路
 *
 * 已知边界（刻意不处理）：「十二张」这类进位复合数词只按末位「二张」解析成 2 —— 生图
 * 提示词里极罕见，为之写中文数词解析器不值；真要 12 张请写「12张」。
 */

/** 快速通道张数上限：与 quickPendingAttachments 的占位上限一致（生成管线自身上限是 15）。 */
export const QUICK_GENERATION_MAX_COUNT = 4;

const COUNT_WORDS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 量词集合（Chief 指定：张/个/版/版本/幅/只）。 */
const CLASSIFIER = "(?:张|个|版|版本|幅|只)";
/**
 * 数量 + 量词。`(?<![\\d第])` 排除两类误报：
 * - 「第2张/第二版」是序数不是数量（第 字打头）；
 * - 「12张」应整体按 12 解析，不能从「2张」处再匹配一次。
 */
const COUNT_RE = new RegExp(`(?<![\\d第])([一二两三四五六七八九]|\\d+)\\s*${CLASSIFIER}`, "g");

export type QuickGenerationCount =
    | { kind: "unset" }
    | { kind: "explicit"; count: number }
    | { kind: "ambiguous" };

export function quickGenerationCount(text: string): QuickGenerationCount {
    const counts = new Set<number>();
    for (const match of (text || "").matchAll(COUNT_RE)) {
        const raw = match[1] || "";
        const n = COUNT_WORDS[raw] ?? Number(raw);
        if (!Number.isFinite(n) || n < 1) continue;
        counts.add(n);
    }
    if (counts.size === 0) return { kind: "unset" };
    if (counts.size > 1) return { kind: "ambiguous" };
    const count = Math.min([...counts][0] || 1, QUICK_GENERATION_MAX_COUNT);
    return { kind: "explicit", count };
}

/**
 * 方案确认制判据（2026-10-14 用户拍板的「方案一」）：
 * 「生成两个版本雨后的广州夜景图」这类创作性/多方向请求，先让 LLM 出 2-3 个方向方案
 * （propose_generation_plan 工具）由用户选，选完再画；「画一只猫」保持快速通道直通。
 *
 * 判据刻意从窄（负样本优先）：只有明确表达「要多个方向/要先商量」的词才命中，
 * 风格词（赛博朋克/水墨…）不算——Chief 拍板：风格词误伤按原判据执行，先不降级。
 * 纯函数零依赖，与 quickGenerationCount 同文件同台架跑用例。
 */
const PROPOSAL_RE = new RegExp(
    [
        "几种",
        "几个方向",
        "多个方向",
        "多方向",
        "两版|两个版本|三版本|三个版本",
        "\\d+\\s*(?:个)?(?:版|版本)",
        "[一二两三]\\s*版(?:本)?",
        "对比",
        "帮我想想",
        "给我想",
        "出个?方案",
        "给方案",
        "设计方?案",
        "先不?要?画",
        "先商量",
        "先讨论",
    ].join("|"),
);

export function quickGenerationNeedsProposal(text: string): boolean {
    const t = (text || "").trim();
    if (!t) return false;
    return PROPOSAL_RE.test(t);
}

/**
 * 「等待用户回复」形态词表（AND 判据的第二条件用）：技能流停在停顿点时，末条 assistant 正文
 * 必然在向用户讨一个回复。三包（IP三视图/故事板分镜/视频提示词）在包文里统一用「【停 A/B/C/D】」
 * 标注停顿节点（builtin-skills.ts:219-339，12 处、11 处带字母），但**模型不照抄包文标记**
 * （agnes/glm 实测写「停 A · 设定卡」「第 1 步 · 角色设定卡（草拟，等你确认）」），所以词表要宽松。
 *
 * 2026-10-14 定案（二把手改判，覆盖此前「无条件 sticky」）：本词表**只在技能 provenance 成立时**
 * 才参与判定（AND），单独命中不拦——宽松词表若脱离 provenance 会误伤普通线程
 * （模型正常问一句「要什么风格？」就被拦）。
 *
 * 失效方向不对称，原则不变：漏拦的后果是 P1 原样复现（快速通道截胡、基准图成孤点、
 * 一致性硬伤且静默）；误拦的后果只是本该秒出的请求走 agent 轨，照样出正确的图，只慢一点。
 */
const SKILL_WAIT_RES: readonly RegExp[] = [
    /** 包文原样锚（含模型漏右括号的「【停 确认」变体）。 */
    /【停/,
    /** 「停 A」「停B」（字母可带可不带，后接分隔符）。 */
    /停\s*[A-D]/,
    /** 「（停）」「(停」，含未闭合。 */
    /[（(]\s*停/,
    /** 显式等待措辞：等你确认 / 等用户回复 / 请确认 / 请回复 / 回复「…」」/ 请您选择。 */
    /(?:等|待)[你您用户]*\s*(?:确认|回复|选择|选定|定稿)|请\s*(?:确认|回复|选择|选定)|回复「/,
    /** 征询式收尾：要不要 / 是否继续 / 继续吗。 */
    /要不要|是否继续|继续吗/,
    /** 句尾疑问（「…？」「…吗？」）——模型最常见的等待形态。 */
    /[？?]\s*$|[吗嗯]\s*[？?]*\s*$/,
];

/** 末条 assistant 正文是否处于「等待用户回复」形态。 */
export function containsWaitSignal(text: string): boolean {
    if (!text) return false;
    return SKILL_WAIT_RES.some((re) => re.test(text));
}

/**
 * skillFlowPendingStop 的输入项：比原「role/text」多两个 provenance 字段。
 * 两者都按 unknown 收 + 运行时 duck 检查，**不 import store/runtime 类型**：
 *  - 保持本模块纯函数零依赖（可单独 esbuild 跑用例）；
 *  - 与高工的 AgentTurnTrace（含 claimGate/reality 等必填字段）解耦，结构赋值不会因它扩字段而报错。
 *  - skill：panel 侧 /技能名、$技能名 命中技能时随 **user** 气泡落库（local-agent-panel.tsx:975/:1005）；
 *  - trace.skillLoaded：**assistant** 消息上，模型自行调 load_skill **且加载成功**时由 runtime
 *    的 AgentTurnTrace 带出（高工生产端读 execution.result.name，技能名写错没加载成功的不算）。
 *    这一路堵的是「用户没打 /技能名、模型自己 load_skill 进流程」的缺口。
 * 两个字段跨刷新都保留（agent-event-formatters.ts:576 normalizeHistoryMessages 只剥 streamId）。
 */
export type SkillFlowMessage = { role: string; text?: string; skill?: unknown; trace?: unknown };

/** 本线程是否存在技能来源（任一路有值即成立；实现上不挑 role，见到即算——宁可多认）。 */
function hasSkillProvenance(messages: readonly SkillFlowMessage[]): boolean {
    for (const item of messages) {
        if (!item) continue;
        const skill = item.skill as { name?: unknown } | null | undefined;
        if (typeof skill?.name === "string" && skill.name.trim()) return true;
        const trace = item.trace as { skillLoaded?: unknown } | null | undefined;
        if (typeof trace?.skillLoaded === "string" && trace.skillLoaded.trim()) return true;
    }
    return false;
}

/**
 * 线程是否处于技能包流程中 → 本轮不得走快速通道（P1 修复，2026-10-14 **用户亲自拍板 sticky 口径**）。
 *
 * 为什么必须拦：技能流停在停顿点等用户回复时，用户回一句参数修改（如「分镜表 OK，第 2 格改成夜景」）
 * 会被快速通道判成生图意图直通出图——出来的节点没有基准图连线，一致性直接废掉。
 *
 * **sticky provenance 主判据 + 词表兜底（两路 OR）**：
 * ① 本线程内出现过技能来源（user 的 skill?.name，或 assistant 的 trace?.skillLoaded）→ 直接拦。
 *    sticky 是**有意为之，不要修成自动退出**：一旦进过技能流，该线程后续所有轮都不走快速通道。
 *    出口只有一个——**用户开新线程**（新线程无 provenance，快速通道自然恢复）。靠文本猜
 *    「流程结束了」正是 18:43 实测漏拦的来源，猜就是新的漏拦面。
 *    代价（用户已知并接受）：该线程后续普通生图请求也走 agent 轨，慢一点，图仍正确。
 * ② 兜底扩大召回：最后一条**有正文**的 assistant 命中 SKILL_WAIT_RES 也拦。词表宽松，
 *    单独生效会误拦普通线程的问句（如模型反问「要什么风格？」后的下一轮）——这是**有意的误拦**，
 *    符合 fail-safe 定案（宁可错杀进 agent 轨，不可漏放进快速通道：错杀只慢，漏放废一致性）。
 *
 * 线程过滤由调用方负责（沿用 panel :847 的 threadId 过滤），本函数只吃已过滤消息，时间正序。
 */
export function skillFlowPendingStop(messages: readonly SkillFlowMessage[]): boolean {
    if (hasSkillProvenance(messages)) return true;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const item = messages[index];
        if (!item || item.role !== "assistant") continue;
        const text = (item.text || "").trim();
        if (!text) continue;
        return containsWaitSignal(text);
    }
    return false;
}

/**
 * 是否为技能包调用输入：手打「/技能名 …」或 composer 技能标签序列化形式「$技能名 …」。
 * 这类输入必须走 agent 轨（runWebTurn 里会把技能全文拼进 effectiveText），
 * 快速通道会把技能直接绕过、只拿用户半句话去生图。
 * 与 local-agent-panel.tsx 里 runWebTurn 的解析保持同一形式（$marker 可出现在文本任意位置）。
 */
const SKILL_MARKER_RE = /\$([^\s$]+)/;

export function isSkillInvocationInput(text: string): boolean {
    const t = (text || "").trim();
    if (!t) return false;
    if (t.startsWith("/")) return true;
    const marker = SKILL_MARKER_RE.exec(t);
    // 纯数字 token（$100）是价格不是技能标签，排除。
    return !!marker && !/^\d+$/.test(marker[1]);
}
