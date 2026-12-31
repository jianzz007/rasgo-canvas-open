import { apiGet, apiPut } from "@/services/api/request";

import type { WorkflowTemplateRecord } from "@/types/workflow-template";

/**
 * 工作流模板记录的读写（逐条 + 墓碑，同资产库/Agent 线程机制）。
 *
 * 与 `user-data.ts` 的分工：模板是「逐条增 / 删 / 改」的数据，整份快照表达不了删除传播
 * （A 机删了、B 机的整份上传会把死模板救活），必须逐条。
 * 服务端按**会话里的 user_id** 归属（URL 里没有用户 id），不存在越权读别人模板的可能。
 */
export async function fetchWorkflowTemplateRecords(since = 0) {
    return apiGet<{ since: number; records: WorkflowTemplateRecord[] }>("/api/workflow-templates", { since });
}

/** 上传若干记录（新增/更新带 template，删除用 deletedAt 墓碑）。 */
export async function saveWorkflowTemplateRecords(records: WorkflowTemplateRecord[]) {
    if (!records.length) return { applied: 0, total: 0 };
    return apiPut<{ applied: number; total: number }>("/api/workflow-templates", { records });
}
