/**
 * 资产「按 id 合并」的纯函数。
 *
 * 背景：资产库原本整份 JSON 快照同步（服务端存一条数组，登录时以服务端为准覆盖本地）。
 * 那个做法有两处硬伤，2026-09-19 定案改成逐条记录：
 *   1. 空数组在 JS 里是真值，`if (snapshot.data)` 会把「服务端存着 []」误判成「服务端有数据」，
 *      于是每次登录都用空数组覆盖本机资产库，再回写服务端 —— 自锁，五个账号全中招。
 *   2. 整份替换没有合并语义：A 机加、B 机加，后登录的那个把先登录的整份盖掉。
 *
 * 现在服务端按 (user_id, asset_id) 存每条记录 + 墓碑（deleted_at），
 * 客户端启动时拉增量，这里负责把「服务端记录」与「本地资产」合并成最终列表。
 *
 * 为什么抽成独立文件：合并规则是这个机制里唯一有判断逻辑的地方，要能脱离浏览器直接跑测试。
 */

/** 一份资产记录的可同步部分：id + 数据 + 更新时间 + 墓碑。 */
export type AssetRecord = {
    id: string;
    /** 业务数据（Asset 去掉 id/createdAt/updatedAt）。 */
    payload: unknown;
    updatedAt: number;
    /** 非空表示已删除（墓碑），合并后不得出现在结果里。 */
    deletedAt?: number;
};

export type LocalAsset = { id: string; createdAt?: string; updatedAt?: string };

function toMs(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
}

/**
 * 合并服务端记录与本地资产。
 *
 * 规则（每一条都是为了让「增 / 删 / 改」在设备之间语义一致）：
 *   - 服务端墓碑 **优先于一切**：删掉就是删掉，本机残留的旧副本（哪怕时间戳更新）一并消失。
 *     这是「删除也会传播」的实现方式 —— 没有它，并集会让 A 机删掉的资产被 B 机的旧副本复活。
 *   - 两边都有：取 `updatedAt` 更新的一条（本地时间戳缺失时视为 0，让服务端赢）。
 *   - 只有服务端有且非墓碑：补进结果（另一台机器新加的）。
 *   - 只有本地有：保留（还没上传，或服务端记录被清理过）。
 */
export function mergeAssets<T extends LocalAsset>(local: T[], records: AssetRecord[]): T[] {
    const byId = new Map<string, { item: T; at: number }>();
    for (const asset of local) {
        if (!asset?.id) continue;
        byId.set(asset.id, { item: asset, at: toMs(asset.updatedAt) || toMs(asset.createdAt) });
    }

    for (const record of records) {
        if (!record?.id) continue;
        const at = toMs(record.updatedAt);
        if (record.deletedAt) {
            // 墓碑：无条件移除。故意不看时间戳 —— 「删除」必须是终态，否则多设备下会来回复活。
            byId.delete(record.id);
            continue;
        }
        const existing = byId.get(record.id);
        if (!existing || at > existing.at) {
            // 服务端更新（或本机没有）→ 用服务端的 payload 重建，保留本地已有的 createdAt/updatedAt 字段。
            const payload = (record.payload || {}) as Record<string, unknown>;
            byId.set(record.id, { item: { ...(existing?.item || {}), ...payload, id: record.id } as unknown as T, at });
        }
    }

    return [...byId.values()].map((entry) => entry.item);
}

/** 本地资产 → 上传用的记录（本地时间戳转毫秒）。 */
export function toRecord(asset: LocalAsset, payload: unknown): AssetRecord {
    return { id: asset.id, payload, updatedAt: toMs(asset.updatedAt) || toMs(asset.createdAt) || Date.now() };
}
