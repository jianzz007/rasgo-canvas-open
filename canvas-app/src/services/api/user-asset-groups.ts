import { apiGet, apiPut } from "@/services/api/request";

import type { GroupRecord } from "@/services/asset-group-merge";

/**
 * 资产分组记录的读写（逐条 + 墓碑，同资产库 / 工作流模板机制）。
 *
 * ⚠️ 别改回 `/api/user-data/asset-groups` 那份整份快照：快照写入是无条件覆盖，
 * 任何一台本机分组为空的设备登录后回传一次就把服务端别处的分组全抹掉（实测事故：
 * 2026-10-27 admin 的分组在换电脑登录后消失）。详见 `server/userAssetGroups.js` 顶部。
 *
 * 服务端按**会话里的 user_id** 归属（URL 里没有用户 id），不存在越权读别人分组的可能。
 */
export async function fetchAssetGroupRecords(since = 0) {
    return apiGet<{ since: number; records: GroupRecord[] }>("/api/user-asset-groups", { since });
}

/** 上传若干记录（新增/更新带 payload，删除用 deletedAt 墓碑）。 */
export async function saveAssetGroupRecords(records: GroupRecord[]) {
    if (!records.length) return { applied: 0, total: 0 };
    return apiPut<{ applied: number; total: number }>("/api/user-asset-groups", { records });
}
