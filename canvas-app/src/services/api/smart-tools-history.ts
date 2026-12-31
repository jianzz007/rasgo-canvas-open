import { apiGet, apiPut } from "@/services/api/request";
import type { SmartToolSyncRecord } from "@/services/smart-tools-history-merge";
import type { SmartToolHistoryRecord } from "@/stores/use-smart-tools-store";

/**
 * 智能工具历史记录云同步接口（逐条 + 墓碑）。
 * 服务端按会话 user_id 归属隔离，避免空设备覆盖非空历史或删除复活。
 */
export async function fetchSmartToolsHistoryRecords(since = 0) {
    return apiGet<{ since: number; records: Array<SmartToolSyncRecord<SmartToolHistoryRecord>> }>("/api/smart-tools-history", { since });
}

export async function saveSmartToolsHistoryRecords(records: Array<SmartToolSyncRecord<SmartToolHistoryRecord>>) {
    if (!records.length) return { applied: 0, total: 0 };
    return apiPut<{ applied: number; total: number }>("/api/smart-tools-history", { records });
}
