import { apiGet } from "@/services/api/request";

/** 使用统计（2026-11-14 上线；同日下放全员——普通用户由服务端 scope 只返回本人事件）。服务端：server/usageStats.js */
export type UsageHeatmapDay = {
    /** YYYY-MM-DD（服务器本地时区） */
    day: string;
    count: number;
    errors: number;
};

export type UsageTrendRow = {
    day: string;
    model: string;
    /** 服务端按后台配置解析后的自定义显示名（普通用户与管理员同口径） */
    modelLabel?: string;
    count: number;
};

export type UsageByKind = {
    kind: string;
    count: number;
    quantity: number;
    errors: number;
    avgDurationMs: number;
};

export type UsageByModel = {
    model: string;
    modelLabel?: string;
    kind: string;
    count: number;
    quantity: number;
    errors: number;
};

export type UsageByUser = {
    userId: string;
    name: string;
    count: number;
    quantity: number;
    errors: number;
    lastActiveAt: number;
};

export type UsageSummary = {
    trendDays: number;
    heatmap: UsageHeatmapDay[];
    trendRows: UsageTrendRow[];
    byKind: UsageByKind[];
    byModel: UsageByModel[];
    byUser: UsageByUser[];
    total: { count: number; errors: number; avgDurationMs: number; firstAt: number };
};

export async function fetchUsageStats(days = 30): Promise<UsageSummary> {
    const data = await apiGet<UsageSummary>(`/api/stats/usage?days=${days}`);
    return {
        trendDays: Number(data?.trendDays) || 30,
        heatmap: Array.isArray(data?.heatmap) ? data.heatmap : [],
        trendRows: Array.isArray(data?.trendRows) ? data.trendRows : [],
        byKind: Array.isArray(data?.byKind) ? data.byKind : [],
        byModel: Array.isArray(data?.byModel) ? data.byModel : [],
        byUser: Array.isArray(data?.byUser) ? data.byUser : [],
        total: data?.total || { count: 0, errors: 0, avgDurationMs: 0, firstAt: 0 },
    };
}
