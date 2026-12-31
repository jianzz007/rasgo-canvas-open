import type { AgentChatItem } from "@/stores/use-agent-store";

export type WebAgentThreadRecord = {
    id: string;
    preview: string;
    createdAt: number;
    updatedAt: number;
    messages: AgentChatItem[];
    canvasId?: string;
    /** 用户自定义线程名（历史页重命名）；空 = 用 preview。 */
    name?: string;
    /** 置顶时间戳（毫秒）；有值排最前，再按 updatedAt 倒序。 */
    pinnedAt?: number;
};

export type RemoteAgentThreadRecord = {
    id: string;
    thread: WebAgentThreadRecord | null;
    createdAt?: number;
    updatedAt: number;
    deletedAt?: number | null;
};

export const WEB_THREADS_MAX = 50;

/**
 * 有效对话判据：只要本线程产生过有价值的 Agent 输出或动作，就必须保留为历史，
 * 避免「已出图/已调工具，但收尾总结失败或中途刷新」时被误删。
 */
export function hasPersistedThreadContent(messages: Array<Partial<AgentChatItem>> | undefined): boolean {
    if (!Array.isArray(messages) || !messages.length) return false;
    return messages.some((item) => {
        if (!item) return false;
        if (item.role === "tool") return true;
        if (item.role !== "assistant") return false;
        return Boolean(
            item.text?.trim()
            || item.reasoningText?.trim()
            || item.attachments?.some((att) => !att.loading && Boolean(att.url))
            || item.creditsCost != null,
        );
    });
}

/**
 * 落盘前清理瞬态流式字段：
 * 中途检查点（checkpoint）或异常收尾时，不把 `streamId`、`reasoningActive: true`、
 * `loading: true` 的生图占位写进持久化存储，防止刷新恢复后卡片永久转圈。
 * 返回新数组，不修改调用方内存中的 live 消息。
 */
export function sanitizeMessagesForPersistence(
    messages: AgentChatItem[],
    thinkingDoneLabel: string,
): AgentChatItem[] {
    const out: AgentChatItem[] = [];
    for (const item of messages) {
        const readyAttachments = item.attachments?.filter((att) => !att.loading && Boolean(att.url));
        const attachments = item.attachments ? (readyAttachments?.length ? readyAttachments : undefined) : undefined;
        if (item.role === "assistant") {
            const hasText = Boolean(item.text?.trim());
            const hasReasoning = Boolean(item.reasoningText?.trim());
            const hasAttachments = Boolean(attachments?.length);
            const hasCredits = item.creditsCost != null;
            if (!hasText && !hasReasoning && !hasAttachments && !hasCredits) {
                continue;
            }
            const next: AgentChatItem = {
                ...item,
                attachments,
                streamId: undefined,
                reasoningActive: false,
                reasoningLabel: item.reasoningActive
                    ? (hasReasoning ? thinkingDoneLabel : undefined)
                    : item.reasoningLabel,
            };
            out.push(next);
            continue;
        }
        if (item.streamId || item.attachments !== attachments) {
            out.push({ ...item, attachments, streamId: undefined });
        } else {
            out.push(item);
        }
    }
    return out;
}

/** 置顶优先（pinnedAt 倒序），其余按 updatedAt 倒序。 */
export function sortWebThreads<T extends { pinnedAt?: number; updatedAt: number }>(threads: T[]): T[] {
    return [...threads].sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0) || b.updatedAt - a.updatedAt);
}

/**
 * 合并远端增量与本地线程记录（按 id 并集 + 墓碑优先）。
 * 合并后按置顶/更新时间排序并裁剪至 maxThreads，确保新线程与置顶线程不会被旧记录挤掉。
 */
export function mergeWebThreadRecords(
    local: WebAgentThreadRecord[],
    remoteRecords: RemoteAgentThreadRecord[],
    localTombstones: Record<string, number>,
    maxThreads = WEB_THREADS_MAX,
): { merged: WebAgentThreadRecord[]; tombstones: Record<string, number> } {
    const tombstones: Record<string, number> = { ...localTombstones };
    const byId = new Map(local.map((t) => [t.id, t]));
    const merged: WebAgentThreadRecord[] = [];

    for (const record of remoteRecords) {
        if (!record || !record.id) continue;
        if (record.deletedAt) {
            const at = Number(record.deletedAt) || Math.floor(Date.now() / 1000);
            if (!tombstones[record.id] || at > tombstones[record.id]) tombstones[record.id] = at;
            byId.delete(record.id);
            continue;
        }
        if (tombstones[record.id]) {
            byId.delete(record.id);
            continue;
        }
        if (!record.thread) continue;

        const existing = byId.get(record.id);
        const remoteThread: WebAgentThreadRecord = {
            ...record.thread,
            id: record.id,
            createdAt: record.thread.createdAt || record.createdAt || record.updatedAt,
            updatedAt: record.thread.updatedAt || record.updatedAt,
        };
        if (!existing || remoteThread.updatedAt > existing.updatedAt) {
            merged.push({
                ...remoteThread,
                name: remoteThread.name ?? existing?.name,
                pinnedAt: remoteThread.pinnedAt ?? existing?.pinnedAt,
            });
        } else {
            merged.push({
                ...existing,
                name: existing.name ?? remoteThread.name,
                pinnedAt: existing.pinnedAt ?? remoteThread.pinnedAt,
            });
        }
        byId.delete(record.id);
    }

    for (const thread of byId.values()) {
        if (tombstones[thread.id]) continue;
        merged.push(thread);
    }

    const filtered = sortWebThreads(merged.filter((thread) => hasPersistedThreadContent(thread.messages))).slice(0, maxThreads);
    return { merged: filtered, tombstones };
}
