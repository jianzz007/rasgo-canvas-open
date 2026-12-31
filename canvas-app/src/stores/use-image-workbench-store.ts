import { nanoid } from "nanoid";
import { create } from "zustand";

import i18n from "@/i18n";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { withImageReferenceLabels } from "@/lib/image-reference-prompt";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { requestEdit, requestGeneration, type ServerPersistedImage } from "@/services/api/image";
import { canSendServerImageRef } from "@/services/api/image-routing";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { CanvasLayerSplitParams } from "@/components/canvas/canvas-node-layer-split-dialog";
import type { CanvasImageLightingParams } from "@/components/canvas/canvas-node-lighting-dialog";
import type { CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import type { CanvasImageMaterialParams } from "@/components/canvas/canvas-node-material-dialog";
import {
    runAngleTool,
    runLayerSplitTool,
    runLightingTool,
    runMaskEditTool,
    runMaterialTool,
    type SmartToolImageRef,
    type SmartToolOutputImage,
    type SmartToolRunResult,
} from "@/lib/tools/smart-tools-runner";
import { requestMatting, type MattingParams } from "@/services/api/matting";
import { requestUpscale, type UpscaleParams } from "@/services/api/upscale";
import { deleteStoredImages, resolveImageUrl, storeServerImage, uploadImage } from "@/services/image-storage";
import { notifyWorkbenchLogChange, workbenchLogStore } from "@/services/workbench-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { modelOptionLabel, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useUserStore } from "@/stores/use-user-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import type { ReferenceImage } from "@/types/image";

/** 结果卡的来源与出图参数快照：参数在**生成那一刻**记下，之后改设置不影响已出的图。 */
export type ResultMeta = { model: string; size: string; resolution: string; origin?: string };

export type GeneratedImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    /** 已落到服务器的地址（`/api/fs/raw/<id>`）：有它时抠图等工具只发地址、服务端读盘，不再经隧道传整图。 */
    serverUrl?: string;
    /** 服务器写入失败、只存在本机缓存里（uploadImage 的 localOnly）：此时不能按 storageKey 推服务器地址。 */
    localOnly?: boolean;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType?: string;
    /** 出图时的参数快照；超分/抠图/扩图产物还带 origin 说明来源。 */
    meta?: ResultMeta;
};

export type GenerationResult = {
    id: string;
    status: "pending" | "success" | "failed";
    image?: GeneratedImage;
    error?: string;
    /** 这张卡自己的起算时间（Date.now 口径，与 CanvasNodeLoadingBackdrop 一致）；重试会重置它。 */
    startedAt?: number;
};

/** 记录里保存的参数：「使用这张」要能完整复现，所以分辨率与透明背景也要记。 */
export type GenerationLogConfig = Pick<AiConfig, "model" | "imageModel" | "quality" | "size" | "count"> & Partial<Pick<AiConfig, "resolution" | "background">>;

export type GenerationLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    status: "success" | "failed";
    images: GeneratedImage[];
    thumbnails: string[];
};

export type ToolKind = "upscale" | "outpaint" | "matting" | "maskEdit" | "layerSplit" | "angle" | "lighting" | "material";
export type ToolJob = { id: string; kind: ToolKind; startedAt: number; /** 智能分层：总层数/已完成层数（进度显示） */ totalLayers?: number; completedLayers?: number };

export type OutpaintJobParams = {
    prompt: string;
    outputWidth: number;
    outputHeight: number;
    referenceDataUrl: string;
};

export type ToastLevel = "success" | "error" | "warning" | "info";
export type UiNotifier = (level: ToastLevel, text: string) => void;

export const MAX_REFERENCES = 8;

const PRICE_RULES_TTL = 60_000;
let priceRulesCache: PriceRule[] | null = null;
let priceRulesCacheAt = 0;
let priceRulesPromise: Promise<PriceRule[]> | null = null;

function loadPriceRules(): Promise<PriceRule[]> {
    if (priceRulesCache && Date.now() - priceRulesCacheAt < PRICE_RULES_TTL) return Promise.resolve(priceRulesCache);
    if (!priceRulesPromise) {
        priceRulesPromise = fetchPriceRules()
            .then((rules) => {
                priceRulesCache = rules;
                priceRulesCacheAt = Date.now();
                return rules;
            })
            .catch(() => [])
            .finally(() => {
                priceRulesPromise = null;
            });
    }
    return priceRulesPromise;
}

let uiNotifier: UiNotifier | null = null;
const persistTasks = new Map<string, Promise<GeneratedImage>>();
type GenerationRequestSnapshot = { text: string; model: string; config: AiConfig; references: ReferenceImage[] };
const slotControllers = new Map<string, AbortController>();
const slotSnapshots = new Map<string, GenerationRequestSnapshot>();
const toolJobControllers = new Map<string, AbortController>();

function isAbortError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const name = (error as { name?: string }).name;
    const code = (error as { code?: string }).code;
    return name === "AbortError" || name === "CanceledError" || code === "ERR_CANCELED";
}

export function registerImageWorkbenchNotifier(notifier: UiNotifier | null) {
    uiNotifier = notifier;
}

function notify(level: ToastLevel, text: string) {
    uiNotifier?.(level, text);
}

function effectiveConfigOf(): AiConfig {
    return { ...useConfigStore.getState().config, channelMode: "local" as const };
}

function currentPricing(config: AiConfig) {
    const model = config.imageModel || config.model;
    const count = Math.max(1, Math.min(4, Math.floor(Number(config.count)) || 1));
    const creditsEnabled = useSettingsStore.getState().settings?.creditsEnabled === true;
    const creditsBalance = useUserStore.getState().user?.credits ?? 0;
    const rules = useImageWorkbenchStore.getState().priceRules;
    const unitPoints = creditsEnabled && rules.length ? estimatePoints(rules, model, config.resolution || config.size) : 0;
    const totalPoints = unitPoints * count;
    return { model, count, creditsEnabled, creditsBalance, unitPoints, totalPoints };
}

export function serverUrlOf(image: GeneratedImage): string | undefined {
    if (image.serverUrl) return image.serverUrl;
    if (canSendServerImageRef(image.dataUrl)) return image.dataUrl;
    if (!image.localOnly && image.storageKey?.startsWith("image:")) return `/api/fs/raw/${image.storageKey.slice("image:".length)}`;
    return undefined;
}

function updateResultById(results: GenerationResult[], id: string, next: Partial<GenerationResult>) {
    return results.map((item) => (item.id === id ? { ...item, ...next } : item));
}

type ImageWorkbenchStore = {
    ownerUserId?: string;
    prompt: string;
    references: ReferenceImage[];
    results: GenerationResult[];
    logs: GenerationLog[];
    running: boolean;
    startedAt: number;
    previewLog: GenerationLog | null;
    toolJobs: ToolJob[];
    uploadingReferences: number;
    priceRules: PriceRule[];

    syncUserScope: (userId?: string) => void;
    loadInitial: () => Promise<void>;
    refreshLogs: () => Promise<void>;
    setPrompt: (prompt: string) => void;
    setReferences: (next: ReferenceImage[] | ((prev: ReferenceImage[]) => ReferenceImage[])) => void;
    reorderReferences: (fromIndex: number, toIndex: number) => void;
    pushReferences: (added: ReferenceImage[]) => void;
    addReferenceBlobs: (blobs: Array<{ blob: Blob; name: string }>) => Promise<number>;
    addReferenceFromAsset: (payload: { title: string; dataUrl: string }) => Promise<void>;
    clearResults: () => void;
    dismissResult: (slotId: string) => void;
    deleteLog: (log: GenerationLog, imageId?: string) => void;
    applyLogInputs: (log: GenerationLog) => void;
    previewGenerationLog: (log: GenerationLog) => void;
    reuseLogInputs: (log: GenerationLog) => void;
    ensureStored: (image: GeneratedImage) => Promise<GeneratedImage>;
    addResultToReferences: (image: GeneratedImage, index: number) => Promise<void>;
    saveResultToAssets: (image: GeneratedImage, index: number) => Promise<void>;
    generate: (agentTaskId?: string) => Promise<void>;
    cancelSlot: (slotId: string) => void;
    cancelToolJob: (jobId: string) => void;
    cancelGeneration: () => void;
    retryResult: (slotId: string) => Promise<void>;
    runUpscale: (image: GeneratedImage, params: UpscaleParams) => Promise<void>;
    runMatting: (image: GeneratedImage, params: MattingParams) => Promise<void>;
    runOutpaint: (params: OutpaintJobParams) => Promise<void>;
    runMaskEdit: (image: GeneratedImage, payload: CanvasImageMaskEditPayload) => Promise<void>;
    runLayerSplit: (image: GeneratedImage, params: CanvasLayerSplitParams) => Promise<void>;
    runAngle: (image: GeneratedImage, params: CanvasImageAngleParams) => Promise<void>;
    runLighting: (image: GeneratedImage, params: CanvasImageLightingParams) => Promise<void>;
    runMaterial: (image: GeneratedImage, params: CanvasImageMaterialParams) => Promise<void>;
};

export const useImageWorkbenchStore = create<ImageWorkbenchStore>((set, get) => {
    const saveLog = (log: GenerationLog) => {
        void workbenchLogStore("image").setItem(log.id, serializeLog(log)).then(() => {
            notifyWorkbenchLogChange("image");
            void get().refreshLogs();
        });
    };

    const ensureStored = (image: GeneratedImage): Promise<GeneratedImage> => {
        if (image.storageKey) return Promise.resolve(image);
        const pending = persistTasks.get(image.id);
        if (pending) return pending;
        const task = uploadImage(image.dataUrl, { compress: false }).then((stored) => {
            const next: GeneratedImage = {
                ...image,
                storageKey: stored.storageKey,
                serverUrl: stored.localOnly ? undefined : stored.url,
                localOnly: stored.localOnly || undefined,
                width: stored.width || image.width,
                height: stored.height || image.height,
                bytes: stored.bytes || image.bytes,
                mimeType: stored.mimeType || image.mimeType,
            };
            set((state) => ({
                results: state.results.map((item) => (item.image?.id === image.id ? { ...item, image: { ...next, dataUrl: item.image.dataUrl } } : item)),
            }));
            return next;
        });
        persistTasks.set(image.id, task);
        void task.then(
            () => persistTasks.delete(image.id),
            () => persistTasks.delete(image.id),
        );
        return task;
    };

    const persistAndLog = async (input: Omit<Parameters<typeof buildLog>[0], "model" | "status"> & { model?: string; status?: GenerationLog["status"] }) => {
        const logId = nanoid();
        const modelName = input.model || input.config.imageModel || input.config.model || "";
        const status = input.status ?? (input.successCount ? "success" : "failed");
        if (input.images.length) {
            // 先把本地结果乐观插进 logs：就算用户立刻点「回到最近」，刚出的图也不会在落库完成前消失。
            const optimistic = { ...buildLog({ ...input, model: modelName, status }), id: logId };
            set((state) => ({ logs: [optimistic, ...state.logs] }));
        }
        const settled = await Promise.allSettled(input.images.map(ensureStored));
        const images = settled.map((item, index) => (item.status === "fulfilled" ? item.value : input.images[index]));
        const persistFailed = settled.filter((item) => item.status === "rejected").length;
        if (persistFailed) notify("warning", i18n.t("imageWorkbench.persistFailed", { count: persistFailed }));
        saveLog({ ...buildLog({ ...input, model: modelName, status, images }), id: logId });
    };

    const buildRequestSnapshot = () => {
        const text = get().prompt.trim();
        if (!text) {
            notify("error", i18n.t("imageWorkbench.promptRequired"));
            return null;
        }
        const effectiveConfig = effectiveConfigOf();
        const model = effectiveConfig.imageModel || effectiveConfig.model;
        if (!useConfigStore.getState().isAiConfigReady(effectiveConfig, model)) {
            notify("warning", i18n.t("workbench.configFirst"));
            useConfigStore.getState().openConfigDialog(true);
            return null;
        }
        return { text, model, config: { ...effectiveConfig, model, count: "1" }, references: [...get().references] };
    };

    const runGenerationSlot = async (slotId: string, snapshot: { text: string; config: AiConfig; references: ReferenceImage[] }, signal?: AbortSignal): Promise<GeneratedImage> => {
        const itemStartedAt = performance.now();
        try {
            const text = withImageReferenceLabels(snapshot.text, snapshot.references);
            const result = snapshot.references.length
                ? await requestEdit(snapshot.config, text, snapshot.references, undefined, { signal })
                : await requestGeneration(snapshot.config, text, { signal });
            const image = result[0];
            if (!image) throw new Error(i18n.t("imageWorkbench.missingResult"));
            const snapshotMeta: ResultMeta = { model: modelOptionLabel(snapshot.config, snapshot.config.model), size: snapshot.config.size, resolution: snapshot.config.resolution };
            let nextImage: GeneratedImage;
            if (image.serverPersisted) {
                const stored = await storeServerImage(image.serverPersisted);
                nextImage = {
                    id: image.id,
                    dataUrl: stored.url,
                    storageKey: stored.storageKey,
                    serverUrl: stored.url,
                    durationMs: performance.now() - itemStartedAt,
                    width: stored.width,
                    height: stored.height,
                    bytes: stored.bytes,
                    mimeType: stored.mimeType,
                    meta: snapshotMeta,
                };
            } else {
                const meta = await readImageMeta(image.dataUrl);
                nextImage = {
                    id: image.id,
                    dataUrl: image.dataUrl,
                    durationMs: performance.now() - itemStartedAt,
                    width: meta.width,
                    height: meta.height,
                    bytes: getDataUrlByteSize(image.dataUrl),
                    mimeType: meta.mimeType || image.dataUrl.match(/^data:(image\/[a-z0-9.+-]+)/i)?.[1],
                    meta: snapshotMeta,
                };
            }
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            set((state) => ({ results: updateResultById(state.results, slotId, { status: "success", image: nextImage }) }));
            return nextImage;
        } catch (error) {
            if (!signal?.aborted && !isAbortError(error)) {
                set((state) => ({ results: updateResultById(state.results, slotId, { status: "failed", error: error instanceof Error ? error.message : i18n.t("workbench.generationFailed") }) }));
            }
            throw error;
        }
    };

    const runToolJob = async (
        kind: ToolKind,
        work: (signal: AbortSignal) => Promise<{ source?: string; serverPersisted?: ServerPersistedImage; origin: string; meta: ResultMeta }>,
    ) => {
        const jobId = nanoid();
        const controller = new AbortController();
        toolJobControllers.set(jobId, controller);
        const promptSnapshot = get().prompt.trim();
        const configSnapshot = effectiveConfigOf();
        set((state) => ({ toolJobs: [{ id: jobId, kind, startedAt: Date.now() }, ...state.toolJobs] }));
        const startedAtMs = performance.now();
        try {
            const { source, serverPersisted, origin, meta } = await work(controller.signal);
            if (controller.signal.aborted) return;
            const stored = serverPersisted ? await storeServerImage(serverPersisted) : await uploadImage(source!, { compress: false, signal: controller.signal });
            if (controller.signal.aborted) return;
            const size = stored.width && stored.height ? { width: stored.width, height: stored.height } : await readImageMeta(stored.url);
            const image: GeneratedImage = {
                id: nanoid(),
                dataUrl: stored.url,
                storageKey: stored.storageKey,
                serverUrl: stored.localOnly ? undefined : (canSendServerImageRef(stored.url) ? stored.url : undefined),
                localOnly: stored.localOnly || undefined,
                durationMs: performance.now() - startedAtMs,
                width: size.width,
                height: size.height,
                bytes: stored.bytes,
                mimeType: stored.mimeType,
                meta: { ...meta, origin },
            };
            set((state) => ({ results: [{ id: nanoid(), status: "success", image }, ...state.results] }));
            saveLog(
                buildLog({
                    prompt: promptSnapshot || origin,
                    model: meta.model,
                    config: { ...configSnapshot, count: "1" },
                    references: [],
                    durationMs: image.durationMs,
                    successCount: 1,
                    failCount: 0,
                    status: "success",
                    images: [image],
                }),
            );
            notify("success", i18n.t("workbench.toolDone", { tool: origin, defaultValue: `${origin}完成` }));
        } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) return;
            notify("error", error instanceof Error ? error.message : i18n.t("workbench.generationFailed"));
        } finally {
            toolJobControllers.delete(jobId);
            set((state) => ({ toolJobs: state.toolJobs.filter((job) => job.id !== jobId) }));
        }
    };

    const runMultiOutputToolJob = async (
        kind: ToolKind,
        origin: string,
        work: (signal: AbortSignal, onProgress: (completed: number, total: number, output?: SmartToolOutputImage) => void) => Promise<SmartToolRunResult>,
        metaFallback: { resolution?: string },
        options?: { totalLayers?: number },
    ) => {
        const jobId = nanoid();
        const controller = new AbortController();
        toolJobControllers.set(jobId, controller);
        const promptSnapshot = get().prompt.trim();
        const configSnapshot = effectiveConfigOf();
        set((state) => ({
            toolJobs: [{ id: jobId, kind, startedAt: Date.now(), ...(options?.totalLayers ? { totalLayers: options.totalLayers, completedLayers: 0 } : {}) }, ...state.toolJobs],
        }));
        const startedAtMs = performance.now();
        const produced: GeneratedImage[] = [];
        const seenOutputIds = new Set<string>();
        // 逐层产出：每完成一层立刻追加一张结果卡（不等全部出完）。
        const appendOutput = (out: SmartToolOutputImage) => {
            if (seenOutputIds.has(out.id)) return;
            seenOutputIds.add(out.id);
            const image: GeneratedImage = {
                id: nanoid(),
                dataUrl: out.url,
                storageKey: out.storageKey,
                serverUrl: canSendServerImageRef(out.url) ? out.url : undefined,
                durationMs: performance.now() - startedAtMs,
                width: out.width,
                height: out.height,
                bytes: out.bytes ?? 0,
                mimeType: out.mimeType,
                meta: {
                    model: configSnapshot.model,
                    size: "auto",
                    resolution: metaFallback.resolution || "auto",
                    origin: out.label ? `${origin} · ${out.label}` : origin,
                },
            };
            produced.push(image);
            set((state) => ({ results: [{ id: nanoid(), status: "success" as const, image }, ...state.results] }));
        };
        try {
            const res = await work(controller.signal, (completed, total, output) => {
                set((state) => ({
                    toolJobs: state.toolJobs.map((job) => (job.id === jobId ? { ...job, completedLayers: completed, totalLayers: total } : job)),
                }));
                if (output) appendOutput(output);
            });
            res.outputs.forEach(appendOutput);
            if (res.model && res.model !== configSnapshot.model && produced.length) {
                const ids = new Set(produced.map((image) => image.id));
                set((state) => ({
                    results: state.results.map((item) =>
                        item.image && ids.has(item.image.id) && item.image.meta ? { ...item, image: { ...item.image, meta: { ...item.image.meta, model: res.model as string } } } : item,
                    ),
                }));
            }
            const cancelled = controller.signal.aborted || res.cancelled === true;
            if (cancelled) {
                // 取消：已出的层留在 results（逐层已追加）；未出层提示积分已退回。
                notify("warning", i18n.t("workbench.layerSplitCanceledRefund", { defaultValue: "已取消，未出层积分已退回" }));
                return;
            }
            if (controller.signal.aborted || !produced.length) return;
            const durationMs = performance.now() - startedAtMs;
            saveLog(
                buildLog({
                    prompt: res.summary ? `${origin} · ${res.summary}` : promptSnapshot || origin,
                    model: res.model || configSnapshot.model,
                    config: { ...configSnapshot, count: String(produced.length) },
                    references: [],
                    durationMs,
                    successCount: produced.length,
                    failCount: 0,
                    status: "success",
                    images: produced,
                }),
            );
            notify("success", i18n.t("workbench.toolDone", { tool: origin, defaultValue: `${origin}完成` }));
        } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) {
                if (kind === "layerSplit" && produced.length === 0) {
                    notify("warning", i18n.t("workbench.layerSplitCanceledRefund", { defaultValue: "已取消，未出层积分已退回" }));
                }
                return;
            }
            notify("error", error instanceof Error ? error.message : i18n.t("workbench.generationFailed"));
        } finally {
            toolJobControllers.delete(jobId);
            set((state) => ({ toolJobs: state.toolJobs.filter((job) => job.id !== jobId) }));
        }
    };

    const toToolImageRef = async (image: GeneratedImage): Promise<SmartToolImageRef> => {
        const stored = await ensureStored(image).catch(() => image);
        return {
            url: serverUrlOf(stored) || stored.dataUrl,
            storageKey: stored.storageKey,
            width: stored.width,
            height: stored.height,
            mimeType: stored.mimeType,
            name: stored.meta?.origin || "image.png",
        };
    };

    return {
        ownerUserId: undefined,
        prompt: "",
        references: [],
        results: [],
        logs: [],
        running: false,
        startedAt: 0,
        previewLog: null,
        toolJobs: [],
        uploadingReferences: 0,
        priceRules: [],

        syncUserScope: (userId) => {
            const prev = get().ownerUserId;
            if (prev === userId) return;
            if (prev !== undefined && !get().running && !get().toolJobs.length) {
                set({ ownerUserId: userId, prompt: "", references: [], results: [], logs: [], previewLog: null, startedAt: 0 });
            } else {
                set({ ownerUserId: userId });
            }
            if (userId) {
                void loadPriceRules().then((rules) => set({ priceRules: rules }));
            } else {
                set({ priceRules: [] });
            }
            void get().refreshLogs();
        },

        loadInitial: async () => {
            const authed = Boolean(useUserStore.getState().user);
            const [rules, logs] = await Promise.all([authed ? loadPriceRules() : Promise.resolve([]), readStoredLogs()]);
            set({ priceRules: rules, logs });
        },

        refreshLogs: async () => {
            const logs = await readStoredLogs();
            set({ logs });
        },

        setPrompt: (prompt) => set({ prompt }),

        setReferences: (next) =>
            set((state) => ({ references: typeof next === "function" ? next(state.references) : next })),

        reorderReferences: (fromIndex, toIndex) => {
            if (fromIndex === toIndex) return;
            set((state) => {
                if (fromIndex < 0 || toIndex < 0 || fromIndex >= state.references.length || toIndex >= state.references.length) return {};
                const next = [...state.references];
                const [moved] = next.splice(fromIndex, 1);
                next.splice(toIndex, 0, moved);
                return { references: next };
            });
        },

        pushReferences: (added) => {
            if (!added.length) return;
            if (MAX_REFERENCES - get().references.length < added.length) notify("warning", i18n.t("imageWorkbench.referencesFull", { max: MAX_REFERENCES }));
            set((state) => ({
                references: [...state.references, ...added.slice(0, Math.max(0, MAX_REFERENCES - state.references.length))],
            }));
        },

        addReferenceBlobs: async (blobs) => {
            if (!blobs.length) return 0;
            const room = Math.max(0, MAX_REFERENCES - get().references.length - get().uploadingReferences);
            if (room < blobs.length) notify("warning", i18n.t("imageWorkbench.referencesFull", { max: MAX_REFERENCES }));
            const accepted = blobs.slice(0, room);
            if (!accepted.length) return 0;
            set((state) => ({ uploadingReferences: state.uploadingReferences + accepted.length }));
            try {
                const settled = await Promise.allSettled(
                    accepted.map(async ({ blob, name }): Promise<ReferenceImage> => {
                        const image = await uploadImage(blob);
                        return { id: nanoid(), name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
                    }),
                );
                const added = settled.filter((item): item is PromiseFulfilledResult<ReferenceImage> => item.status === "fulfilled").map((item) => item.value);
                const failed = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
                if (failed) notify("error", i18n.t("imageWorkbench.referenceUploadFailed", { error: failed.reason instanceof Error ? failed.reason.message : String(failed.reason) }));
                get().pushReferences(added);
                return added.length;
            } finally {
                set((state) => ({ uploadingReferences: Math.max(0, state.uploadingReferences - accepted.length) }));
            }
        },

        addReferenceFromAsset: async (payload) => {
            if (get().references.length + get().uploadingReferences >= MAX_REFERENCES) {
                notify("warning", i18n.t("imageWorkbench.referencesFull", { max: MAX_REFERENCES }));
                return;
            }
            set((state) => ({ uploadingReferences: state.uploadingReferences + 1 }));
            try {
                const stored = await uploadImage(payload.dataUrl, { compress: false });
                get().pushReferences([{ id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
            } catch (error) {
                notify("error", i18n.t("imageWorkbench.referenceUploadFailed", { error: error instanceof Error ? error.message : String(error) }));
            } finally {
                set((state) => ({ uploadingReferences: Math.max(0, state.uploadingReferences - 1) }));
            }
        },

        clearResults: () => {
            for (const controller of slotControllers.values()) {
                controller.abort();
            }
            slotControllers.clear();
            slotSnapshots.clear();
            set({ results: [], previewLog: null, running: false, startedAt: 0 });
        },

        dismissResult: (slotId) => {
            slotSnapshots.delete(slotId);
            set((state) => ({
                results: state.results.filter((item) => item.id !== slotId),
            }));
        },

        deleteLog: (log, imageId) => {
            if (imageId && log.images.length > 1) {
                const removed = log.images.find((image) => image.id === imageId);
                const remaining = log.images.filter((image) => image.id !== imageId);
                if (removed && remaining.length) {
                    const nextLog: GenerationLog = {
                        ...log,
                        images: remaining,
                        imageCount: remaining.length,
                        successCount: remaining.length,
                        thumbnails: remaining.map((image) => image.dataUrl).filter(Boolean),
                    };
                    const keys = removed.storageKey ? [removed.storageKey] : [];
                    void Promise.all([deleteStoredImages(keys), workbenchLogStore("image").setItem(log.id, serializeLog(nextLog))]).then(() => {
                        notifyWorkbenchLogChange("image");
                        void get().refreshLogs();
                    });
                    set((state) => ({
                        previewLog: state.previewLog?.id === log.id ? nextLog : state.previewLog,
                        results: state.results.filter((item) => item.image?.id !== imageId),
                    }));
                    return;
                }
            }
            const imageKeys = log.images.map((image) => image.storageKey).filter((key): key is string => Boolean(key));
            void Promise.all([deleteStoredImages(imageKeys), workbenchLogStore("image").removeItem(log.id)]).then(() => {
                notifyWorkbenchLogChange("image");
                void get().refreshLogs();
            });
            const removedIds = new Set(log.images.map((image) => image.id));
            set((state) => {
                if (state.previewLog?.id === log.id) return { previewLog: null, results: [] };
                if (removedIds.size) return { results: state.results.filter((item) => !item.image || !removedIds.has(item.image.id)) };
                return {};
            });
        },

        applyLogInputs: (log) => {
            const updateConfig = useConfigStore.getState().updateConfig;
            set({ prompt: log.prompt, references: log.references || [] });
            if (log.config.imageModel || log.model) updateConfig("imageModel", log.config.imageModel || log.model);
            if (log.config.quality) updateConfig("quality", log.config.quality);
            if (log.config.size) updateConfig("size", log.config.size);
            if (log.config.resolution !== undefined) updateConfig("resolution", log.config.resolution);
            if (log.config.background !== undefined) updateConfig("background", log.config.background);
            if (log.config.count) {
                const clamped = Math.max(1, Math.min(4, Math.floor(Number(log.config.count)) || 1));
                updateConfig("count", String(clamped));
            }
        },

        previewGenerationLog: (log) => {
            get().applyLogInputs(log);
            notify("success", i18n.t("imageWorkbench.reused"));
        },

        reuseLogInputs: (log) => {
            get().applyLogInputs(log);
            notify("success", i18n.t("imageWorkbench.reused"));
        },

        ensureStored,

        addResultToReferences: async (image, index) => {
            try {
                const stored = await ensureStored(image);
                get().pushReferences([{ id: nanoid(), name: `result-${index + 1}`, type: stored.mimeType || "image/png", dataUrl: serverUrlOf(stored) || stored.dataUrl, storageKey: stored.storageKey }]);
                notify("success", i18n.t("imageWorkbench.addedReference"));
            } catch (error) {
                notify("error", error instanceof Error ? error.message : i18n.t("workbench.generationFailed"));
            }
        },

        saveResultToAssets: async (image, index) => {
            try {
                const stored = await ensureStored(image);
                const url = serverUrlOf(stored) || stored.dataUrl;
                useAssetStore.getState().addAsset({
                    kind: "image",
                    title: i18n.t("imageWorkbench.resultTitle", { count: index + 1 }),
                    coverUrl: url,
                    tags: [],
                    source: i18n.t("imageWorkbench.source"),
                    data: { dataUrl: url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType || "image/png" },
                    metadata: { source: "image-page", prompt: get().prompt },
                });
                notify("success", i18n.t("common.addedToAssets"));
            } catch (error) {
                notify("error", error instanceof Error ? error.message : i18n.t("workbench.generationFailed"));
            }
        },

        generate: async (agentTaskId) => {
            const updateAgentTask = useWorkbenchAgentStore.getState().updateTask;
            const text = get().prompt.trim();
            if (!text) {
                notify("error", i18n.t("imageWorkbench.promptRequired"));
                if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: i18n.t("imageWorkbench.promptRequired") });
                return;
            }
            const effectiveConfig = effectiveConfigOf();
            const pricing = currentPricing(effectiveConfig);
            if (!useConfigStore.getState().isAiConfigReady(effectiveConfig, pricing.model)) {
                notify("warning", i18n.t("workbench.configFirst"));
                useConfigStore.getState().openConfigDialog(true);
                if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: i18n.t("imageWorkbench.configIncomplete") });
                return;
            }
            const snapshot = buildRequestSnapshot();
            if (!snapshot) {
                if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: i18n.t("imageWorkbench.invalidParams") });
                return;
            }
            if (pricing.creditsEnabled && pricing.totalPoints > 0 && pricing.creditsBalance < pricing.totalPoints) {
                const error = i18n.t("workbench.creditsInsufficient", { points: pricing.totalPoints, balance: pricing.creditsBalance });
                notify("error", error);
                if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error });
                return;
            }

            const generationCount = pricing.count;
            const cardStartedAt = Date.now();
            const slots: GenerationResult[] = Array.from({ length: generationCount }, () => ({ id: nanoid(), status: "pending", startedAt: cardStartedAt }));
            const batchControllers = new Map<string, AbortController>();
            for (const slot of slots) {
                const controller = new AbortController();
                slotControllers.set(slot.id, controller);
                slotSnapshots.set(slot.id, snapshot);
                batchControllers.set(slot.id, controller);
            }
            set((state) => {
                const combined = [...slots, ...state.results];
                const pendingCount = combined.filter((item) => item.status === "pending").length;
                return {
                    running: true,
                    previewLog: null,
                    results: combined.slice(0, Math.max(24, pendingCount + 12)),
                    startedAt: state.running && state.startedAt ? state.startedAt : cardStartedAt,
                };
            });
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "running", error: undefined });
            const batchStartedAt = performance.now();

            const result = await Promise.allSettled(
                slots.map(async (slot) => {
                    const controller = batchControllers.get(slot.id)!;
                    try {
                        const image = await runGenerationSlot(slot.id, snapshot, controller.signal);
                        slotSnapshots.delete(slot.id);
                        return image;
                    } finally {
                        if (slotControllers.get(slot.id) === controller) {
                            slotControllers.delete(slot.id);
                        }
                        set({ running: slotControllers.size > 0 });
                    }
                }),
            );

            const successImages = result
                .filter((item): item is PromiseFulfilledResult<GeneratedImage> => item.status === "fulfilled")
                .map((item) => item.value);
            const canceledCount = slots.reduce((sum, slot, idx) => {
                const item = result[idx];
                const controller = batchControllers.get(slot.id);
                if (item.status === "rejected" && (controller?.signal.aborted || isAbortError(item.reason))) {
                    return sum + 1;
                }
                return sum;
            }, 0);
            const successCount = successImages.length;
            const failCount = Math.max(0, generationCount - successCount - canceledCount);
            const firstRealFailure = result.find((item, idx): item is PromiseRejectedResult => {
                if (item.status !== "rejected") return false;
                const controller = batchControllers.get(slots[idx].id);
                return !(controller?.signal.aborted || isAbortError(item.reason));
            });
            const error =
                canceledCount === generationCount
                    ? i18n.t("imageWorkbench.canceled")
                    : firstRealFailure?.reason instanceof Error
                      ? firstRealFailure.reason.message
                      : failCount
                        ? i18n.t("workbench.generationFailed")
                        : undefined;
            const durationMs = performance.now() - batchStartedAt;

            if (agentTaskId) {
                updateAgentTask(agentTaskId, {
                    status: successCount ? "succeeded" : "failed",
                    successCount,
                    failCount: failCount + canceledCount,
                    error: successCount ? undefined : error,
                });
            }
            if (canceledCount === generationCount) {
                return;
            }
            if (successCount > 0) {
                notify("success", i18n.t("imageWorkbench.generated"));
                void persistAndLog({
                    prompt: text,
                    model: snapshot.model,
                    config: { ...snapshot.config, count: String(generationCount - canceledCount) },
                    references: snapshot.references,
                    durationMs,
                    successCount,
                    failCount,
                    images: successImages,
                });
            } else if (failCount > 0) {
                notify("error", error || i18n.t("workbench.generationFailed"));
                void persistAndLog({
                    prompt: text,
                    model: snapshot.model,
                    config: { ...snapshot.config, count: String(generationCount - canceledCount) },
                    references: snapshot.references,
                    durationMs,
                    successCount: 0,
                    failCount,
                    images: [],
                });
            }
        },

        cancelSlot: (slotId) => {
            const controller = slotControllers.get(slotId);
            slotControllers.delete(slotId);
            slotSnapshots.delete(slotId);
            controller?.abort();
            set((state) => ({
                results: state.results.filter((item) => item.id !== slotId),
                running: slotControllers.size > 0,
            }));
        },

        cancelToolJob: (jobId) => {
            const controller = toolJobControllers.get(jobId);
            toolJobControllers.delete(jobId);
            controller?.abort();
            set((state) => ({
                toolJobs: state.toolJobs.filter((job) => job.id !== jobId),
            }));
        },

        cancelGeneration: () => {
            const ids = [...slotControllers.keys()];
            for (const id of ids) {
                get().cancelSlot(id);
            }
        },

        retryResult: async (slotId) => {
            const snapshot = slotSnapshots.get(slotId) || buildRequestSnapshot();
            if (!snapshot) return;
            const pricing = currentPricing(effectiveConfigOf());
            if (pricing.creditsEnabled && pricing.unitPoints > 0 && pricing.creditsBalance < pricing.unitPoints) {
                notify("error", i18n.t("workbench.creditsInsufficient", { points: pricing.unitPoints, balance: pricing.creditsBalance }));
                return;
            }
            const controller = new AbortController();
            slotControllers.set(slotId, controller);
            slotSnapshots.set(slotId, snapshot);
            set((state) => ({
                running: true,
                previewLog: null,
                results: updateResultById(state.results, slotId, { status: "pending", error: undefined, image: undefined, startedAt: Date.now() }),
            }));
            const retryStartedAt = performance.now();
            try {
                const image = await runGenerationSlot(slotId, snapshot, controller.signal);
                slotSnapshots.delete(slotId);
                notify("success", i18n.t("workbench.retrySuccess"));
                void persistAndLog({
                    prompt: snapshot.text,
                    model: snapshot.model,
                    config: { ...snapshot.config, count: "1" },
                    references: snapshot.references,
                    durationMs: performance.now() - retryStartedAt,
                    successCount: 1,
                    failCount: 0,
                    images: [image],
                });
            } catch {
                // runGenerationSlot has already marked non-aborted failures.
            } finally {
                if (slotControllers.get(slotId) === controller) {
                    slotControllers.delete(slotId);
                }
                set({ running: slotControllers.size > 0 });
            }
        },

        runUpscale: async (image, params) => {
            const promptSnapshot = get().prompt;
            await runToolJob("upscale", async (signal) => {
                const storedInput = await ensureStored(image).catch(() => image);
                const inputRef = serverUrlOf(storedInput) || storedInput.dataUrl;
                const upscaled = await requestUpscale(inputRef, params, { prompt: promptSnapshot, signal });
                const origin = i18n.t("workbench.superResolve", { defaultValue: "超清放大" });
                const meta = { model: params.model, size: String(params.targetLongEdge), resolution: "auto" };
                if (upscaled.serverPersisted) return { serverPersisted: upscaled.serverPersisted, origin, meta };
                if (!upscaled.dataUrl) throw new Error(i18n.t("imageWorkbench.missingResult"));
                return { source: upscaled.dataUrl, origin, meta };
            });
        },

        runMatting: async (image, params) => {
            await runToolJob("matting", async (signal) => {
                const storedInput = await ensureStored(image).catch(() => image);
                const inputRef = serverUrlOf(storedInput) || storedInput.dataUrl;
                const cutout = await requestMatting(inputRef, params, { signal });
                return { source: cutout, origin: i18n.t("workbench.matting", { defaultValue: "去除背景" }), meta: { model: params.model, size: "auto", resolution: "auto" } };
            });
        },

        runOutpaint: async (params) => {
            const effectiveConfig = effectiveConfigOf();
            const pricing = currentPricing(effectiveConfig);
            const baseConfig = { ...effectiveConfig, model: pricing.model, count: "1", size: params.outputWidth > 0 && params.outputHeight > 0 ? `${params.outputWidth}:${params.outputHeight}` : effectiveConfig.size };
            if (!useConfigStore.getState().isAiConfigReady(baseConfig, baseConfig.model)) {
                notify("warning", i18n.t("workbench.configFirst"));
                useConfigStore.getState().openConfigDialog(true);
                return;
            }
            if (pricing.creditsEnabled && pricing.unitPoints > 0 && pricing.creditsBalance < pricing.unitPoints) {
                notify("error", i18n.t("workbench.creditsInsufficient", { points: pricing.unitPoints, balance: pricing.creditsBalance }));
                return;
            }
            await runToolJob("outpaint", async (signal) => {
                const editPrompt = params.prompt.trim() || "向画面外围自然延续背景与内容，保持原有风格、光线与透视一致。";
                const ref = { id: nanoid(), name: "outpaint.jpg", type: "image/jpeg", dataUrl: params.referenceDataUrl };
                const image = (await requestEdit(baseConfig, editPrompt, [ref], undefined, { signal }))[0];
                if (!image) throw new Error(i18n.t("imageWorkbench.missingResult"));
                const origin = i18n.t("workbench.outpaint", { defaultValue: "自由扩图" });
                const meta = { model: baseConfig.model, size: baseConfig.size, resolution: baseConfig.resolution };
                if (image.serverPersisted) return { serverPersisted: image.serverPersisted, origin, meta };
                if (!image.dataUrl) throw new Error(i18n.t("imageWorkbench.missingResult"));
                return { source: image.dataUrl, origin, meta };
            });
        },

        runMaskEdit: async (image, payload) => {
            const effectiveConfig = effectiveConfigOf();
            const targetModel = payload.model || effectiveConfig.imageModel || effectiveConfig.model;
            if (!useConfigStore.getState().isAiConfigReady({ ...effectiveConfig, model: targetModel }, targetModel)) {
                notify("warning", i18n.t("workbench.configFirst"));
                useConfigStore.getState().openConfigDialog(true);
                return;
            }
            const origin = i18n.t("canvas.imageTools.maskTitle", { defaultValue: "局部修改" });
            await runMultiOutputToolJob(
                "maskEdit",
                origin,
                async (signal) => {
                    const source = await toToolImageRef(image);
                    return runMaskEditTool(source, payload, effectiveConfig, signal);
                },
                { resolution: payload.resolution },
            );
        },

        runLayerSplit: async (image, params) => {
            const effectiveConfig = effectiveConfigOf();
            const targetModel = params.model || effectiveConfig.imageModel || effectiveConfig.model;
            if (!useConfigStore.getState().isAiConfigReady({ ...effectiveConfig, model: targetModel }, targetModel)) {
                notify("warning", i18n.t("workbench.configFirst"));
                useConfigStore.getState().openConfigDialog(true);
                return;
            }
            const origin = i18n.t("canvas.imageTools.layerSplitTitle", { defaultValue: "智能分层" });
            await runMultiOutputToolJob(
                "layerSplit",
                origin,
                async (signal, onProgress) => {
                    const source = await toToolImageRef(image);
                    return runLayerSplitTool(source, params, effectiveConfig, { signal, onProgress });
                },
                { resolution: params.resolution },
                { totalLayers: params.count },
            );
        },

        runAngle: async (image, params) => {
            const effectiveConfig = effectiveConfigOf();
            const targetModel = params.model || effectiveConfig.imageModel || effectiveConfig.model;
            if (!useConfigStore.getState().isAiConfigReady({ ...effectiveConfig, model: targetModel }, targetModel)) {
                notify("warning", i18n.t("workbench.configFirst"));
                useConfigStore.getState().openConfigDialog(true);
                return;
            }
            const origin = i18n.t("canvas.editors.angleTitle", { defaultValue: "多维视角" });
            await runMultiOutputToolJob(
                "angle",
                origin,
                async (signal) => {
                    const source = await toToolImageRef(image);
                    return runAngleTool(source, params, effectiveConfig, signal);
                },
                { resolution: params.resolution },
            );
        },

        runLighting: async (image, params) => {
            const effectiveConfig = effectiveConfigOf();
            const targetModel = params.model || effectiveConfig.imageModel || effectiveConfig.model;
            if (!useConfigStore.getState().isAiConfigReady({ ...effectiveConfig, model: targetModel }, targetModel)) {
                notify("warning", i18n.t("workbench.configFirst"));
                useConfigStore.getState().openConfigDialog(true);
                return;
            }
            const origin = i18n.t("canvas.editors.lightingTitle", { defaultValue: "自由打光" });
            await runMultiOutputToolJob(
                "lighting",
                origin,
                async (signal) => {
                    const source = await toToolImageRef(image);
                    return runLightingTool(source, params, effectiveConfig, signal);
                },
                { resolution: params.resolution },
            );
        },

        runMaterial: async (image, params) => {
            const effectiveConfig = effectiveConfigOf();
            const targetModel = params.model || effectiveConfig.imageModel || effectiveConfig.model;
            if (!useConfigStore.getState().isAiConfigReady({ ...effectiveConfig, model: targetModel }, targetModel)) {
                notify("warning", i18n.t("workbench.configFirst"));
                useConfigStore.getState().openConfigDialog(true);
                return;
            }
            const origin = i18n.t("canvas.editors.materialTitle", { defaultValue: "材质替换" });
            await runMultiOutputToolJob(
                "material",
                origin,
                async (signal) => {
                    const source = await toToolImageRef(image);
                    return runMaterialTool(source, params, effectiveConfig, signal);
                },
                { resolution: params.resolution },
            );
        },
    };
});

async function readStoredLogs() {
    if (typeof window === "undefined") return [];
    try {
        const values: GenerationLog[] = [];
        await workbenchLogStore("image").iterate<GenerationLog, void>((value) => {
            values.push(value);
        });
        const logs = await Promise.all(values.map(normalizeLog));
        return logs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } catch {
        return [];
    }
}

async function normalizeLog(log: Partial<GenerationLog>): Promise<GenerationLog> {
    const references = await Promise.all(
        (log.references || []).map(async (item) => ({
            ...item,
            dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl),
        })),
    );
    const images = await Promise.all(
        (log.images || []).map(async (item) => ({
            ...item,
            dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl),
        })),
    );
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || i18n.t("workbench.untitled"),
        prompt: log.prompt || log.title || "",
        time: log.time || new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: log.model || config.imageModel || "",
        config,
        references,
        durationMs: log.durationMs || 0,
        successCount: log.successCount ?? log.imageCount ?? 0,
        failCount: log.failCount || 0,
        imageCount: log.imageCount || log.successCount || 0,
        size: log.size || config.size || "",
        quality: log.quality || config.quality || "",
        status: log.status || "success",
        images,
        thumbnails: images.map((image) => image.dataUrl).filter(Boolean),
    };
}

function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        images: log.images.map((image) => ({ ...image, dataUrl: image.storageKey ? "" : image.dataUrl })),
        thumbnails: [],
    };
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        imageModel: log.config?.imageModel || log.model || "",
        quality: log.config?.quality || log.quality || "",
        size: log.config?.size || log.size || "",
        resolution: log.config?.resolution,
        background: log.config?.background,
        count: log.config?.count || String(log.imageCount || log.successCount || 1),
    };
}

function buildLog({
    prompt,
    model,
    config,
    references,
    durationMs,
    successCount,
    failCount,
    status,
    images,
}: {
    prompt: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    status: GenerationLog["status"];
    images: GeneratedImage[];
}): GenerationLog {
    const logConfig: GenerationLogConfig = {
        model: config.model,
        imageModel: config.imageModel,
        quality: config.quality,
        size: config.size,
        resolution: config.resolution,
        background: config.background,
        count: config.count,
    };
    return {
        id: nanoid(),
        createdAt: Date.now(),
        title: prompt.slice(0, 12) || i18n.t("workbench.untitled"),
        prompt,
        time: new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model,
        config: logConfig,
        references,
        durationMs,
        successCount,
        failCount,
        imageCount: Number(logConfig.count) || successCount,
        size: logConfig.size,
        quality: logConfig.quality,
        status,
        images,
        thumbnails: images.map((image) => image.dataUrl).filter(Boolean),
    };
}
