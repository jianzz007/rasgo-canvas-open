export type UsageSummary = { ok?: boolean; total?: number; byDay?: unknown[]; byModel?: unknown[]; byUser?: unknown[] };
export async function fetchUsageStats(): Promise<UsageSummary> { return { ok: true, total: 0, byDay: [], byModel: [], byUser: [] }; }
