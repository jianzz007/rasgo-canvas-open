/**
 * 项目记忆跨设备同步的纯函数层（2026-10-25，用户拍板「记忆要跟账号走」）。
 * 零依赖、零 IO —— 合并语义可被 node 直测（同 asset-merge 的拆分理由）。
 *
 * 存储形态 v2：Record<projectId, { entries, updatedAt }>。
 * - **按项目桶 LWW**（整桶新者胜）：删条目/清空会把桶的 updatedAt 顶到最新，删除因此能传播
 *   （纯按条并集的方案删不掉 —— 资产同步踩过，那套要墓碑；记忆体量小，整桶 LWW 换来免墓碑）。
 * - 代价（如实）：两台设备**并发改同一个项目**的记忆时，旧的一方整桶被覆盖 —— 单人双设备的
 *   实际使用里窗口极小，可接受。
 * - 兼容旧形态（Record<projectId, entries[]> 与更早的单 blob）在 normalize 里就地迁移。
 */

export type ProjectMemoryEntry = { id: string; projectId: string; content: string; createdAt: number; updatedAt: number; source?: { threadId?: string; turnText?: string } };
export type MemoryBucket = { entries: ProjectMemoryEntry[]; updatedAt: number };
export type MemoryMap = Record<string, MemoryBucket>;

function legacyEntriesToBucket(projectId: string, value: unknown): MemoryBucket {
    // v2 桶
    if (value && typeof value === "object" && !Array.isArray(value) && "entries" in (value as Record<string, unknown>)) {
        const bucket = value as { entries?: unknown; updatedAt?: unknown };
        const entries = Array.isArray(bucket.entries) ? (bucket.entries as ProjectMemoryEntry[]) : [];
        return { entries, updatedAt: Number(bucket.updatedAt) || entriesMax(entries) };
    }
    // 旧按条数组
    if (Array.isArray(value)) {
        const entries = value as ProjectMemoryEntry[];
        return { entries, updatedAt: entriesMax(entries) };
    }
    // 更早的单 blob（{content, updatedAt}）
    const legacy = value as { content?: string; updatedAt?: number } | null;
    if (legacy?.content) {
        const now = legacy.updatedAt || Date.now();
        const entries = legacy.content.split(/\n+/).map((line) => line.trim()).filter(Boolean)
            .map((line, index) => ({ id: `mem-${now}-${index}`, projectId, content: line, createdAt: now, updatedAt: now }));
        return { entries, updatedAt: now };
    }
    return { entries: [], updatedAt: 0 };
}

function entriesMax(entries: ProjectMemoryEntry[]): number {
    return entries.reduce((max, entry) => Math.max(max, entry.updatedAt || 0), 0);
}

/** 任意本地/服务端读出的旧形态 → v2 map（就地迁移，不改写盘上数据）。 */
export function normalizeMemoryMap(raw: unknown): MemoryMap {
    const map: MemoryMap = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
    for (const [projectId, value] of Object.entries(raw as Record<string, unknown>)) {
        map[projectId] = legacyEntriesToBucket(projectId, value);
    }
    return map;
}

/** 按项目桶 LWW 合并本机与服务端：updatedAt 新者胜；只在一边有的桶直接取；平局取本机（免无谓回写）。 */
export function mergeMemoryMaps(local: MemoryMap, remote: MemoryMap): { merged: MemoryMap; localChanged: boolean; remoteChanged: boolean } {
    const merged: MemoryMap = {};
    let localChanged = false;
    let remoteChanged = false;
    const projectIds = new Set([...Object.keys(local), ...Object.keys(remote)]);
    for (const projectId of projectIds) {
        const a = local[projectId];
        const b = remote[projectId];
        if (a && b) {
            if ((b.updatedAt || 0) > (a.updatedAt || 0)) {
                merged[projectId] = b;
                localChanged = true;
            } else {
                merged[projectId] = a;
                if ((a.updatedAt || 0) > (b.updatedAt || 0)) remoteChanged = true;
            }
        } else if (a) {
            merged[projectId] = a;
            remoteChanged = true; // 服务端缺这个桶 → 回写
        } else if (b) {
            merged[projectId] = b;
            localChanged = true;
        }
    }
    return { merged, localChanged, remoteChanged };
}

/** 桶集合 → 落盘形态（v2 map）。 */
export function serializeMemoryMap(map: MemoryMap): Record<string, MemoryBucket> {
    return { ...map };
}
