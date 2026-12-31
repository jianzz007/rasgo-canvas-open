import { apiGet, apiPut } from "./request";

import type { WebAgentThreadRecord } from "@/lib/agent/web-agent-runtime";

/** 一条线程同步记录：`thread` 为 null 表示该条是墓碑（另一端删了）。 */
export type AgentThreadRecord = {
    id: string;
    thread: WebAgentThreadRecord | null;
    createdAt?: number;
    updatedAt: number;
    deletedAt?: number;
};

/** 拉取增量记录（自 `since` 之后）。 */
export async function fetchAgentThreadRecords(since = 0) {
    return apiGet<{ since: number; records: AgentThreadRecord[] }>("/api/agent-threads", { since });
}

/** 批量写入记录（upsert + 墓碑）。 */
export async function saveAgentThreadRecords(records: AgentThreadRecord[]) {
    if (!records.length) return { applied: 0, total: 0 };
    return apiPut<{ applied: number; total: number }>("/api/agent-threads", { records });
}
