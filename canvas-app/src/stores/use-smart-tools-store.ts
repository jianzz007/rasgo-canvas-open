import localforage from "localforage";
import { nanoid } from "nanoid";
import { create } from "zustand";

import type { SmartToolId } from "@/lib/tools/smart-tools-registry";
import type { SmartToolFailedLayer, SmartToolImageRef, SmartToolOutputImage, SmartToolRunResult } from "@/lib/tools/smart-tools-runner";
import { scopedKey } from "@/lib/storage-scope";
import { resolveImageUrl } from "@/services/image-storage";
import { portableSmartToolImageUrl, restoreSmartToolHistoryRecord, sanitizeSmartToolHistoryRecord } from "@/services/smart-tools-history-merge";

export const SMART_TOOLS_HISTORY_STORE_NAME = "smart_tools_history";
const MAX_HISTORY_ITEMS = 60;

const historyDb = localforage.createInstance({
    name: "infinite-canvas",
    storeName: SMART_TOOLS_HISTORY_STORE_NAME,
});

/** 从智能分层输出的 label（形如 "L3 · 名称"）还原层号，供重试合并后排序。 */
function layerIndexOf(output: SmartToolOutputImage): number {
    const head = String(output.label || "").split(" ")[0];
    return Number(head.slice(1)) || 0;
}

export type SmartToolJob = {
    id: string;
    toolId: SmartToolId;
    startedAt: number;
    source: SmartToolImageRef;
    /** 仅智能分层：总层数与已完成层数 */
    totalLayers?: number;
    completedLayers?: number;
    partialOutputs?: SmartToolOutputImage[];
};

export type SmartToolHistoryRecord = {
    id: string;
    toolId: SmartToolId;
    createdAt: number;
    updatedAt?: number;
    source: SmartToolImageRef;
    outputs: SmartToolOutputImage[];
    model?: string;
    summary?: string;
    failedLayers?: SmartToolFailedLayer[];
    /** 智能分层：用户中途取消、已保留部分层时为 true（未出层见 failedLayers，可单独重试） */
    cancelled?: boolean;
};

type SmartToolsState = {
    hydratedScope: string | null;
    workingImage: SmartToolImageRef | null;
    runningJobs: SmartToolJob[];
    history: SmartToolHistoryRecord[];
    setWorkingImage: (image: SmartToolImageRef | null) => void;
    hydrateHistory: (scope?: string) => Promise<void>;
    applyCloudMerge: (
        records: SmartToolHistoryRecord[],
        tombstones: Record<string, number>,
        scope?: string,
    ) => Promise<void>;
    resetForLogout: () => void;
    startJob: (
        toolId: SmartToolId,
        source: SmartToolImageRef,
        executor: (ctx: {
            signal: AbortSignal;
            onLayerProgress: (completed: number, total: number, output?: SmartToolOutputImage) => void;
        }) => Promise<SmartToolRunResult>,
        options?: { totalLayers?: number; onSuccess?: (record: SmartToolHistoryRecord) => void; onError?: (error: Error) => void; onCancelled?: () => void },
    ) => string;
    cancelJob: (jobId: string) => void;
    removeHistoryItem: (id: string) => Promise<void>;
    clearHistory: () => Promise<void>;
    /** 失败层重试成功后：把新出的层合并进 outputs、重算 summary/updatedAt，并持久化 */
    updateRecordOutputs: (id: string, newOutputs: SmartToolOutputImage[], failedLayers: SmartToolFailedLayer[]) => Promise<void>;
};

const activeControllers = new Map<string, AbortController>();
let historyRevision = 0;

type HistoryChangeListener = () => void;
const historyChangeListeners = new Set<HistoryChangeListener>();

/** 订阅本机智能工具历史增删变化（供 user-data-sync 做防抖云端上传）。 */
export function subscribeSmartToolsHistoryChange(listener: HistoryChangeListener) {
    historyChangeListeners.add(listener);
    return () => {
        historyChangeListeners.delete(listener);
    };
}

export function notifySmartToolsHistoryChange() {
    historyChangeListeners.forEach((listener) => listener());
}

function storageKeyFor(scope?: string) {
    return scopedKey("records", scope);
}

function tombstonesKeyFor(scope?: string) {
    return scopedKey("deleted", scope);
}

function workingImageKeyFor(scope?: string) {
    return scopedKey("smart_tools_working_image", scope);
}

function saveWorkingImageSession(image: SmartToolImageRef | null, scope?: string) {
    if (typeof window === "undefined") return;
    try {
        const key = workingImageKeyFor(scope);
        if (!image || (!image.url && !image.storageKey)) {
            window.sessionStorage.removeItem(key);
            return;
        }
        const safeUrl = portableSmartToolImageUrl(image.url, image.storageKey);
        if (!safeUrl && !image.storageKey) {
            window.sessionStorage.removeItem(key);
            return;
        }
        window.sessionStorage.setItem(
            key,
            JSON.stringify({
                ...image,
                url: safeUrl,
            }),
        );
    } catch {
        /* 忽略隐私模式或配额受限 */
    }
}

async function loadWorkingImageSession(scope?: string): Promise<SmartToolImageRef | null> {
    if (typeof window === "undefined") return null;
    try {
        const raw = window.sessionStorage.getItem(workingImageKeyFor(scope));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as SmartToolImageRef;
        if (!parsed || (!parsed.url && !parsed.storageKey)) return null;
        const resolvedUrl = await resolveImageUrl(parsed.storageKey, parsed.url || "");
        if (!resolvedUrl) return null;
        return { ...parsed, url: resolvedUrl };
    } catch {
        return null;
    }
}

async function normalizeRecord(record: SmartToolHistoryRecord): Promise<SmartToolHistoryRecord> {
    const restored = restoreSmartToolHistoryRecord(record);
    const sourceUrl = await resolveImageUrl(restored.source?.storageKey, restored.source?.url || "");
    const outputs = await Promise.all(
        (restored.outputs || []).map(async (item) => ({
            ...item,
            url: await resolveImageUrl(item.storageKey, item.url || ""),
        })),
    );
    return {
        ...restored,
        source: { ...restored.source, url: sourceUrl || restored.source?.url || "" },
        outputs: outputs.filter((o) => Boolean(o.url)),
    };
}

async function readTombstones(scope?: string): Promise<Record<string, number>> {
    if (typeof window === "undefined") return {};
    try {
        const raw = await historyDb.getItem<Record<string, number>>(tombstonesKeyFor(scope));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
        return raw;
    } catch {
        return {};
    }
}

async function persistHistorySnapshot(
    records: SmartToolHistoryRecord[],
    tombstones?: Record<string, number>,
    scope?: string,
) {
    try {
        const clean = records
            .slice(0, MAX_HISTORY_ITEMS)
            .map((rec) => sanitizeSmartToolHistoryRecord(rec))
            .filter((rec) => rec.outputs.length > 0);
        await historyDb.setItem(storageKeyFor(scope), clean);
        if (tombstones !== undefined) {
            await historyDb.setItem(tombstonesKeyFor(scope), tombstones);
        }
    } catch {
        /* 忽略存储受限 */
    }
}

/** 读取本机原始快照（记录 + 删除墓碑），供云端并集合并与上传使用。 */
export async function readSmartToolsHistorySnapshot(scope?: string): Promise<{
    records: SmartToolHistoryRecord[];
    tombstones: Record<string, number>;
}> {
    if (typeof window === "undefined") return { records: [], tombstones: {} };
    try {
        const [rawRecords, tombstones] = await Promise.all([
            historyDb.getItem<SmartToolHistoryRecord[]>(storageKeyFor(scope)),
            readTombstones(scope),
        ]);
        const list = Array.isArray(rawRecords)
            ? rawRecords
                  .map((rec) => sanitizeSmartToolHistoryRecord(rec))
                  .filter((rec) => rec.id && !tombstones[rec.id] && rec.outputs.length > 0)
            : [];
        return { records: list, tombstones };
    } catch {
        return { records: [], tombstones: {} };
    }
}

/** 供「我的资产 → 生成历史」跨工作台聚合读取（不触发全局 store 副作用）。 */
export async function readSmartToolsHistory(scope?: string): Promise<SmartToolHistoryRecord[]> {
    if (typeof window === "undefined") return [];
    try {
        const { records } = await readSmartToolsHistorySnapshot(scope);
        const normalized = await Promise.all(records.map(normalizeRecord));
        return normalized.filter((item) => item.outputs.length > 0).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } catch {
        return [];
    }
}

export const useSmartToolsStore = create<SmartToolsState>((set, get) => ({
    hydratedScope: null,
    workingImage: null,
    runningJobs: [],
    history: [],

    setWorkingImage: (image) => {
        saveWorkingImageSession(image);
        set({ workingImage: image });
    },

    hydrateHistory: async (scope) => {
        const startRev = historyRevision;
        const targetScope = storageKeyFor(scope);
        const [list, savedWorking] = await Promise.all([
            readSmartToolsHistory(scope),
            get().workingImage ? Promise.resolve(null) : loadWorkingImageSession(scope),
        ]);
        if (savedWorking && !get().workingImage) {
            set({ workingImage: savedWorking });
        }
        if (historyRevision !== startRev) return;
        set({ hydratedScope: targetScope, history: list });
    },

    applyCloudMerge: async (records, tombstones, scope) => {
        const targetScope = storageKeyFor(scope);
        const myRev = ++historyRevision;
        await persistHistorySnapshot(records, tombstones, scope);
        const normalized = await Promise.all(records.map(normalizeRecord));
        const sorted = normalized
            .filter((item) => item.outputs.length > 0)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        if (historyRevision !== myRev) return;
        set({ hydratedScope: targetScope, history: sorted });
    },

    resetForLogout: () => {
        historyRevision += 1;
        for (const controller of activeControllers.values()) {
            controller.abort();
        }
        activeControllers.clear();
        set({
            hydratedScope: null,
            workingImage: null,
            runningJobs: [],
            history: [],
        });
    },

    startJob: (toolId, source, executor, options) => {
        const jobId = nanoid();
        const controller = new AbortController();
        activeControllers.set(jobId, controller);

        const job: SmartToolJob = {
            id: jobId,
            toolId,
            startedAt: Date.now(),
            source,
            ...(options?.totalLayers ? { totalLayers: options.totalLayers, completedLayers: 0, partialOutputs: [] } : {}),
        };
        set((state) => ({ runningJobs: [job, ...state.runningJobs] }));

        void (async () => {
            try {
                const res = await executor({
                    signal: controller.signal,
                    onLayerProgress: (completed, total, output) => {
                        set((state) => ({
                            runningJobs: state.runningJobs.map((item) =>
                                item.id === jobId
                                    ? {
                                          ...item,
                                          totalLayers: total,
                                          completedLayers: completed,
                                          partialOutputs: output ? [...(item.partialOutputs || []), output] : item.partialOutputs,
                                      }
                                    : item,
                            ),
                        }));
                    },
                });
                const cancelled = controller.signal.aborted || res.cancelled === true;
                // 取消时如果没有已出的层，不写历史（保持原行为），但仍回调 onCancelled 让页面提示「未出层积分已退回」。
                if (cancelled && !res.outputs.length) {
                    options?.onCancelled?.();
                    return;
                }
                const now = Date.now();
                const record: SmartToolHistoryRecord = {
                    id: nanoid(),
                    toolId,
                    createdAt: now,
                    updatedAt: now,
                    source: res.source || source,
                    outputs: res.outputs,
                    model: res.model,
                    summary: res.summary,
                    ...(res.failedLayers?.length ? { failedLayers: res.failedLayers } : {}),
                    ...(cancelled ? { cancelled: true } : {}),
                };
                historyRevision += 1;
                const nextHistory = [record, ...get().history].slice(0, MAX_HISTORY_ITEMS);
                set((state) => ({
                    runningJobs: state.runningJobs.filter((item) => item.id !== jobId),
                    history: nextHistory,
                }));
                await persistHistorySnapshot(nextHistory);
                notifySmartToolsHistoryChange();
                options?.onSuccess?.(record);
            } catch (err) {
                set((state) => ({
                    runningJobs: state.runningJobs.filter((item) => item.id !== jobId),
                }));
                if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
                    options?.onCancelled?.();
                    return;
                }
                const error = err instanceof Error ? err : new Error(String(err || "处理失败"));
                options?.onError?.(error);
            } finally {
                activeControllers.delete(jobId);
            }
        })();

        return jobId;
    },

    cancelJob: (jobId) => {
        const controller = activeControllers.get(jobId);
        if (controller) {
            controller.abort();
            activeControllers.delete(jobId);
        }
        set((state) => ({
            runningJobs: state.runningJobs.filter((item) => item.id !== jobId),
        }));
    },

    removeHistoryItem: async (id) => {
        historyRevision += 1;
        const nextHistory = get().history.filter((item) => item.id !== id);
        set({ history: nextHistory });
        const tombstones = await readTombstones();
        tombstones[id] = Date.now();
        await persistHistorySnapshot(nextHistory, tombstones);
        notifySmartToolsHistoryChange();
    },

    clearHistory: async () => {
        historyRevision += 1;
        const now = Date.now();
        const prev = get().history;
        const snap = await readSmartToolsHistorySnapshot();
        const tombstones = { ...snap.tombstones };
        for (const item of prev) {
            if (item?.id) tombstones[item.id] = now;
        }
        for (const item of snap.records) {
            if (item?.id) tombstones[item.id] = now;
        }
        set({ history: [] });
        await persistHistorySnapshot([], tombstones);
        notifySmartToolsHistoryChange();
    },

    updateRecordOutputs: async (id, newOutputs, failedLayers) => {
        historyRevision += 1;
        const now = Date.now();
        let touched = false;
        const nextHistory = get().history.map((item) => {
            if (item.id !== id) return item;
            touched = true;
            const mergedOutputs = newOutputs.length
                ? [...item.outputs, ...newOutputs].sort((a, b) => layerIndexOf(a) - layerIndexOf(b))
                : item.outputs;
            const planned = mergedOutputs.length + failedLayers.length;
            const summary =
                failedLayers.length > 0
                    ? "计划 " + planned + " 层，成功 " + mergedOutputs.length + " 层，失败 " + failedLayers.length + " 层"
                    : mergedOutputs.length + " 层";
            const { failedLayers: _oldFailedLayers, cancelled: _oldCancelled, ...rest } = item;
            return {
                ...rest,
                outputs: mergedOutputs,
                updatedAt: now,
                summary,
                ...(failedLayers.length > 0 ? { failedLayers } : {}),
                // 重试把未出层补齐后清掉 cancelled；还有失败层则保留该标记。
                ...(item.cancelled && failedLayers.length > 0 ? { cancelled: true } : {}),
            };
        });
        if (!touched) return;
        set({ history: nextHistory });
        await persistHistorySnapshot(nextHistory);
        notifySmartToolsHistoryChange();
    },
}));
