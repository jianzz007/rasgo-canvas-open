import { apiGet, apiPut } from "@/services/api/request";

import type { AssetRecord } from "@/services/asset-merge";

/**
 * 资产库记录的读写（逐条 + 墓碑）。
 *
 * 与 `user-data.ts` 的分工：那个是「整份 JSON 快照」（配置 / 工作台历史），
 * 这个是资产专用的**按 id 记录**接口 —— 只有逐条才能表达增 / 删 / 改，见 `asset-merge.ts` 的说明。
 *
 * 服务端按**会话里的 user_id** 归属（URL 里没有用户 id），不存在越权读别人资产的可能。
 */
export async function fetchAssetRecords(since = 0) {
    return apiGet<{ since: number; records: AssetRecord[] }>("/api/user-assets", { since });
}

/** 上传若干记录（新增/更新用 payload，删除用 deletedAt 墓碑）。 */
export async function saveAssetRecords(records: AssetRecord[]) {
    if (!records.length) return { applied: 0, total: 0 };
    return apiPut<{ applied: number; total: number }>("/api/user-assets", { records });
}
