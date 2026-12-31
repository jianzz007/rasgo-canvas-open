export type IndexedDbStoreUsage = { name: string; records: number; bytes: number };
export type IndexedDbDatabaseUsage = { name: string; version: number; bytes: number; stores: IndexedDbStoreUsage[] };
export type WebStorageSummary = { keys: number; bytes: number };
export type CacheStorageSummary = { caches: number; entries: number; bytes: number };
export type LocalStorageUsage = {
    usage: number;
    quota: number;
    contentBytes: number;
    databases: IndexedDbDatabaseUsage[];
    localStorage: WebStorageSummary;
    cacheStorage: CacheStorageSummary;
};

/** 仅允许界面清理的纯缓存仓库白名单（严禁误删 app_state 与 media_files）。 */
export const CLEARABLE_IDB_STORES: ReadonlySet<string> = new Set([
    "prompt_cache",
    "image_files",
    "image_generation_logs",
    "video_generation_logs",
]);

/**
 * 工作台日志按用户作用域分库后 storeName 形如 `image_generation_logs::<userId>`（见 workbench-log-store.ts），
 * 清理白名单要按 base 名认，否则新分库在「本地存储用量」里会被判成不可清理。
 */
export function isClearableIdbStore(storeName: string): boolean {
    if (CLEARABLE_IDB_STORES.has(storeName)) return true;
    const base = String(storeName || "").split("::")[0];
    return CLEARABLE_IDB_STORES.has(base);
}

export async function readLocalStorageUsage(): Promise<LocalStorageUsage> {
    const [estimate, database, cacheStorage] = await Promise.all([
        typeof navigator !== "undefined" && navigator.storage?.estimate
            ? navigator.storage.estimate().catch(() => ({ usage: 0, quota: 0 }))
            : Promise.resolve({ usage: 0, quota: 0 }),
        readDatabaseUsage("infinite-canvas"),
        readCacheStorageUsage(),
    ]);
    const local = readWebStorageUsage();
    return {
        usage: Number(estimate?.usage) || 0,
        quota: Number(estimate?.quota) || 0,
        contentBytes: database.bytes,
        databases: [database],
        localStorage: local,
        cacheStorage,
    };
}

export async function clearIndexedDbStore(dbName: string, storeName: string): Promise<void> {
    if (!isClearableIdbStore(storeName)) {
        throw new Error(`不允许清理受保护的数据仓库：${storeName}`);
    }
    await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const database = request.result;
            if (!database.objectStoreNames.contains(storeName)) {
                database.close();
                resolve();
                return;
            }
            const tx = database.transaction(storeName, "readwrite");
            const req = tx.objectStore(storeName).clear();
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => {
                database.close();
                resolve();
            };
            tx.onerror = () => {
                database.close();
                reject(tx.error);
            };
        };
    });
}

export async function clearAllCacheStorage(): Promise<number> {
    if (typeof window === "undefined" || !("caches" in window)) return 0;
    const names = await window.caches.keys();
    await Promise.all(names.map((name) => window.caches.delete(name)));
    return names.length;
}

function readWebStorageUsage(): WebStorageSummary {
    if (typeof window === "undefined") return { keys: 0, bytes: 0 };
    try {
        const encoder = new TextEncoder();
        let bytes = 0;
        for (let i = 0; i < window.localStorage.length; i += 1) {
            const key = window.localStorage.key(i) || "";
            const val = window.localStorage.getItem(key) || "";
            bytes += encoder.encode(key).byteLength + encoder.encode(val).byteLength;
        }
        return { keys: window.localStorage.length, bytes };
    } catch {
        return { keys: 0, bytes: 0 };
    }
}

async function readCacheStorageUsage(): Promise<CacheStorageSummary> {
    if (typeof window === "undefined" || !("caches" in window)) {
        return { caches: 0, entries: 0, bytes: 0 };
    }
    try {
        const names = await window.caches.keys();
        let entries = 0;
        let bytes = 0;
        for (const name of names) {
            const cache = await window.caches.open(name);
            const keys = await cache.keys();
            entries += keys.length;
            // 分批读取响应体积，避免超大缓存一次性阻塞
            const sample = keys.slice(0, 300);
            const sizes = await Promise.all(
                sample.map(async (req) => {
                    const res = await cache.match(req);
                    if (!res) return 0;
                    const len = Number(res.headers.get("content-length") || 0);
                    if (len > 0) return len;
                    try {
                        return (await res.clone().blob()).size;
                    } catch {
                        return 0;
                    }
                }),
            );
            const measured = sizes.reduce((sum, n) => sum + n, 0);
            bytes += keys.length > sample.length && sample.length > 0 ? Math.round((measured / sample.length) * keys.length) : measured;
        }
        return { caches: names.length, entries, bytes };
    } catch {
        return { caches: 0, entries: 0, bytes: 0 };
    }
}

function readDatabaseUsage(name: string) {
    return new Promise<IndexedDbDatabaseUsage>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const database = request.result;
            const names = Array.from(database.objectStoreNames);
            if (!names.length) {
                database.close();
                resolve({ name, version: database.version, bytes: 0, stores: [] });
                return;
            }
            const transaction = database.transaction(names, "readonly");
            Promise.all(names.map((storeName) => readStoreUsage(transaction.objectStore(storeName))))
                .then((stores) =>
                    resolve({
                        name,
                        version: database.version,
                        bytes: stores.reduce((total, store) => total + store.bytes, 0),
                        stores: stores.sort((a, b) => b.bytes - a.bytes),
                    }),
                )
                .catch(reject)
                .finally(() => database.close());
        };
    });
}

function readStoreUsage(store: IDBObjectStore) {
    return new Promise<IndexedDbStoreUsage>((resolve, reject) => {
        let records = 0;
        let bytes = 0;
        const request = store.openCursor();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                resolve({ name: store.name, records, bytes });
                return;
            }
            records += 1;
            bytes += valueBytes(cursor.value);
            cursor.continue();
        };
    });
}

function valueBytes(value: unknown) {
    if (value instanceof Blob) return value.size;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    return new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength;
}
