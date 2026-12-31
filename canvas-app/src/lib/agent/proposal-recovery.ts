/**
 * 方案确认制（方案一）· 刷新恢复判据（2026-10-14 二把手拍板 ①+③ 组合）。
 *
 * 要解决的问题：在途方案（agentProposal）只存在内存里，用户刷新页面后方案卡消失，
 * 但闸门判据 needsProposalGate 读的也是内存态——刷新等于白给，用户回一句「选第一个」
 * 也接不上（卡没了，选择无从点起）。
 *
 * 恢复判据（防误伤是重点，避免把历史线程里早已选完的旧方案弹回来）：
 *   只有「方案提交后没有任何 choose/dismiss 记录，且其后的消息里没有已完成的生成轮」才重建。
 * 实现方式不是回看时间戳（消息项没有可靠时间戳），而是**在事件发生时就把状态收口**：
 *   - chooseProposal / dismissProposal 是用户唯一两个决策出口 → 清掉持久化（此后不再恢复）；
 *   - 有已完成的生成轮接管流程（快速通道产物 / 带图完成轮）→ supersedePendingProposal 清掉持久化；
 *   - 于是「持久化还在」本身即等价于「无人决策、无生成轮接管」，恢复判据只需再核对线程归属 +
 *     末条不是已完成生成（双保险，防 supersede 漏网的旧数据）。
 *
 * 本模块零依赖（不 import store / i18next / zustand），storage 以最小接口注入，可单独 esbuild→node 跑用例。
 */

/** 与 agent-tools.ts AgentGenerationProposal 同形；此处独立声明保持零依赖（结构化赋值兼容）。 */
export type RecoverableProposal = {
    id: string;
    options: Array<{ label: string; prompt: string }>;
    note?: string;
    /** 生成类型：video=生视频方案，image=生图方案；缺省时由 resolveProposalMediaType 推断。 */
    mediaType?: "image" | "video";
    createdAt: number;
    /** 方案所属线程：只有回到同一线程才重建（跨线程不得串方案卡）。 */
    threadId: string;
};

/** 参与判据的最小消息形状（store 的 AgentChatItem 结构上超集，可直接传入）。 */
export type ProposalSignalMessage = {
    role: string;
    /** 生成中占位（无真实产物）不算已完成的生成轮。 */
    attachments?: Array<{ loading?: boolean; url?: string }> | undefined;
};

/** 最小存储接口（localStorage 结构子集；测试传内存假实现）。 */
export type ProposalStorage = {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
};

export const PROPOSAL_STORAGE_KEY = "infinite-canvas:agent-proposal";

/** 读持久化方案；解析失败/形状不符一律当作没有（宁可不恢复，不可恢复出坏卡）。 */
export function readPersistedProposal(storage: ProposalStorage | null, key: string = PROPOSAL_STORAGE_KEY): RecoverableProposal | null {
    if (!storage) return null;
    try {
        const raw = storage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<RecoverableProposal> | null;
        if (!parsed || typeof parsed.id !== "string" || typeof parsed.threadId !== "string" || typeof parsed.createdAt !== "number") return null;
        if (!Array.isArray(parsed.options) || parsed.options.length === 0) return null;
        const options = parsed.options
            .map((item) => (item && typeof item.label === "string" && typeof item.prompt === "string" ? { label: item.label, prompt: item.prompt } : null))
            .filter((item): item is { label: string; prompt: string } => Boolean(item));
        if (options.length < 2) return null; // 与 propose 工具「至少 2 个有效方向」同口径
        const mediaType = parsed.mediaType === "video" || parsed.mediaType === "image" ? parsed.mediaType : undefined;
        return {
            id: parsed.id,
            threadId: parsed.threadId,
            createdAt: parsed.createdAt,
            options,
            note: typeof parsed.note === "string" ? parsed.note : undefined,
            ...(mediaType ? { mediaType } : {}),
        };
    } catch {
        return null;
    }
}

/** 写持久化方案（写入失败静默：恢复是增益，不能因配额卡死主流程）。 */
export function writePersistedProposal(storage: ProposalStorage | null, proposal: RecoverableProposal, key: string = PROPOSAL_STORAGE_KEY): void {
    if (!storage) return;
    try {
        storage.setItem(key, JSON.stringify(proposal));
    } catch {
        /* 配额满/隐私模式：不阻塞 */
    }
}

/** 清持久化方案（choose/dismiss/被生成轮接管时都走这里）。 */
export function clearPersistedProposal(storage: ProposalStorage | null, key: string = PROPOSAL_STORAGE_KEY): void {
    if (!storage) return;
    try {
        storage.removeItem(key);
    } catch {
        /* 同上 */
    }
}

/**
 * 是否「已完成的生成轮」：assistant 消息带至少一个非 loading、有 url 的附件（真实产物已落）。
 * 只看 assistant——user 气泡的附件是用户上传的输入件，不代表生成完成。
 */
export function isCompletedGenerationTurn(message: ProposalSignalMessage): boolean {
    if (message.role !== "assistant") return false;
    const attachments = message.attachments;
    if (!Array.isArray(attachments) || !attachments.length) return false;
    return attachments.some((item) => Boolean(item) && item.loading !== true && typeof item.url === "string" && item.url.length > 0);
}

/**
 * busy 中选中方案的消费决策（panel 的 acceptedProposal effect 用；2026-10-14 死锁修复的可测化）。
 * - "consume"：立即以方案 prompt 发起本轮；
 * - "defer"：busy（sending/waiting）中不抢，**必须等 busy 翻 false 后 effect 重跑再消费**——
 *   旧版 effect 只监听 acceptedProposal，busy 期间选中 → 守卫 return 后永不重跑，选中被静默吞、
 *   卡已收起、后续死锁。修复=依赖数组必须带 sending/waiting（浏览器实测归审查员，本函数钉语义）；
 * - "drop"：非 web 引擎下放行记录无意义，直接丢弃防串引擎；
 * - "none"：没有在途放行记录。
 */
export function acceptedProposalAction(state: { acceptedProposal: unknown; sending: boolean; waiting: boolean; engine: string }): "consume" | "defer" | "drop" | "none" {
    if (!state.acceptedProposal) return "none";
    if (state.engine !== "web") return "drop";
    if (state.sending || state.waiting) return "defer";
    return "consume";
}

/**
 * acceptedProposal 的消费执行（panel autosend effect 调用；2026-10-14 必修 2 修法固化，用户拍板）。
 * 决策走 acceptedProposalAction，副作用只有两个出口：
 *  - consume：先 clearAccepted（**选中即清，不留滞留态**——消「已提交等你选择」的劫持窗口），
 *    再 startTurn(prompt)——**直达 runWebTurn，不再绕 sendPrompt**：旧路径先清空 prompt
 *    再调 sendPrompt，会被其空文本守卫（local-agent-panel.tsx:1324）把这次发送整个吞掉。
 *  - drop：只清记录，不发起（放行记录对桥引擎无意义）。
 * defer/none 零副作用——defer 保留 acceptedProposal 正是稍后补消费的凭据（effect 依赖
 * sending/waiting，busy 翻 false 重跑再进本函数）。生产端 runWebTurn 自行清 prompt/附件并置
 * sending/waiting，故这里不再碰 prompt。
 */
export function consumeAcceptedProposal(
    state: {
        acceptedProposal: {
            prompt: string;
            label?: string;
            mediaType?: "image" | "video";
            rawPrompt?: string;
            model?: string;
            size?: string;
            vquality?: string;
            seconds?: string;
        } | null;
        sending: boolean;
        waiting: boolean;
        engine: string;
    },
    io: {
        clearAccepted: () => void;
        startTurn: (
            prompt: string,
            label: string,
            accepted?: {
                prompt: string;
                label?: string;
                mediaType?: "image" | "video";
                rawPrompt?: string;
                model?: string;
                size?: string;
                vquality?: string;
                seconds?: string;
            } | null,
        ) => void;
    },
): "consume" | "defer" | "drop" | "none" {
    const action = acceptedProposalAction(state);
    if (action === "defer" || action === "none") return action;
    // 先取记录再清：clearAccepted 会把 state.acceptedProposal 置空（生产里 store 同样置空），
    // 顺序反了 startTurn 就永远拿不到文本（本函数初版就是这么错的，用例抓回）。
    const record = state.acceptedProposal;
    const prompt = record?.prompt ?? "";
    const label = record?.label ?? "";
    io.clearAccepted();
    if (action === "consume" && prompt) io.startTurn(prompt, label, record);
    return action;
}

/**
 * 在途方案 vs 用户新文本：这条用户消息该走「消费方案」还是「正常 LLM 轨」（2026-10-15 二把手定案）。
 *
 * 事故：用户出了方案卡后没点选，直接打字反问「还有其他方案吗」，
 * 旧代码（`local-agent-panel.tsx` sendPrompt 同源分支）只要看到 acceptedProposal 存在就无条件
 * 把它当成「用户已选定」→ 清空用户原文、直接发方案 prompt 生图。用户的话被吞，且替他做了选择。
 *
 * 判据分三层：
 *  1. 空文本（点卡后输入框为空的补发场景）→ consume；
 *  2. 文本与某个 option 同源（等于/去掉标点后等于 label 或 prompt，或命中「选这个/就按这个/用方案A」等明确选中语）→ consume；
 *  3. 其余一切（尤其反问/追问：「还有其他方案吗」「换一批」「再给几个」）→ **route**，走正常 LLM 轨，不许动用户的原文。
 * 宁可 route 也不猜选中：误放行等于替用户做决定并吞掉他的话，代价远高于让模型正常答一句。
 */
export const FOLLOWUP_INTENT_RE =
    /(?:还有|再|另外|其他|别的)[^。！？!?]{0,8}(?:方案|方向|选择|版本|风格|一批|几个|一点)|换\s*(?:一批|一组|几个|别的|其他)|不\s*(?:喜欢|满意|太?好|对)|(?:不|不太|先别|别|算了|不要)[^。！？!?]{0,4}(?:行|可以|确定|要|选|同意|用|画|生成)|都?不满意|再想想|重新(?:出|给|来|想)|有别的不|(?:第二种|第三种)\s*(?:呢|怎么样|如何|行吗|可以吗|[？?])/i;

/** 「明确选中」语：用户打字表示「就要那个」。必须与 index/label 同源判定二选一命中即可 consume。 */
export const SELECT_INTENT_RE =
    /(?:(?:就|要|选|用|按照|按|来|做|可以用|那就)\s*(?:这|那|第\s*[一二三四1-4]\s*)?\s*(?:个|张|版|套|种|方案|方向)?\s*(?:吧|了|的)?$)|(?:选\s*(?:这个|那个|第一个|第二个|第三个|第一种|第二种|第三种|方案\s*[A-D一二三1-4])|(?:就|要|用)\s*(?:这个|那个|第一种|第二种|第三种|方案\s*[A-D一二三1-4])|(?:第一个|第二个|第三个))|^(?:ok|okay|fine|good|yes|y)\W{0,3}$|(?:可以|行|好的|就这样|确定|没问题|同意)$/i;

/** 归一化：去空白/常见标点/中英文标点差异，便于「文本 == 标签」的等同判定。 */
function normalizeLoose(value: string): string {
    return value.replace(/[\s\u3000]/g, "").replace(/[，。！？、；：""''（）()【】\[\].,!?;:'"„“”‘’\-—_/\\|]/g, "").toLowerCase();
}

/**
 * 判定一条用户文本要不要消费在途方案。
 * @returns "consume"=以方案 prompt 发起；"route"=当作普通用户消息走 LLM（方案卡继续在途）。
 */
export function proposalTextIntent(
    text: string,
    proposal: { options: Array<{ label: string; prompt: string }>; accepted?: { label?: string; prompt?: string } } | null,
): "consume" | "route" {
    if (!proposal) return "route";
    const trimmed = text.trim();
    // ① 空文本：点选/补发场景，没有用户原文可保 → 放行方案
    if (!trimmed) return "consume";
    // ② 追问/反问优先判定：这类话里也可能含「方案」二字，必须先于选中语判定拦截。
    if (FOLLOWUP_INTENT_RE.test(trimmed)) return "route";
    const loose = normalizeLoose(trimmed);
    const candidates = [...(proposal.accepted?.label ? [proposal.accepted.label] : []), ...proposal.options.map((option) => option.label)];
    const prompts = [...(proposal.accepted?.prompt ? [proposal.accepted.prompt] : []), ...proposal.options.map((option) => option.prompt)];
    // ③ 文本即某个方案标签（用户手打了「方向 A 赛博朋克」之类）→ consume
    if (candidates.some((label) => label && (trimmed === label || loose === normalizeLoose(label)))) return "consume";
    // ④ 文本即某个方案 prompt 全文（用户把提示词原文贴回来）→ consume
    if (prompts.some((prompt) => prompt && (trimmed === prompt || loose === normalizeLoose(prompt)))) return "consume";
    // ⑤ 短文本 + 明确选中语（≤20 字，且不含生图意图词，防止「用方案A画三张」被误判）→ consume
    if (trimmed.length <= 20 && !/(?:画|生|generate|做\s*\d|生成\s*\d)/i.test(trimmed) && SELECT_INTENT_RE.test(trimmed)) return "consume";
    return "route";
}

export interface ProposalExecutionPrefs {
    size?: string;
    resolution?: string;
    /** 视频方案：清晰度档位标签（如 720p / 768p / 1080p）。 */
    vquality?: string;
    /** 视频方案：时长（如 5s / 10s / 智能 / -1）。 */
    seconds?: string;
    /** 执行类型：用于区分视频/图片参数语义。 */
    mediaType?: "image" | "video";
    /** 直达视频执行用的结构化参数（避免再绕 LLM 和二次确认卡）。 */
    model?: string;
    rawVquality?: string;
    rawSeconds?: string;
}

const PROPOSAL_VIDEO_CONTEXT_RE =
    /(?:生视频|生成视频|做个?视频|拍个?视频|视频生成|视频模型|视频方案|视频提示词|文生视频|图生视频|短视频|单镜头|一镜到底|运镜|\bt2v\b|\bi2v\b|text[-\s]?to[-\s]?video|image[-\s]?to[-\s]?video)/i;
const PROPOSAL_VIDEO_DURATION_RE = /(?:^|[^\d])\d+\s*(?:秒|s(?![a-zA-Z0-9]))/i;
const PROPOSAL_VIDEO_SCENE_RE = /(?:镜头|视频|运镜|画面|动作|动态)/i;
const PROPOSAL_VIDEO_OPTION_RE = /(?:运镜|镜头从.{0,12}缓缓|缓缓推进|缓缓拉远|一镜到底|视频模型|生视频|生成视频|文生视频|图生视频)/i;
const PROPOSAL_IMAGE_CONTEXT_RE =
    /(?:生图|生成图片|画一张|画一幅|做张图|出几张图|海报|插画|立绘|图标|logo|头像|壁纸|三视图)/i;

/** 判定方案卡应展示生视频还是生图参数：显式 mediaType 优先，缺省时保守推断（兼容老模型/历史持久化）。 */
export function resolveProposalMediaType(
    proposal: Pick<RecoverableProposal, "mediaType" | "note" | "options">,
    recentUserText?: string,
): "image" | "video" {
    if (proposal.mediaType === "video" || proposal.mediaType === "image") return proposal.mediaType;
    const contextText = [proposal.note || "", recentUserText || ""].join("\n");
    if (PROPOSAL_VIDEO_CONTEXT_RE.test(contextText)) return "video";
    if (proposal.note && PROPOSAL_VIDEO_DURATION_RE.test(proposal.note) && PROPOSAL_VIDEO_SCENE_RE.test(proposal.note)) {
        return "video";
    }
    if (recentUserText && PROPOSAL_IMAGE_CONTEXT_RE.test(recentUserText) && !/视频|video/i.test(recentUserText)) {
        return "image";
    }
    const optionsText = proposal.options.map((o) => `${o.label}\n${o.prompt}`).join("\n");
    if (PROPOSAL_VIDEO_OPTION_RE.test(optionsText)) return "video";
    return "image";
}

/** 将用户在方案卡底部选择的参数拼进执行提示词（自动跳过默认/重复值）。 */
export function appendProposalPrefsToPrompt(prompt: string, prefs?: ProposalExecutionPrefs): string {
    const base = prompt.trim();
    if (!prefs) return base;
    const parts: string[] = [];
    const size = typeof prefs.size === "string" ? prefs.size.trim() : "";
    const lowerSize = size.toLowerCase();
    if (size && lowerSize !== "auto" && lowerSize !== "adaptive" && !base.includes(size)) {
        parts.push(`画幅比例：${size}`);
    }
    if (prefs.mediaType === "video") {
        const rawQuality = typeof prefs.vquality === "string" ? prefs.vquality.trim() : "";
        if (rawQuality) {
            const qualityLabel = /^\d+$/.test(rawQuality) ? `${rawQuality}p` : rawQuality;
            if (!base.toLowerCase().includes(qualityLabel.toLowerCase())) {
                parts.push(`清晰度：${qualityLabel}`);
            }
        }
        const rawSeconds = typeof prefs.seconds === "string" ? prefs.seconds.trim() : "";
        if (rawSeconds) {
            if (rawSeconds === "-1" || rawSeconds === "智能") {
                if (!base.includes("智能时长")) parts.push("时长：智能");
            } else {
                const match = /^(\d+)/.exec(rawSeconds);
                if (match) {
                    const num = match[1];
                    const alreadyMentioned = new RegExp(`(?:^|[^\\d])${num}\\s*(?:秒|s(?![a-zA-Z0-9]))`, "i").test(base);
                    if (!alreadyMentioned) parts.push(`时长：${num}s`);
                } else if (!base.includes(rawSeconds)) {
                    parts.push(`时长：${rawSeconds}`);
                }
            }
        }
    } else {
        const resolution = typeof prefs.resolution === "string" ? prefs.resolution.trim().toUpperCase() : "";
        if (resolution && resolution !== "DEFAULT" && resolution !== "AUTO" && !base.toUpperCase().includes(resolution)) {
            parts.push(`分辨率：${resolution}`);
        }
    }
    if (!parts.length) return base;
    return `${base}（${parts.join("，")}）`;
}

/**
 * 方案选定后的执行文本（2026-10-14 用户实测修复：语义层死循环）。
 * 裸方案 prompt 发出去，模型看到创作请求会按规则 5a 再次 propose_generation_plan 重出方案，
 * 用户点完卡又被弹一张卡——死循环。包一层执行指令（i18n key agent.web.proposalAcceptedExecuting）
 * 明确「已选定、立即执行、不要再提交新方案」。i18n 通过参数注入保持本模块零依赖。
 */
export function buildProposalExecutionText(
    prompt: string,
    label: string,
    t: (key: string, options: Record<string, string>) => string,
    prefs?: ProposalExecutionPrefs,
): string {
    return t("agent.web.proposalAcceptedExecuting", { label, prompt: appendProposalPrefsToPrompt(prompt, prefs) });
}

/**
 * 重建判据。
 * @param persisted 读出的持久化方案（null → 不恢复）
 * @param threadId 当前活跃线程 id
 * @param messages 当前线程消息（已按 threadId 过滤、时间正序）
 */
export function shouldRebuildProposal(persisted: RecoverableProposal | null, threadId: string, messages: readonly ProposalSignalMessage[]): boolean {
    if (!persisted) return false; // 无记录=已决策或从未提交
    if (!threadId || persisted.threadId !== threadId) return false; // 不跨线程串卡
    // 双保险：末条（最后一条 assistant）已是已完成生成轮 → 说明有生成轮接管过流程，不再弹旧卡。
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const item = messages[index];
        if (!item || item.role !== "assistant") continue;
        return !isCompletedGenerationTurn(item);
    }
    // 线程里还没有 assistant 消息（刷新后未恢复出内容）：按持久化记录恢复。
    return true;
}
