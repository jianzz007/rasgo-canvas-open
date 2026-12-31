import { apiGet } from "@/services/api/request";

/**
 * 模型近期成功率（2026-12-09，用户口径：全站、最近 10 次、绿/红/实心灰三态、悬停不给失败原因）。
 * 服务端：server/usageStats.js#getModelHealth，接口 GET /api/stats/model-health。
 * 只拿得到「纯模型名键 + 0/1 序列」，没有渠道 / baseUrl / 用户（脱敏）。
 */
export const MODEL_HEALTH_WINDOW = 10;

export type ModelHealthEntry = {
    /** 从早到新，1=成功 0=失败；长度 = count（≤ 10） */
    seq: number[];
    count: number;
    ok: number;
    /** 最近一次计入的失败时间戳（ms），无失败为 null；不含失败原因 */
    lastFailAt?: number | null;
};
export type ModelHealthMap = Record<string, ModelHealthEntry>;

export type ModelHealthRealtimeSlot = {
    ok: 0 | 1;
    at: number;
    durationMs: number;
} | null;

export type ModelHealthH24Slot = {
    startAt: number;
    endAt: number;
    ok: number;
    total: number;
    rate: number | null;
};

export type ModelHealthD7Slot = {
    day: string;
    ok: number;
    total: number;
    rate: number | null;
};

export type ModelHealthDetailEntry = {
    realtime: { slots: ModelHealthRealtimeSlot[]; ok: number; total: number; rate: number | null };
    h24: { slots: ModelHealthH24Slot[]; ok: number; total: number; rate: number | null };
    d7: { slots: ModelHealthD7Slot[]; ok: number; total: number; rate: number | null };
    avgDurationMs: number | null;
    totalCalls: number;
    lastAt: number | null;
    lastFailAt: number | null;
};

export type ModelHealthDetailResponse = {
    generatedAt: number;
    overall: ModelHealthDetailEntry;
    models: Record<string, ModelHealthDetailEntry>;
    byChannel: Record<string, ModelHealthDetailEntry>;
};

const TTL_MS = 15 * 1000;
let cache: { at: number; data: ModelHealthMap; byChannel: ModelHealthMap } | null = null;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

/**
 * 模型名归一键 —— 与服务端 usageStats.modelHealthKey **必须一致**：
 * 剥「渠道::」前缀 → 剥尾部「（渠道名/别名）」→ 剥「@渠道id」→ 剥「厂商/」前缀 → 小写。
 */
export function modelHealthKey(raw: string): string {
    let s = String(raw || "").trim();
    const sep = s.indexOf("::");
    if (sep >= 0) s = s.slice(sep + 2);
    s = s.replace(/\s*[（(][^（）()]*[）)]\s*$/, "");
    const at = s.lastIndexOf("@");
    if (at > 0) s = s.slice(0, at);
    const slash = s.lastIndexOf("/");
    if (slash >= 0) s = s.slice(slash + 1);
    return s.trim().toLowerCase();
}

/** 提取模型值尾部括号内的渠道标识（如 "gemini-nano-banana-3（gemini）" / "（e68cd4f7）"）。 */
export function extractModelChannelTag(raw: string): string {
    const s = String(raw || "").trim();
    const sep = s.indexOf("::");
    const name = sep >= 0 ? s.slice(sep + 2) : s;
    const m = name.match(/[（(]([^（）()]+)[）)]\s*$/);
    return m ? m[1].trim().toLowerCase() : "";
}

/**
 * 为下拉选项解析近期稳定性：优先命中同模型 + 同渠道/别名分桶（byChannel）；
 * 当同模型在列表中出现多次（allowModelFallback === false）或 byChannel 已有同模型其他渠道记录时，
 * 禁止回退全站模型聚合（models[key]），避免新配/未用过的渠道借用同名中转渠道的记录。
 */
export function resolveOptionModelHealth(
    models: ModelHealthMap | null,
    byChannel: ModelHealthMap | null,
    option: string,
    options?: { channelTags?: string[]; allowModelFallback?: boolean },
): ModelHealthEntry | undefined {
    const key = modelHealthKey(option);
    if (!key) return undefined;
    const rawTags = [extractModelChannelTag(option), ...(options?.channelTags || [])];
    const tags = Array.from(new Set(rawTags.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean)));
    for (const tag of tags) {
        const hit = byChannel?.[`${key}::${tag}`];
        if (hit) return hit;
    }
    const hasOtherChannelData = Object.keys(byChannel || {}).some((ck) => ck.startsWith(`${key}::`));
    const canFallback = options?.allowModelFallback !== false && (!tags.length || !hasOtherChannelData);
    return canFallback ? models?.[key] : undefined;
}

export function getModelHealthSnapshot(): ModelHealthMap | null {
    return cache ? cache.data : null;
}

export function getModelHealthByChannelSnapshot(): ModelHealthMap | null {
    return cache ? cache.byChannel : null;
}

export function subscribeModelHealth(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** 打开下拉时调：缓存 15 秒内不重复请求；force=true 跳过缓存立即拉取；失败静默。 */
export function refreshModelHealth(force = false): void {
    if (!force && cache && Date.now() - cache.at < TTL_MS) return;
    if (inflight) return;
    inflight = apiGet<{ window?: number; models?: ModelHealthMap; byChannel?: ModelHealthMap }>("/api/stats/model-health")
        .then((data) => {
            cache = {
                at: Date.now(),
                data: data && typeof data.models === "object" && data.models ? data.models : {},
                byChannel: data && typeof data.byChannel === "object" && data.byChannel ? data.byChannel : {},
            };
            listeners.forEach((listener) => listener());
        })
        .catch((error) => {
            if (typeof console !== "undefined") console.warn("[model-health] 拉取失败（不影响选模型）", error);
        })
        .finally(() => {
            inflight = null;
        });
}

const DETAIL_TTL_MS = 15 * 1000;
let detailCache: { at: number; data: ModelHealthDetailResponse } | null = null;
let detailInflight: Promise<ModelHealthDetailResponse | null> | null = null;

/** 生成完成（成功或失败）后立即失效可用度缓存；若当前有订阅组件则顺手拉取最新数据，避免必须刷新整页。 */
export function invalidateModelHealth(): void {
    cache = null;
    detailCache = null;
    if (listeners.size > 0) refreshModelHealth(true);
}

/** 管理员内置网关多时间窗可用度明细（实时 / 24h / 7d）。 */
export async function fetchModelHealthDetail(force = false): Promise<ModelHealthDetailResponse | null> {
    if (!force && detailCache && Date.now() - detailCache.at < DETAIL_TTL_MS) {
        return detailCache.data;
    }
    if (!force && detailInflight) return detailInflight;
    const req = apiGet<ModelHealthDetailResponse>("/api/stats/model-health/detail")
        .then((data) => {
            if (data && typeof data === "object" && data.models) {
                detailCache = { at: Date.now(), data };
                return data;
            }
            return null;
        })
        .catch(() => null)
        .finally(() => {
            if (detailInflight === req) detailInflight = null;
        });
    detailInflight = req;
    return req;
}

/**
 * 为内置网关的某条模型记录匹配最精确的可用度明细：
 * 优先匹配同模型+同上游渠道细分（channel 名或 providerId），无细分时回退到全站同模型聚合。
 */
export function resolveGatewayEntryHealth(
    detail: ModelHealthDetailResponse | null,
    entry: { name: string; channel?: string; providerId?: string; ref?: string },
    options?: { allowModelFallback?: boolean },
): { data: ModelHealthDetailEntry | null; scope: "channel" | "model" | "none" } {
    if (!detail) return { data: null, scope: "none" };
    const key = modelHealthKey(entry.name);
    if (!key) return { data: null, scope: "none" };
    const channelTag = String(entry.channel || "").trim().toLowerCase();
    if (channelTag && detail.byChannel?.[`${key}::${channelTag}`]) {
        return { data: detail.byChannel[`${key}::${channelTag}`], scope: "channel" };
    }
    const refTag = String(entry.ref || "").trim().toLowerCase();
    if (refTag && detail.byChannel?.[`${key}::${refTag}`]) {
        return { data: detail.byChannel[`${key}::${refTag}`], scope: "channel" };
    }
    const providerTag = String(entry.providerId || "").trim().toLowerCase();
    if (providerTag && detail.byChannel?.[`${key}::${providerTag}`]) {
        return { data: detail.byChannel[`${key}::${providerTag}`], scope: "channel" };
    }
    // 若同模型跨多个渠道配置（allowModelFallback === false）或 byChannel 已有其他渠道细分，
    // 不得回退全站模型聚合，避免新配/无记录渠道把别的渠道失败记录挂到自己身上。
    const hasChannelIdentity = Boolean(channelTag || refTag || providerTag);
    const hasOtherChannelData = Object.keys(detail.byChannel || {}).some((ck) => ck.startsWith(`${key}::`));
    const canFallback = options?.allowModelFallback !== false && (!hasChannelIdentity || !hasOtherChannelData);
    if (canFallback && detail.models?.[key]) {
        return { data: detail.models[key], scope: "model" };
    }
    return { data: null, scope: "none" };
}
