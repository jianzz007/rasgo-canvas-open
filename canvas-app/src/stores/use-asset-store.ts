import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import { localForageStorage } from "@/lib/localforage-storage";
import { cleanupUnusedImages, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { cleanupUnusedMedia, resolveMediaUrl } from "@/services/file-storage";

export type AssetKind = "text" | "image" | "video";
export type TextAsset = AssetBase<"text"> & { data: { content: string } };
export type ImageAsset = AssetBase<"image"> & { data: { dataUrl: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type VideoAsset = AssetBase<"video"> & { data: { url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type Asset = TextAsset | ImageAsset | VideoAsset;

type AssetBase<T extends AssetKind> = {
    id: string;
    kind: T;
    title: string;
    coverUrl: string;
    tags: string[];
    /** 归属分组（文件夹式，一个资产只属一个）；缺省 = 未分组。旧数据没有此字段，零迁移。 */
    groupId?: string;
    source?: string;
    note?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
};

/**
 * 资产分组（扁平，不做层级）。与 tags 分工：分组答「放在哪」，tags 答「什么状态/主题」。
 *
 * `updatedAt` 是**毫秒时间戳**（资产本体的是 ISO 字符串）——它只服务于分组记录的合并比较
 * （见 `services/asset-group-merge.ts` 与 worker 的逐条通道），不参与资产逐条通道。
 */
export type AssetGroup = {
    id: string;
    name: string;
    createdAt: string;
    updatedAt: number;
};

type AssetStore = {
    hydrated: boolean;
    assets: Asset[];
    groups: AssetGroup[];
    /**
     * 已删除资产的墓碑：`资产 id → 删除时刻(ms)`。
     *
     * 为什么要有它：资产同步是「按 id 并集合并」，并集天生不会传播删除 ——
     * 在 A 机删掉的资产，会被 B 机上那份还没更新的旧副本复活。所以删除要留墓碑上传，
     * 合并时墓碑**无条件优先**（见 `services/asset-merge.ts`）。
     *
     * 只保留最近 DELETED_ID_LIMIT 条：墓碑只为「别让旧副本复活」，清理掉很久以前的墓碑，
     * 影响的也只是那些长期离线的设备，不值得为它无限增长。
     */
    deletedIds: Record<string, number>;
    /**
     * 已删除分组的墓碑：`分组 id → 删除时刻(ms)`。分组列表走**逐条记录 + 墓碑**通道
     * （`/api/user-asset-groups`，与资产库同机制），不留墓碑的话 A 机删掉的分组会被
     * B 机的旧记录复活（并集天生不传播删除）。
     *
     * ⚠️ 2026-10-27 前这里是「整份快照 + 自带墓碑」，那次实测证明了为什么不行：快照写入是
     * 无条件覆盖，任何一台本机分组为空的设备登录后回传一次就把别处的分组全抹了。
     */
    deletedGroupIds: Record<string, number>;
    addAsset: (asset: Omit<Asset, "id" | "createdAt" | "updatedAt">) => string;
    updateAsset: (id: string, patch: Partial<Omit<Asset, "id" | "createdAt">>) => void;
    removeAsset: (id: string) => void;
    /** 新建分组，返回 id。 */
    createGroup: (name: string) => string;
    renameGroup: (id: string, name: string) => void;
    /** 删除分组：成员回到未分组（groupId 清空、updatedAt 刷新），并落分组墓碑。 */
    deleteGroup: (id: string) => void;
    /** 批量移动资产到分组（groupId 为 null = 移出分组）。无变化的资产不动（避免空转上传）。 */
    moveAssetsToGroup: (ids: string[], groupId: string | null) => number;
    /** 合并用：把服务端来的资产与墓碑并进本地（不触发 cleanup，避免误删刚恢复的字节）。 */
    applyMerge: (assets: Asset[], tombstones: Record<string, number>) => void;
    /** 合并用：把逐条通道合并后的分组结果写入本地（见 `asset-group-merge.ts` 的 mergeGroupRecords）。 */
    applyGroupMerge: (groups: AssetGroup[], deletedGroupIds: Record<string, number>) => void;
    cleanupImages: (extra?: unknown) => void;
};

export const ASSET_STORE_KEY = "infinite-canvas:asset_store";
/** 墓碑保留条数上限（超出按删除时间淘汰最旧的）。 */
export const DELETED_ID_LIMIT = 500;

/**
 * 资产归属的分组键：有效分组返回其 id，无 groupId 或指向已删除分组（悬空引用，
 * 删除分组时成员已被清空，这里只是对旧数据/导入数据的防御）返回 "ungrouped"。
 */
export function assetGroupKey(asset: Pick<Asset, "groupId">, validGroupIds: Set<string>): string {
    return asset.groupId && validGroupIds.has(asset.groupId) ? asset.groupId : "ungrouped";
}

/** 记一条墓碑；超过上限时淘汰最旧的，避免无限增长。 */
function withTombstone(tombstones: Record<string, number>, id: string): Record<string, number> {
    const next = { ...tombstones, [id]: Date.now() };
    const ids = Object.keys(next);
    if (ids.length <= DELETED_ID_LIMIT) return next;
    return Object.fromEntries(
        ids
            .sort((a, b) => next[b] - next[a])
            .slice(0, DELETED_ID_LIMIT)
            .map((key) => [key, next[key]]),
    );
}

const assetStorage: PersistStorage<AssetStore> = {
    getItem: async (name) => {
        const value = await localForageStorage.getItem(name);
        if (!value) return null;
        const parsed = JSON.parse(value) as StorageValue<AssetStore>;
        // 老数据没有 deletedIds（墓碑是 2026-09-19 加的），补空对象，否则合并时会读到 undefined。
        if (!parsed.state.deletedIds || typeof parsed.state.deletedIds !== "object") parsed.state.deletedIds = {};
        if (!parsed.state.deletedGroupIds || typeof parsed.state.deletedGroupIds !== "object") parsed.state.deletedGroupIds = {};
        if (!Array.isArray(parsed.state.groups)) parsed.state.groups = [];
        parsed.state.assets = await Promise.all(
            (parsed.state.assets || []).map(async (asset) => {
                if (asset.kind === "video" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
                if (asset.kind !== "image") return asset;
                if (asset.data.storageKey)
                    return {
                        ...asset,
                        coverUrl: asset.coverUrl.startsWith("blob:") ? await resolveImageUrl(asset.data.storageKey, asset.coverUrl) : asset.coverUrl,
                        data: { ...asset.data, dataUrl: await resolveImageUrl(asset.data.storageKey, asset.data.dataUrl) },
                    };
                if (!asset.data.dataUrl.startsWith("data:image/")) return asset;
                // 存量资产迁移：这是在搬用户已有的字节，不能顺手重编码。
                const image = await uploadImage(asset.data.dataUrl, { compress: false });
                return { ...asset, coverUrl: asset.coverUrl.startsWith("data:image/") ? image.url : asset.coverUrl, data: { ...asset.data, dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes, mimeType: image.mimeType } };
            }),
        );
        return parsed;
    },
    setItem: (name, value) => localForageStorage.setItem(name, JSON.stringify(value)),
    removeItem: (name) => localForageStorage.removeItem(name),
};

export const useAssetStore = create<AssetStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            assets: [],
            groups: [],
            deletedIds: {},
            deletedGroupIds: {},
            addAsset: (asset) => {
                const now = new Date().toISOString();
                const id = nanoid();
                set((state) => ({ assets: [{ ...asset, id, createdAt: now, updatedAt: now } as Asset, ...state.assets] }));
                return id;
            },
            updateAsset: (id, patch) =>
                set((state) => ({
                    assets: state.assets.map((asset) => (asset.id === id ? ({ ...asset, ...patch, updatedAt: new Date().toISOString() } as Asset) : asset)),
                })),
            removeAsset: (id) =>
                set((state) => {
                    const assets = state.assets.filter((asset) => asset.id !== id);
                    get().cleanupImages({ assets });
                    return { assets, deletedIds: withTombstone(state.deletedIds, id) };
                }),
            createGroup: (name) => {
                const id = nanoid();
                const group: AssetGroup = { id, name: name.trim(), createdAt: new Date().toISOString(), updatedAt: Date.now() };
                set((state) => ({ groups: [...state.groups, group] }));
                return id;
            },
            renameGroup: (id, name) =>
                set((state) => ({
                    groups: state.groups.map((group) => (group.id === id ? { ...group, name: name.trim(), updatedAt: Date.now() } : group)),
                })),
            deleteGroup: (id) =>
                set((state) => ({
                    groups: state.groups.filter((group) => group.id !== id),
                    // 成员回到未分组：清 groupId 且刷新 updatedAt，让逐条资产通道把这次移动传播出去。
                    assets: state.assets.map((asset) => (asset.groupId === id ? { ...asset, groupId: undefined, updatedAt: new Date().toISOString() } as Asset : asset)),
                    deletedGroupIds: withTombstone(state.deletedGroupIds, id),
                })),
            moveAssetsToGroup: (ids, groupId) => {
                const idSet = new Set(ids);
                let moved = 0;
                set((state) => ({
                    assets: state.assets.map((asset) => {
                        if (!idSet.has(asset.id) || (asset.groupId || null) === groupId) return asset;
                        moved += 1;
                        return { ...asset, groupId: groupId ?? undefined, updatedAt: new Date().toISOString() } as Asset;
                    }),
                }));
                return moved;
            },
            applyMerge: (assets, tombstones) =>
                set((state) => {
                    // 合并进来的墓碑与本地墓碑取并集；本地已有同 id 资产则一并清掉（服务端已判死）。
                    const deletedIds = { ...state.deletedIds, ...tombstones };
                    return { assets: assets.filter((asset) => !deletedIds[asset.id]), deletedIds };
                }),
            applyGroupMerge: (groups, deletedGroupIds) =>
                set(() => ({ groups, deletedGroupIds })),
            cleanupImages: (extra) => {
                window.setTimeout(async () => {
                    const { useCanvasStore } = await import("@/stores/canvas/use-canvas-store");
                    await cleanupUnusedImages({ assets: get().assets, projects: useCanvasStore.getState().projects, extra });
                    await cleanupUnusedMedia({ assets: get().assets, projects: useCanvasStore.getState().projects, extra });
                }, 0);
            },
        }),
        {
            name: ASSET_STORE_KEY,
            storage: assetStorage,
            partialize: (state) => ({ assets: state.assets, deletedIds: state.deletedIds, groups: state.groups, deletedGroupIds: state.deletedGroupIds }) as StorageValue<AssetStore>["state"],
            onRehydrateStorage: () => () => {
                useAssetStore.setState({ hydrated: true });
            },
        },
    ),
);
