/**
 * 资产分组「按 id 合并」的纯函数。
 *
 * 分组列表的同步机制与**资产库 / 工作流模板同构**：逐条记录 + 墓碑
 * （`/api/user-asset-groups`，表 `user_asset_groups`）。
 *
 * ⚠️ 历史（2026-10-27 定案，别再走回去）：初版把分组列表塞进整份快照域
 * `/api/user-data/asset-groups`，并在 payload 里自带墓碑。看起来「有墓碑就能传播删除」，
 * 但快照的写入是**无条件整份覆盖** —— 任何一台本机分组为空的设备登录后回传一次，就把
 * 服务端别处的分组全抹掉了。实测事故：admin 昨天建的分组在换电脑登录后消失，库里只剩
 * `{"groups":[],"deleted":{}}`，而资产上的 `groupId` 还在（资产走逐条通道没受影响）。
 * 所以改成逐条 upsert（服务端只在时间戳更新时覆盖）+ 墓碑，删除与覆盖都按记录粒度传播。
 *
 * 为什么抽成独立文件：合并规则是唯一有判断逻辑的地方，要能脱离浏览器直接跑测试
 * （user-data-sync.ts 的模块图摸 window / zustand / localforage，node 跑不动）。
 */

/** 分组的业务字段（`updatedAt` 是**毫秒**，资产本体的是 ISO 字符串，别混用）。 */
export type GroupPayload = {
    name: string;
    /** ISO 字符串。 */
    createdAt: string;
    updatedAt: number;
};

/** 一条分组记录：id + 业务字段 + 墓碑。与 `AssetRecord` 同构。 */
export type GroupRecord = {
    id: string;
    payload: GroupPayload | null;
    /** 毫秒。 */
    updatedAt: number;
    /** 非空表示已删除（墓碑），合并后不得出现在结果里。 */
    deletedAt?: number | null;
};

export type LocalGroup = GroupPayload & { id: string };

function toMs(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
}

/**
 * 合并服务端分组记录与本地分组。
 *
 * 规则与 `asset-merge.ts` 逐条对齐（同样的缺陷用同样的规矩修，别再各写一套）：
 *   - 服务端墓碑 **无条件优先**：删掉就是删掉，本机残留的旧分组（哪怕时间戳更新）一并消失；
 *   - 两边都有：取 `updatedAt` 更新的一条（本地时间戳缺失视为 0，让服务端赢）；
 *   - 只有服务端有且非墓碑：补进结果（另一台机器建的）；
 *   - 只有本地有：保留（还没上传，或服务端记录被清理过）。
 *
 * `deletedGroupIds` 是**合并后的本地墓碑表**（服务端墓碑 ∪ 本地墓碑），要回写进 store，
 * 否则下次上传会漏掉这些墓碑而让服务端旧记录把分组捞回来。
 */
export function mergeGroupRecords(
    localGroups: LocalGroup[],
    localTombstones: Record<string, number>,
    records: GroupRecord[],
): { groups: LocalGroup[]; deletedGroupIds: Record<string, number> } {
    const byId = new Map<string, { item: LocalGroup; at: number }>();
    for (const group of localGroups || []) {
        if (!group?.id) continue;
        byId.set(group.id, { item: group, at: toMs(group.updatedAt) || toMs(group.createdAt) });
    }

    const deletedGroupIds: Record<string, number> = { ...(localTombstones || {}) };

    for (const record of records || []) {
        if (!record?.id) continue;
        if (record.deletedAt) {
            // 墓碑：无条件移除。故意不看时间戳 —— 「删除」必须是终态，否则多设备下会来回复活。
            byId.delete(record.id);
            const at = toMs(record.deletedAt);
            if (!deletedGroupIds[record.id] || at > deletedGroupIds[record.id]) deletedGroupIds[record.id] = at;
            continue;
        }
        if (deletedGroupIds[record.id]) continue; // 本机已删 → 不复活
        const payload = record.payload;
        if (!payload) continue;
        const at = toMs(record.updatedAt) || toMs(payload.updatedAt) || 0;
        const existing = byId.get(record.id);
        if (!existing || at > existing.at) {
            byId.set(record.id, {
                item: { id: record.id, name: String(payload.name || ""), createdAt: String(payload.createdAt || ""), updatedAt: at },
                at,
            });
        }
    }

    // 本地已落墓碑的（悬空残留）也不能出现在结果里。
    for (const id of Object.keys(deletedGroupIds)) byId.delete(id);

    return { groups: [...byId.values()].map((entry) => entry.item), deletedGroupIds };
}

/** 本地分组 → 待上传记录。 */
export function groupToRecord(group: LocalGroup): GroupRecord {
    const at = toMs(group.updatedAt) || toMs(group.createdAt) || Date.now();
    return { id: group.id, payload: { name: group.name, createdAt: group.createdAt, updatedAt: at }, updatedAt: at };
}

/** 本地分组 + 墓碑 → 待上传记录（墓碑带 deletedAt，其余带 payload）。 */
export function localGroupRecords(groups: LocalGroup[], tombstones: Record<string, number>): GroupRecord[] {
    const records = (groups || []).filter((group) => group?.id).map(groupToRecord);
    for (const [id, at] of Object.entries(tombstones || {})) {
        const ms = toMs(at);
        records.push({ id, payload: null, updatedAt: ms, deletedAt: ms });
    }
    return records;
}
