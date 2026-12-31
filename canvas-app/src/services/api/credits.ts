import { apiGet, apiPost, apiPut, apiDelete } from "@/services/api/request";

/** 积分账户（2026-11-13 积分系统）。服务端：server/credits.js */
export type CreditBalance = {
    /** 可用余额 */
    balance: number;
    /** 冻结中（已预扣、任务还在跑；取消或失败会退回） */
    frozen: number;
};

export type CreditLedgerItem = {
    id: string;
    amount: number;
    status: "frozen" | "settled" | "refunded";
    reason: string;
    model: string;
    modelLabel?: string;
    createdAt: number;
};

export type PriceRuleKind = "image" | "video" | "text" | "audio" | "tool";

export type PriceRule = {
    id: string;
    pattern: string;
    priority: number;
    /** 档位价。image：1k/2k/4k/8k = 1K/2K/4K/8K 的分/张；video：1k/720/2k/4k = 480P/720P/768P/1080P 的**分/秒**。 */
    points: { "1k": number; "720": number; "2k": number; "4k": number; "8k"?: number };
    note: string;
    enabled: boolean;
    /** true = 单独定价（支持 `providerId::model` 按渠道定价或纯模型名通用定价）；false = 关键词规则（包含匹配）。 */
    exact: boolean;
    kind: PriceRuleKind;
    /** 视频专用：参考视频 积分/秒（按本次请求里参考视频的总时长加价；0/缺省 = 不加价）。 */
    refVideoPoints?: number;
    /** 管理员侧附带的渠道别名（渠道名 / aliasId），供前端预估匹配 `gateway::model（渠道名）`。 */
    channelAliases?: string[];
};

export async function fetchCredits(): Promise<CreditBalance> {
    const data = await apiGet<CreditBalance>("/api/credits");
    return { balance: Number(data?.balance) || 0, frozen: Number(data?.frozen) || 0 };
}

export async function fetchCreditLedger(limit = 50): Promise<CreditLedgerItem[]> {
    const data = await apiGet<{ items: CreditLedgerItem[] }>(`/api/credits/ledger?limit=${limit}`);
    return Array.isArray(data?.items) ? data.items : [];
}

/** 兑换码（面额自定义，管理员建码时填任意正整数）。 */
export async function redeemCreditCode(code: string): Promise<{ amount: number; balance: number }> {
    return apiPost<{ amount: number; balance: number }>("/api/credits/redeem", { code });
}

let priceRulesCache: { rules: PriceRule[]; at: number; inflight?: Promise<PriceRule[]> } | null = null;

export function invalidatePriceRulesCache() {
    priceRulesCache = null;
}

export async function fetchPriceRules(): Promise<PriceRule[]> {
    const data = await apiGet<{ rules: PriceRule[] }>("/api/credits/prices");
    const rules = Array.isArray(data?.rules) ? data.rules : [];
    priceRulesCache = { rules, at: Date.now() };
    return rules;
}

/** 带轻量 TTL 缓存的价表读取（确认卡等高频弹层共用，保存/删除规则时自动失效）。 */
export async function fetchPriceRulesCached(ttlMs = 30_000): Promise<PriceRule[]> {
    if (priceRulesCache && Date.now() - priceRulesCache.at < ttlMs) return priceRulesCache.rules;
    if (priceRulesCache?.inflight) return priceRulesCache.inflight;
    const inflight = fetchPriceRules().finally(() => {
        if (priceRulesCache?.inflight === inflight) delete priceRulesCache.inflight;
    });
    priceRulesCache = { rules: priceRulesCache?.rules || [], at: priceRulesCache?.at || 0, inflight };
    return inflight;
}

/** 新建/覆盖一条定价规则（管理端）。id 省略时服务端按 pattern 派生；exact=true 为「单独定价」；kind 区分图片/视频。返回最新规则列表。 */
export async function savePriceRule(input: {
    id?: string;
    pattern: string;
    priority?: number;
    points: { "1k": number; "720": number; "2k": number; "4k": number; "8k"?: number };
    note?: string;
    enabled?: boolean;
    exact?: boolean;
    kind?: PriceRuleKind;
    /** 视频专用：参考视频 积分/秒（0 = 不加价）。 */
    refVideoPoints?: number;
}): Promise<PriceRule[]> {
    const data = await apiPut<{ rules: PriceRule[] }>("/api/credits/prices", input);
    invalidatePriceRulesCache();
    return Array.isArray(data?.rules) ? data.rules : [];
}

/** 删除一条定价规则（管理端）。删掉后该模型回退「漏配=免费放行」。返回最新规则列表。 */
export async function deletePriceRule(id: string): Promise<PriceRule[]> {
    const data = await apiDelete<{ rules: PriceRule[] }>(`/api/credits/prices/${encodeURIComponent(id)}`);
    invalidatePriceRulesCache();
    return Array.isArray(data?.rules) ? data.rules : [];
}

// ── 管理端（2026-11-13 二期）────────────────────────────────────────

/** 兑换码元信息。**不含明文与哈希** —— 明文只在建码那一刻返回一次，仅保留掩码预览供客服核对。 */
export type RedeemCodeStatus = "active" | "used" | "expired" | "disabled";

export type RedeemCodeItem = {
    id: string;
    amount: number;
    maxUses: number;
    usedCount: number;
    expiresAt: number | null;
    disabledAt?: number | null;
    batch: string;
    codeHint: string;
    note: string;
    createdAt: number;
    status: RedeemCodeStatus;
};

export type RedeemCodeSummary = {
    total: number;
    active: number;
    used: number;
    expired: number;
    disabled: number;
    totalIssuedPoints: number;
    totalRedeemedPoints: number;
};

export type RedeemCodePage = {
    codes: RedeemCodeItem[];
    total: number;
    limit: number;
    offset: number;
    summary: RedeemCodeSummary;
    batches: string[];
};

export type CreatedRedeemCode = {
    id: string;
    code: string;
    amount: number;
    maxUses: number;
    expiresAt: number | null;
    batch: string;
    note: string;
    codeHint: string;
    createdAt: number;
};

export type CodeRedemptionRecord = {
    id: string;
    userId: string;
    username: string;
    displayName: string;
    amount: number;
    createdAt: number;
};

/** 用户积分总览行。lastActivityAt 为 null 表示从未产生流水（纯注册未消费）。 */
export type AdminAccountItem = {
    userId: string;
    username: string;
    displayName: string;
    balance: number;
    frozen: number;
    lastActivityAt: number | null;
};

export type AdminAccountPage = {
    total: number;
    limit: number;
    offset: number;
    items: AdminAccountItem[];
};

export async function fetchAdminCodes(params: {
    limit?: number;
    offset?: number;
    status?: string;
    batch?: string;
    search?: string;
} = {}): Promise<RedeemCodePage> {
    const query = new URLSearchParams();
    query.set("limit", String(params.limit ?? 100));
    if (params.offset) query.set("offset", String(params.offset));
    if (params.status && params.status !== "all") query.set("status", params.status);
    if (params.batch) query.set("batch", params.batch);
    if (params.search?.trim()) query.set("search", params.search.trim());
    const data = await apiGet<Partial<RedeemCodePage>>(`/api/credits/admin/codes?${query.toString()}`);
    const codes = Array.isArray(data?.codes) ? data.codes : [];
    return {
        codes,
        total: Number(data?.total ?? codes.length) || 0,
        limit: Number(data?.limit ?? (params.limit ?? 100)) || 100,
        offset: Number(data?.offset ?? 0) || 0,
        summary: data?.summary || {
            total: codes.length,
            active: codes.filter((c) => c.status === "active").length,
            used: codes.filter((c) => c.status === "used").length,
            expired: codes.filter((c) => c.status === "expired").length,
            disabled: codes.filter((c) => c.status === "disabled").length,
            totalIssuedPoints: codes.reduce((acc, c) => acc + c.amount * c.maxUses, 0),
            totalRedeemedPoints: codes.reduce((acc, c) => acc + c.amount * c.usedCount, 0),
        },
        batches: Array.isArray(data?.batches) ? data.batches : [],
    };
}

/** 全员积分总览：分页 + 搜索（用户点名要的，用户多了必须能翻页和搜人）。 */
export async function fetchAdminAccounts(params: { limit?: number; offset?: number; search?: string } = {}): Promise<AdminAccountPage> {
    const query = new URLSearchParams();
    query.set("limit", String(params.limit ?? 50));
    query.set("offset", String(params.offset ?? 0));
    if (params.search?.trim()) query.set("search", params.search.trim());
    const data = await apiGet<AdminAccountPage>(`/api/credits/admin/users?${query.toString()}`);
    return { total: Number(data?.total) || 0, limit: Number(data?.limit) || 50, offset: Number(data?.offset) || 0, items: Array.isArray(data?.items) ? data.items : [] };
}

export async function fetchAdminLedger(userId: string, limit = 200): Promise<CreditLedgerItem[]> {
    const data = await apiGet<{ items: CreditLedgerItem[] }>(`/api/credits/admin/ledger/${encodeURIComponent(userId)}?limit=${limit}`);
    return Array.isArray(data?.items) ? data.items : [];
}

/** 管理员给账号充值（走既有 grant 接口，流水记 admin-grant）。 */
export async function grantCredits(userId: string, amount: number, reason = "admin-grant"): Promise<{ balance: number; frozen: number }> {
    return apiPost<{ balance: number; frozen: number }>("/api/credits/grant", { userId, amount, reason });
}

/** 管理员建单个兑换码。返回值里的 code 是**明文，仅此一次**，之后库里只有 sha256。 */
export async function createRedeemCode(input: {
    amount: number;
    maxUses?: number;
    expiresAt?: number | null;
    note?: string;
    batch?: string;
    prefix?: string;
    codeLength?: number;
    code?: string;
}): Promise<CreatedRedeemCode> {
    const data = await apiPost<{ code: CreatedRedeemCode }>("/api/credits/codes", input);
    return data.code;
}

/** 管理员批量建兑换码（1–500 张）。明文数组仅此一次返回。 */
export async function createRedeemCodesBatch(input: {
    amount: number;
    count: number;
    maxUses?: number;
    expiresAt?: number | null;
    note?: string;
    batch?: string;
    prefix?: string;
    codeLength?: number;
    code?: string;
}): Promise<{ codes: CreatedRedeemCode[]; count: number; batch: string }> {
    return apiPost<{ codes: CreatedRedeemCode[]; count: number; batch: string }>("/api/credits/codes/batch", input);
}

export async function updateRedeemCode(
    id: string,
    patch: { disabled?: boolean; note?: string; batch?: string; expiresAt?: number | null; maxUses?: number },
): Promise<RedeemCodeItem> {
    const res = await fetch(`/api/credits/admin/codes/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(patch),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: RedeemCodeItem };
    if (!res.ok || data.ok === false || !data.code) {
        throw new Error(data.error || `更新失败 (${res.status})`);
    }
    return data.code;
}

export async function deleteRedeemCode(id: string): Promise<{ deleted: boolean }> {
    return apiDelete<{ deleted: boolean }>(`/api/credits/admin/codes/${encodeURIComponent(id)}`);
}

export async function batchActionRedeemCodes(input: {
    action: "disable" | "enable" | "delete-unused";
    ids?: string[];
    batch?: string;
}): Promise<{ action: string; affected: number }> {
    return apiPost<{ action: string; affected: number }>("/api/credits/admin/codes/batch-action", input);
}

export async function fetchCodeRedemptions(id: string, limit = 200): Promise<CodeRedemptionRecord[]> {
    const data = await apiGet<{ items: CodeRedemptionRecord[] }>(`/api/credits/admin/codes/${encodeURIComponent(id)}/redemptions?limit=${limit}`);
    return Array.isArray(data?.items) ? data.items : [];
}

/**
 * 按模型名与档位估算本次生成的积分（前端显示「预计 X 分」用）。
 *
 * 与服务端 priceRules.resolvePrice 同一套匹配规则（priority 降序、includes 前缀匹配）。
 * ⚠️ 这只是**显示用的估算**：真正扣费以服务端为准，两边规则若漂移，用户看到的数字会不准。
 * 服务端未命中规则时会「不扣费」，这里返回 null 表示「不显示价格」。
 */
export function estimatePoints(rules: PriceRule[], model: string, resolution?: string): number {
    return estimateKindPoints(rules, "image", model, resolution);
}

/**
 * 视频估算：扣分 = ⌈秒数 × 分/秒[档位]⌉，与服务端 resolveVideoPrice 同款
 * （kind='video'、exact 优先且名字相等、priority 降序、长 pattern 先命中、includes）。
 * 档位按短边归一（864x480 → 480p；720p → 768p 档；≥1080 → 1080p）；缺省按 768p。
 * 未命中规则返回 null = 不显示价格（漏配=免费放行口径）。
 */
export function estimateVideoPoints(rules: PriceRule[], model: string, resolution: string | undefined, seconds: number | undefined, refVideoSeconds = 0): number {
    if (!rules.length || !model) return 0;
    const rule = matchKindRule(rules, "video", model);
    if (!rule) return 0;
    const tier = normalizeVideoTier(resolution);
    const rawSecs = Number(seconds);
    const secs = Number.isFinite(rawSecs) && rawSecs > 0 ? Math.max(1, Math.round(rawSecs)) : 5;
    const perSecond = rule.points[tier];
    if (!Number.isFinite(perSecond) || perSecond <= 0) return 0;
    // 参考视频加价：按参考视频总时长（秒）× 规则里的「参考视频 积分/秒」；没有配置或不传时为 0。
    const refSecs = Math.max(0, Number(refVideoSeconds) || 0);
    const refPerSecond = Math.max(0, Number(rule.refVideoPoints) || 0);
    return Math.ceil(secs * perSecond + refSecs * refPerSecond);
}

/** 悬停算式里的数字：整数原样，小数额保留最多两位并去掉尾零。 */
function formatVideoEstimateNumber(value: number): string {
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

/**
 * 视频预估积分的悬停算式，口径与 {@link estimateVideoPoints} 完全一致（同一匹配规则 / 档位 / 取整）：
 * - 普通按秒模型：`9 积分/秒 × 6 秒`
 * - 配了参考视频加价且本次挂了参考视频时，追加第二行：`+ 参考视频 2 积分/秒 × 5 秒`
 * 未命中规则 / 该档免费 / 无单价可展示时返回空数组，由调用方保留原兜底文案。
 */
export function videoEstimateFormulaLines(
    rules: PriceRule[],
    model: string,
    resolution: string | undefined,
    seconds: number | string | undefined,
    refVideoSeconds = 0,
): string[] {
    if (!rules.length || !model) return [];
    const rule = matchKindRule(rules, "video", model);
    if (!rule) return [];
    const tier = normalizeVideoTier(resolution);
    const rawSecs = Number(seconds);
    const secs = Number.isFinite(rawSecs) && rawSecs > 0 ? Math.max(1, Math.round(rawSecs)) : 5;
    const perSecond = rule.points[tier];
    if (!Number.isFinite(perSecond) || perSecond <= 0) return [];
    const lines = [`${formatVideoEstimateNumber(perSecond)} 积分/秒 × ${formatVideoEstimateNumber(secs)} 秒`];
    const refSecs = Math.max(0, Number(refVideoSeconds) || 0);
    const refPerSecond = Math.max(0, Number(rule.refVideoPoints) || 0);
    if (refSecs > 0 && refPerSecond > 0) {
        lines.push(`+ 参考视频 ${formatVideoEstimateNumber(refPerSecond)} 积分/秒 × ${formatVideoEstimateNumber(refSecs)} 秒`);
    }
    return lines;
}

/** 音频估算：按次计价（本地引擎 ace/music3/sfx、TTS dub/chat、云端 speech），与服务端 resolveAudioPrice 同款。 */
export function estimateAudioPoints(rules: PriceRule[], model: string): number {
    if (!rules.length || !model) return 0;
    const rule = matchKindRule(rules, "audio", model);
    if (!rule) return 0;
    const points = rule.points["1k"];
    return Number.isFinite(points) && points > 0 ? points : 0;
}

/** 文本估算：按次计价（分/次），与服务端 resolveTextPrice 同款。免费（漏配/0 分）返回 0。 */
export function estimateTextPoints(rules: PriceRule[], model: string): number {
    if (!rules.length || !model) return 0;
    const rule = matchKindRule(rules, "text", model);
    if (!rule) return 0;
    const points = rule.points["1k"];
    return Number.isFinite(points) && points > 0 ? points : 0;
}

/** 本地工具估算（抠图 matting / 超分 upscale）：按次计价（分/次），与服务端 resolveToolPrice 同款。 */
export function estimateToolPoints(rules: PriceRule[], tool: string): number {
    if (!rules.length || !tool) return 0;
    const rule = matchKindRule(rules, "tool", tool);
    if (!rule) return 0;
    const points = rule.points["1k"];
    return Number.isFinite(points) && points > 0 ? points : 0;
}

const NON_CHARGE_REASONS = new Set(["grant", "admin-grant", "admin-deduct", "redeem", "bootstrap", "signup", "welcome"]);

export type TurnCreditBreakdownItem = {
    reason: string;
    points: number;
    count: number;
};

/**
 * 汇总单轮 Agent 对话实际消耗的积分（基于服务端 credit_ledger 真实流水对账）：
 * - 只计入本轮新增（不在 beforeIds 内）、非退款（status !== "refunded"）、非充值/发放类的真实扣费；
 * - 与服务端实际扣费 100% 一致，含多轮思考与工具调用（生图/生视频/抠图/超分等）。
 */
export function summarizeTurnCreditCharges(
    beforeIds: ReadonlySet<string>,
    afterLedger: CreditLedgerItem[],
): { total: number; breakdown: TurnCreditBreakdownItem[] } {
    const byReason = new Map<string, { points: number; count: number }>();
    let total = 0;
    for (const item of afterLedger) {
        if (!item || !item.id || beforeIds.has(item.id)) continue;
        if (item.status === "refunded") continue;
        const reason = String(item.reason || "").trim().toLowerCase();
        if (!reason || NON_CHARGE_REASONS.has(reason)) continue;
        const pts = Number(item.amount) || 0;
        if (pts <= 0) continue;
        total += pts;
        const prev = byReason.get(reason);
        if (prev) {
            prev.points += pts;
            prev.count += 1;
        } else {
            byReason.set(reason, { points: pts, count: 1 });
        }
    }
    const breakdown: TurnCreditBreakdownItem[] = Array.from(byReason.entries()).map(([reason, data]) => ({
        reason,
        points: data.points,
        count: data.count,
    }));
    return { total, breakdown };
}

const REASON_LABELS_ZH: Record<string, string> = {
    text: "对话",
    image: "生图",
    video: "视频",
    audio: "音频",
    matting: "抠图",
    upscale: "超分",
};

const REASON_LABELS_EN: Record<string, string> = {
    text: "Chat",
    image: "Image",
    video: "Video",
    audio: "Audio",
    matting: "Matting",
    upscale: "Upscale",
};

export function formatTurnCreditDetail(breakdown: TurnCreditBreakdownItem[], english = false): string {
    if (!breakdown.length) return "";
    const labels = english ? REASON_LABELS_EN : REASON_LABELS_ZH;
    return breakdown
        .map((item) => {
            const label = labels[item.reason] || item.reason;
            return english ? `${label} ${item.points}` : `${label} ${item.points} 积分`;
        })
        .join(" · ");
}

function estimateKindPoints(rules: PriceRule[], kind: PriceRuleKind, model: string, resolution?: string): number {
    // 2026-11-22 用户拍板：免费也要亮徽标 —— 未命中规则（漏配）或该档 0 分都返回 **0**（表示免费），
    // 不再返回 null 隐藏徽标；价表未加载（rules 空）由调用方（面板）的 priceRules.length 闸门兜底隐藏。
    if (!rules.length || !model) return 0;
    const tier = kind === "video" ? normalizeVideoTier(resolution) : normalizeTier(resolution);
    const rule = matchKindRule(rules, kind, model);
    if (!rule) return 0;
    const points = rule.points[tier];
    return Number.isFinite(points) && (points as number) > 0 ? (points as number) : 0;
}

/** 剥掉模型串的渠道后缀：「模型名（渠道名）」/「模型名@渠道id」——与服务端 priceRules.stripChannelRef、
 *  use-config-store 的 baseModelName 同语义。画布下拉的值带后缀（路由用），定价匹配的对象是纯模型名；
 *  不剥的话「单独定价」永远打不中带后缀的真实值（2026-11-22 用户实测踩过：预估与扣费都落到种子价）。 */
function parseModelRef(model: string, extraRefs?: string | string[]): { name: string; refs: Set<string> } {
    const raw = (model || "").trim();
    const refs = new Set<string>();
    const addRef = (v: string | undefined) => {
        const s = String(v || "").trim().toLowerCase();
        if (s && s !== "gateway" && s !== "default") refs.add(s);
    };
    let body = raw;
    const sep = body.indexOf("::");
    if (sep > 0) {
        addRef(body.slice(0, sep));
        body = body.slice(sep + 2).trim();
    }
    const paren = body.lastIndexOf("（");
    if (paren > 0 && body.endsWith("）")) {
        addRef(body.slice(paren + 1, -1));
        body = body.slice(0, paren).trim();
    }
    const at = body.lastIndexOf("@");
    if (at > 0) {
        addRef(body.slice(at + 1));
        body = body.slice(0, at).trim();
    }
    if (Array.isArray(extraRefs)) extraRefs.forEach(addRef);
    else if (typeof extraRefs === "string") addRef(extraRefs);
    return { name: body.toLowerCase(), refs };
}

/** 与服务端 resolvePrice/resolveVideoPrice 同款匹配：按渠道单独定价 (`providerId::model`) 最先 → 纯模型单独定价次之 → 关键词规则（priority 降序 → 长 pattern）。 */
export function matchKindRule(rules: PriceRule[], kind: PriceRuleKind, model: string, channelRefs?: string | string[]): PriceRule | null {
    const { name, refs } = parseModelRef(model, channelRefs);
    if (!name) return null;
    const sameKind = rules.filter((r) => r.enabled && (r.kind || "image") === kind);
    if (refs.size) {
        for (const rule of sameKind) {
            if (!rule.exact || !rule.pattern) continue;
            const pattern = rule.pattern.trim().toLowerCase();
            const sep = pattern.indexOf("::");
            if (sep <= 0) continue;
            const ruleChannel = pattern.slice(0, sep).trim();
            const ruleModel = pattern.slice(sep + 2).trim();
            if (ruleModel !== name) continue;
            if (refs.has(ruleChannel)) return rule;
            if (Array.isArray(rule.channelAliases) && rule.channelAliases.some((alias) => refs.has(alias.trim().toLowerCase()))) {
                return rule;
            }
        }
    }
    for (const rule of sameKind) {
        if (!rule.exact || !rule.pattern) continue;
        const pattern = rule.pattern.trim().toLowerCase();
        if (pattern.includes("::")) continue;
        if (pattern === name) return rule;
    }
    const keywords = sameKind
        .filter((r) => !r.exact && r.pattern)
        .sort((a, b) => b.priority - a.priority || b.pattern.length - a.pattern.length);
    for (const rule of keywords) {
        if (name.includes(rule.pattern.trim().toLowerCase())) return rule;
    }
    return null;
}

/** 与服务端 normalizeVideoTier 同款（四档，2026-11-22 四改）：档位指高度这一边 —— WxH 取短边，纯值直接判；
 *  ≤540 → 480p（'1k' 键位），541–767 → 720p（'720' 键位），768–1079 → 768p（'2k' 键位），≥1080 → 1080p（'4k' 键位）。 */
function normalizeVideoTier(resolution?: string): "1k" | "720" | "2k" | "4k" {
    const value = (resolution || "").trim().toLowerCase();
    const pair = value.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/);
    const height = pair
        ? Math.min(Number(pair[1]), Number(pair[2]))
        : value === "2k" || value === "qhd"
          ? 1440
          : value === "4k" || value === "uhd"
            ? 2160
            : Number(value.match(/^(\d{3,4})(?:p)?$/)?.[1] || value.match(/(\d{3,4})p/)?.[1] || 0);
    if (!height) return "2k"; // 缺省按 768p 档（宁多不少，与服务端一致）
    if (height <= 540) return "1k";
    if (height < 768) return "720";
    if (height < 1080) return "2k";
    return "4k";
}

function normalizeTier(resolution?: string): "1k" | "2k" | "4k" | "8k" {
    const value = (resolution || "").trim().toLowerCase();
    if (value === "1k" || value === "2k" || value === "4k" || value === "8k") return value;
    const pixels = value.match(/(\d{3,5})\s*[x×]\s*(\d{3,5})/);
    const longest = pixels ? Math.max(Number(pixels[1]), Number(pixels[2])) : Number(value.match(/^(\d{3,5})$/)?.[1] || 0);
    if (longest && longest <= 1280) return "1k";
    if (longest && longest > 4096) return "8k";
    if (longest && longest > 2048) return "4k";
    return "2k";
}
