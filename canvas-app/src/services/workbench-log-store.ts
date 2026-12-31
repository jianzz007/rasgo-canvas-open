import localforage from "localforage";

import { ANONYMOUS_SCOPE, currentStorageScope } from "@/lib/storage-scope";

/**
 * 生图 / 视频工作台的历史记录存储（IndexedDB）。
 *
 * 抽出来单独一个模块的**唯一原因**是要给「跟账号走」的用户数据同步用：
 * 记录散在 localforage 里逐条存（`setItem(id, log)`），没有变更事件，
 * 同步模块无从得知「什么时候该上传」。这里统一暴露实例 + 一个变更通知。
 *
 * 页面仍按原方式读写，只是写入后多调一次 `notifyWorkbenchLogChange()`。
 *
 * ⚠️ **按用户作用域分库存**（2026-12-16）：localforage 的 storeName 是按 origin 共享的，
 * 不分账号时换号登录会读到上一个账号的历史 —— 历史里的图片是别人的 fs 节点，缩略图必 403；
 * 更糟的是 syncWorkbenchDomain 在「服务端空快照」分支会把本机残留整份上传给新账号。
 * 按 `currentStorageScope()` 分 `storeName = base::scope`，登录/登出（setStorageScope）后
 * 下一次取就是新作用域的库。匿名态沿用原名（登录页读不到用户数据）。
 */

export const IMAGE_LOG_STORE = "image_generation_logs";
export const VIDEO_LOG_STORE = "video_generation_logs";

const storeInstances = new Map<string, ReturnType<typeof localforage.createInstance>>();

export type WorkbenchKind = "image" | "video";

/** 取某类工作台的历史存储实例（按当前用户作用域）。 */
export function workbenchLogStore(kind: WorkbenchKind) {
    const base = kind === "video" ? VIDEO_LOG_STORE : IMAGE_LOG_STORE;
    const scope = currentStorageScope();
    const storeName = scope === ANONYMOUS_SCOPE ? base : `${base}::${scope}`;
    let store = storeInstances.get(storeName);
    if (!store) {
        store = localforage.createInstance({ name: "infinite-canvas", storeName });
        storeInstances.set(storeName, store);
    }
    return store;
}

type Listener = (kind: WorkbenchKind) => void;
const listeners = new Set<Listener>();

export function subscribeWorkbenchLogChange(listener: Listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** 页面在写入/删除历史后调用，触发「按账号同步」的防抖上传。 */
export function notifyWorkbenchLogChange(kind: WorkbenchKind) {
    listeners.forEach((listener) => listener(kind));
}

/** 导出某类工作台的全部历史为数组（供上传快照用）。 */
export async function exportWorkbenchLogs<T = unknown>(kind: WorkbenchKind): Promise<T[]> {
    const values: T[] = [];
    await workbenchLogStore(kind).iterate<T, void>((value) => {
        values.push(value);
    });
    return values;
}

/** 用快照整体替换某类工作台的历史（供从服务端恢复用）。 */
export async function replaceWorkbenchLogs<T extends { id?: string }>(kind: WorkbenchKind, logs: T[]): Promise<void> {
    const store = workbenchLogStore(kind);
    await store.clear();
    for (const log of logs) {
        const id = log?.id;
        if (typeof id === "string" && id) await store.setItem(id, log);
    }
}
