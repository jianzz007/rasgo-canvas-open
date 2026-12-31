/**
 * 智能工具历史记录「按 id 并集合并 + 墓碑传播」纯函数。
 *
 * 与 `asset-merge.ts` / `asset-group-merge.ts` 同构，抽成无浏览器依赖的纯函数模块，
 * 以便直接用 Node 单测验证跨设备合并、删除传播与 URL 清洗规则。
 */

export type SyncableSmartToolImageRef = {
    url: string;
    storageKey?: string;
    width?: number;
    height?: number;
    mimeType?: string;
    name?: string;
    svgUrl?: string;
    svgStorageKey?: string;
};

export type SyncableSmartToolOutputImage = {
    id: string;
    url: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes?: number;
    mimeType: string;
    label?: string;
    isBackground?: boolean;
    isTransparent?: boolean;
    svgUrl?: string;
    svgStorageKey?: string;
};

export type SyncableSmartToolHistoryRecord = {
    id: string;
    toolId: string;
    createdAt: number;
    updatedAt?: number;
    source: SyncableSmartToolImageRef;
    outputs: SyncableSmartToolOutputImage[];
    model?: string;
    summary?: string;
};

export type SmartToolSyncRecord<T extends SyncableSmartToolHistoryRecord = SyncableSmartToolHistoryRecord> = {
    id: string;
    payload: T | null;
    updatedAt: number;
    deletedAt?: number | null;
};

const MAX_TOMBSTONES = 500;

function rawUrlFromStorageKey(storageKey?: string): string {
    if (!storageKey || !storageKey.startsWith("image:")) return "";
    return `/api/fs/raw/${encodeURIComponent(storageKey.slice("image:".length))}`;
}

/**
 * 将图片 URL 清洗为跨 origin 可用的相对路径：
 * - 有 `storageKey` 时优先用 `/api/fs/raw/<id>`，剥离会跨端失效的 `blob:` 及膨胀体积的 `data:`；
 * - 绝对地址里若包含 `/api/fs/raw/...`，剥离 origin 保留相对路径；
 * - 无 `storageKey` 的临时 `blob:` 跨端无意义，清空。
 */
export function portableSmartToolImageUrl(url: string | undefined, storageKey?: string): string {
    const raw = rawUrlFromStorageKey(storageKey);
    const trimmed = String(url || "").trim();
    if (raw) {
        if (!trimmed || trimmed.startsWith("blob:") || trimmed.startsWith("data:") || trimmed.includes("/api/fs/raw/")) {
            return raw;
        }
    }
    if (trimmed.startsWith("blob:")) return "";
    const fsIdx = trimmed.indexOf("/api/fs/raw/");
    if (fsIdx > 0 && /^https?:\/\//i.test(trimmed)) {
        return trimmed.slice(fsIdx);
    }
    return trimmed;
}

export function sanitizeSmartToolHistoryRecord<T extends SyncableSmartToolHistoryRecord>(record: T): T {
    const sourceUrl = portableSmartToolImageUrl(record.source?.url, record.source?.storageKey);
    const outputs = (record.outputs || [])
        .map((out) => ({
            ...out,
            url: portableSmartToolImageUrl(out.url, out.storageKey),
        }))
        .filter((out) => Boolean(out.url || out.storageKey));

    return {
        ...record,
        createdAt: Number(record.createdAt) || Date.now(),
        updatedAt: Number(record.updatedAt) || Number(record.createdAt) || Date.now(),
        source: {
            ...record.source,
            url: sourceUrl,
        },
        outputs,
    };
}

export function restoreSmartToolHistoryRecord<T extends SyncableSmartToolHistoryRecord>(record: T): T {
    const sourceUrl = record.source?.url && !record.source.url.startsWith("blob:")
        ? record.source.url
        : rawUrlFromStorageKey(record.source?.storageKey);
    const outputs = (record.outputs || [])
        .map((out) => ({
            ...out,
            url: out.url && !out.url.startsWith("blob:") ? out.url : rawUrlFromStorageKey(out.storageKey),
        }))
        .filter((out) => Boolean(out.url || out.storageKey));

    return {
        ...record,
        createdAt: Number(record.createdAt) || 0,
        updatedAt: Number(record.updatedAt) || Number(record.createdAt) || 0,
        source: {
            ...record.source,
            url: sourceUrl,
        },
        outputs,
    };
}

function recordTimestamp(record: { updatedAt?: number; createdAt?: number } | null | undefined): number {
    if (!record) return 0;
    const u = Number(record.updatedAt);
    if (Number.isFinite(u) && u > 0) return u;
    const c = Number(record.createdAt);
    if (Number.isFinite(c) && c > 0) return c;
    return 0;
}

function pruneTombstones(tombstones: Record<string, number>): Record<string, number> {
    const entries = Object.entries(tombstones).filter(([, at]) => Number.isFinite(at) && at > 0);
    if (entries.length <= MAX_TOMBSTONES) {
        return Object.fromEntries(entries);
    }
    entries.sort((a, b) => b[1] - a[1]);
    return Object.fromEntries(entries.slice(0, MAX_TOMBSTONES));
}

/**
 * 合并本机记录、本机墓碑与服务端记录：
 * - 墓碑无条件优先（删除是终态，不会在多设备间复活）；
 * - 活记录按 id 求并集，同 id 按 updatedAt/createdAt 取新；
 * - 返回按 createdAt 倒序截断后的结果，并标注是否需要回传服务端（`needsUpload`）。
 */
export function mergeSmartToolsHistory<T extends SyncableSmartToolHistoryRecord>(
    localRecords: T[],
    localTombstones: Record<string, number>,
    remoteRecords: Array<SmartToolSyncRecord<T>>,
    maxItems = 60,
): {
    records: T[];
    tombstones: Record<string, number>;
    needsUpload: boolean;
} {
    const tombstones: Record<string, number> = {};
    for (const [id, at] of Object.entries(localTombstones || {})) {
        const ts = Number(at);
        if (id && Number.isFinite(ts) && ts > 0) tombstones[id] = ts;
    }

    const remoteMap = new Map<string, SmartToolSyncRecord<T>>();
    for (const remote of Array.isArray(remoteRecords) ? remoteRecords : []) {
        if (!remote?.id) continue;
        remoteMap.set(remote.id, remote);
        if (remote.deletedAt) {
            const delAt = Number(remote.deletedAt) || Number(remote.updatedAt) || Date.now();
            if (!tombstones[remote.id] || delAt > tombstones[remote.id]) {
                tombstones[remote.id] = delAt;
            }
        }
    }

    const byId = new Map<string, T>();
    for (const local of Array.isArray(localRecords) ? localRecords : []) {
        if (!local?.id || tombstones[local.id]) continue;
        const cleaned = restoreSmartToolHistoryRecord(local);
        if (cleaned.outputs.length > 0) {
            byId.set(local.id, cleaned);
        }
    }

    for (const remote of remoteMap.values()) {
        if (remote.deletedAt || tombstones[remote.id] || !remote.payload) continue;
        const restored = restoreSmartToolHistoryRecord({
            ...remote.payload,
            id: remote.id,
            updatedAt: Number(remote.updatedAt) || recordTimestamp(remote.payload),
        } as T);
        if (!restored.outputs.length) continue;

        const existing = byId.get(remote.id);
        if (!existing || recordTimestamp(restored) > recordTimestamp(existing)) {
            byId.set(remote.id, restored);
        }
    }

    const mergedRecords = [...byId.values()]
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
        .slice(0, maxItems);

    const prunedTombstones = pruneTombstones(tombstones);

    let needsUpload = false;
    for (const rec of mergedRecords) {
        const remote = remoteMap.get(rec.id);
        if (!remote || (!remote.deletedAt && recordTimestamp(rec) > (Number(remote.updatedAt) || 0))) {
            needsUpload = true;
            break;
        }
    }
    if (!needsUpload) {
        for (const [id, delAt] of Object.entries(prunedTombstones)) {
            const remote = remoteMap.get(id);
            if (!remote || !remote.deletedAt || delAt > (Number(remote.deletedAt) || 0)) {
                needsUpload = true;
                break;
            }
        }
    }

    return {
        records: mergedRecords,
        tombstones: prunedTombstones,
        needsUpload,
    };
}

export function toSmartToolsSyncRecords<T extends SyncableSmartToolHistoryRecord>(
    records: T[],
    tombstones: Record<string, number>,
): Array<SmartToolSyncRecord<T>> {
    const out: Array<SmartToolSyncRecord<T>> = [];
    const deletedSet = new Set(Object.keys(tombstones || {}));

    for (const rec of records || []) {
        if (!rec?.id || deletedSet.has(rec.id)) continue;
        const sanitized = sanitizeSmartToolHistoryRecord(rec);
        if (!sanitized.outputs.length) continue;
        out.push({
            id: sanitized.id,
            payload: sanitized,
            updatedAt: recordTimestamp(sanitized) || Date.now(),
        });
    }

    for (const [id, at] of Object.entries(tombstones || {})) {
        const ts = Number(at);
        if (!id || !Number.isFinite(ts) || ts <= 0) continue;
        out.push({
            id,
            payload: null,
            updatedAt: ts,
            deletedAt: ts,
        });
    }

    return out;
}
