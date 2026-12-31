/**
 * 全局名次排序（2026-12-16）：画布下拉 canvasModelsByCapability 与管理端「内置网关模型」列表共用同一口径。
 * 规则：按 rank 升序稳定排序；rank 不是数字的（老服务端 / 未配置）视为 +Infinity，排最后并保持原相对顺序。
 * 纯函数、零依赖，可在 node 下直接跑单测（不需要 window / localStorage 桩）。
 */

export function rankValue(rank: unknown): number {
    return typeof rank === "number" && !Number.isNaN(rank) ? rank : Number.POSITIVE_INFINITY;
}

export function stableSortByRank<T>(items: readonly T[], rankOf: (item: T) => number | undefined): T[] {
    return items
        .map((item, index) => ({ item, index, rank: rankValue(rankOf(item)) }))
        .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank < b.rank ? -1 : 1))
        .map((entry) => entry.item);
}

/**
 * 管理端渠道抽屉：云端行（allModelEntries，服务端已按 rank 排好）+ 本地行（accessSnapshot.localModels）合并。
 * 本地行名次取 settings.modelChannel.localModelRanks（键 local-comfyui::模型名，即 entryKeyOf(row)）。
 * 之前是 [...云端, ...本地] 恒定追加末尾，persistOrder 重算后把刚拖的位置覆盖 → 列表回弹。
 */
export function mergeGatewayRowsByRank<T extends { rank?: number }>(
    cloudRows: readonly T[],
    localRows: readonly T[],
    localRanks: Record<string, number> | undefined,
    keyOf: (row: T) => string,
): T[] {
    const rankedLocal = localRows.map((row) => {
        const rank = localRanks?.[keyOf(row)];
        return typeof rank === "number" ? { ...row, rank } : row;
    });
    return stableSortByRank([...cloudRows, ...rankedLocal], (row) => row.rank);
}