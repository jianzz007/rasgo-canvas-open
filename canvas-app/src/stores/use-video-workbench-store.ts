import { nanoid } from "nanoid";
import { create } from "zustand";

import i18n from "@/i18n";
import { normalizeVideoResolutionValue, normalizeVideoSizeValue } from "@/components/video-settings-panel";
import { withImageReferenceLabels } from "@/lib/image-reference-prompt";
import { estimateVideoPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { resolvedVideoDurationSeconds } from "@/lib/video/video-model-defaults";
import { createVideoGenerationTask, pollVideoGenerationTask, storeGeneratedVideo, type VideoGenerationTask } from "@/services/api/video";
import { deleteStoredMedia, resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { notifyWorkbenchLogChange, workbenchLogStore } from "@/services/workbench-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { boolConfig, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useUserStore } from "@/stores/use-user-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import type { ReferenceImage } from "@/types/image";

export type GeneratedVideo = {
    id: string;
    url: string;
    storageKey: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

export type VideoGenerationResult = {
    id: string;
    logId?: string;
    status: "pending" | "success" | "failed";
    video?: GeneratedVideo;
    error?: string;
    startedAt?: number;
};

export type VideoGenerationLogConfig = Pick<
    AiConfig,
    "model" | "videoModel" | "size" | "vquality" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark"
> &
    Partial<Pick<AiConfig, "videoVeda" | "videoTier" | "videoSeed" | "videoRefMode">>;

export type VideoGenerationLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: VideoGenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    size: string;
    resolution: string;
    seconds: string;
    status: "pending" | "success" | "failed";
    task?: VideoGenerationTask;
    video?: GeneratedVideo;
    error?: string;
};

export type ToastLevel = "success" | "error" | "warning" | "info";
export type UiNotifier = (level: ToastLevel, text: string) => void;

export const MAX_VIDEO_REFERENCES = 9;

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

type VideoRequestSnapshot = {
    text: string;
    model: string;
    config: AiConfig;
    references: ReferenceImage[];
};

let uiNotifier: UiNotifier | null = null;
const slotControllers = new Map<string, AbortController>();
const slotSnapshots = new Map<string, VideoRequestSnapshot>();
const activePollLogIds = new Set<string>();

export function registerVideoWorkbenchNotifier(notifier: UiNotifier | null) {
    uiNotifier = notifier;
}

function notify(level: ToastLevel, text: string) {
    uiNotifier?.(level, text);
}

function isAbortError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const name = (error as { name?: string }).name;
    const code = (error as { code?: string }).code;
    return name === "AbortError" || name === "CanceledError" || code === "ERR_CANCELED";
}

function effectiveConfigOf(): AiConfig {
    return { ...useConfigStore.getState().config, channelMode: "local" as const };
}

export function normalizeVideoSeconds(value: string) {
    if (String(value).trim() === "-1") return "-1";
    const seconds = Math.floor(Number(value) || 6);
    return String(Math.max(1, Math.min(120, seconds)));
}

function buildVideoConfig(config: AiConfig, model: string): AiConfig {
    return {
        ...config,
        model,
        videoModel: model,
        size: normalizeVideoSizeValue(config.size),
        videoSeconds: config.videoSeconds || "",
        vquality: normalizeVideoResolutionValue(config.vquality),
        videoGenerateAudio: String(boolConfig(config.videoGenerateAudio, true)),
        videoWatermark: String(boolConfig(config.videoWatermark, false)),
    };
}

function estimateCurrentVideoPoints(config: AiConfig) {
    const model = config.videoModel || config.model;
    const creditsEnabled = useSettingsStore.getState().settings?.creditsEnabled === true;
    const creditsBalance = useUserStore.getState().user?.credits ?? 0;
    const rules = useVideoWorkbenchStore.getState().priceRules;
    const seconds = resolvedVideoDurationSeconds(config.channels, model, config.videoSeconds);
    const points = creditsEnabled && rules.length ? estimateVideoPoints(rules, model, config.vquality, seconds) : 0;
    return { model, creditsEnabled, creditsBalance, points };
}

function updateResultById(results: VideoGenerationResult[], id: string, next: Partial<VideoGenerationResult>) {
    return results.map((item) => (item.id === id ? { ...item, ...next } : item));
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
    return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            window.clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

type VideoWorkbenchStore = {
    ownerUserId?: string;
    prompt: string;
    references: ReferenceImage[];
    results: VideoGenerationResult[];
    logs: VideoGenerationLog[];
    running: boolean;
    uploadingReferences: number;
    priceRules: PriceRule[];

    syncUserScope: (userId?: string) => void;
    loadInitial: () => Promise<void>;
    refreshLogs: (resumePending?: boolean) => Promise<VideoGenerationLog[]>;
    setPrompt: (prompt: string) => void;
    setReferences: (next: ReferenceImage[] | ((prev: ReferenceImage[]) => ReferenceImage[])) => void;
    reorderReferences: (fromIndex: number, toIndex: number) => void;
    pushReferences: (added: ReferenceImage[]) => void;
    addReferenceBlobs: (blobs: Array<{ blob: Blob; name: string }>) => Promise<number>;
    addReferenceFromAsset: (payload: { title: string; dataUrl: string }) => Promise<void>;
    dismissResult: (slotId: string) => void;
    deleteLog: (log: VideoGenerationLog) => void;
    reuseLogInputs: (log: VideoGenerationLog) => void;
    saveResultToAssets: (video: GeneratedVideo, promptText?: string) => void;
    generate: (agentTaskId?: string) => Promise<void>;
    cancelSlot: (slotId: string) => void;
    retryResult: (slotId: string) => Promise<void>;
};

export const useVideoWorkbenchStore = create<VideoWorkbenchStore>((set, get) => {
    const saveLog = async (log: VideoGenerationLog, resumePending = false) => {
        await workbenchLogStore("video").setItem(log.id, serializeLog(log));
        notifyWorkbenchLogChange("video");
        await get().refreshLogs(resumePending);
    };

    const buildRequestSnapshot = (): VideoRequestSnapshot | null => {
        const text = get().prompt.trim();
        if (!text) {
            notify("error", i18n.t("videoWorkbench.promptRequired"));
            return null;
        }
        const effectiveConfig = effectiveConfigOf();
        const model = effectiveConfig.videoModel || effectiveConfig.model;
        if (!useConfigStore.getState().isAiConfigReady(effectiveConfig, model)) {
            notify("warning", i18n.t("workbench.configFirst"));
            useConfigStore.getState().openConfigDialog(true);
            return null;
        }
        return {
            text,
            model,
            config: buildVideoConfig(effectiveConfig, model),
            references: [...get().references],
        };
    };

    const pollTaskForSlot = async (
        slotId: string,
        log: VideoGenerationLog,
        controller: AbortController,
        configOverride?: AiConfig,
        agentTaskId?: string,
    ) => {
        if (!log.task || activePollLogIds.has(log.id)) return;
        activePollLogIds.add(log.id);
        const taskConfig = configOverride || buildVideoConfig({ ...effectiveConfigOf(), ...log.config }, log.task.model || log.model);
        try {
            for (let attempt = 0; attempt < 180; attempt += 1) {
                if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                const state = await pollVideoGenerationTask(taskConfig, log.task, { signal: controller.signal });
                if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                if (state.status === "completed") {
                    const stored = await storeGeneratedVideo(state.result);
                    if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                    const nextVideo: GeneratedVideo = {
                        id: nanoid(),
                        url: stored.url,
                        storageKey: stored.storageKey,
                        durationMs: Math.max(0, Date.now() - log.createdAt),
                        width: stored.width || 1280,
                        height: stored.height || 720,
                        bytes: stored.bytes,
                        mimeType: stored.mimeType,
                    };
                    slotSnapshots.delete(slotId);
                    set((curr) => ({
                        results: updateResultById(curr.results, slotId, {
                            status: "success",
                            video: nextVideo,
                            error: undefined,
                        }),
                    }));
                    if (agentTaskId) {
                        useWorkbenchAgentStore.getState().updateTask(agentTaskId, {
                            status: "succeeded",
                            successCount: 1,
                            failCount: 0,
                            error: undefined,
                        });
                    }
                    await saveLog({ ...log, status: "success", durationMs: nextVideo.durationMs, video: nextVideo, error: undefined }, false);
                    notify("success", i18n.t("videoWorkbench.generated"));
                    return;
                }
                if (state.status === "failed") throw new Error(state.error);
                if (attempt === 179) throw new Error(i18n.t("videoWorkbench.timeout"));
                await delayWithSignal(2500, controller.signal);
            }
        } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) {
                void workbenchLogStore("video").removeItem(log.id).then(() => {
                    notifyWorkbenchLogChange("video");
                    void get().refreshLogs(false);
                });
                if (agentTaskId) {
                    useWorkbenchAgentStore.getState().updateTask(agentTaskId, {
                        status: "failed",
                        successCount: 0,
                        failCount: 1,
                        error: i18n.t("imageWorkbench.canceled", { defaultValue: "已取消生成" }),
                    });
                }
                return;
            }
            const errorMessage = error instanceof Error ? error.message : i18n.t("workbench.generationFailed");
            set((curr) => ({
                results: updateResultById(curr.results, slotId, { status: "failed", error: errorMessage }),
            }));
            if (agentTaskId) {
                useWorkbenchAgentStore.getState().updateTask(agentTaskId, {
                    status: "failed",
                    successCount: 0,
                    failCount: 1,
                    error: errorMessage,
                });
            }
            await saveLog({ ...log, status: "failed", durationMs: Math.max(0, Date.now() - log.createdAt), error: errorMessage }, false);
            notify("error", errorMessage);
        } finally {
            activePollLogIds.delete(log.id);
            if (slotControllers.get(slotId) === controller) {
                slotControllers.delete(slotId);
            }
            set({ running: slotControllers.size > 0 });
        }
    };

    const resumePendingLogs = (items: VideoGenerationLog[]) => {
        for (const log of items) {
            if (log.status !== "pending" || !log.task || activePollLogIds.has(log.id)) continue;
            const slotId = log.id;
            const controller = new AbortController();
            slotControllers.set(slotId, controller);
            set((state) => {
                const exists = state.results.some((item) => item.id === slotId || item.logId === log.id);
                return {
                    running: true,
                    results: exists
                        ? state.results
                        : [{ id: slotId, logId: log.id, status: "pending", startedAt: log.createdAt || Date.now() }, ...state.results],
                };
            });
            void pollTaskForSlot(slotId, log, controller);
        }
    };

    const executeSlot = async (slotId: string, snapshot: VideoRequestSnapshot, agentTaskId?: string) => {
        const controller = new AbortController();
        slotControllers.set(slotId, controller);
        slotSnapshots.set(slotId, snapshot);
        const startedAt = Date.now();
        set((state) => {
            const exists = state.results.some((item) => item.id === slotId);
            const nextResults = exists
                ? updateResultById(state.results, slotId, { status: "pending", error: undefined, video: undefined, startedAt })
                : [{ id: slotId, status: "pending" as const, startedAt }, ...state.results];
            const pendingCount = nextResults.filter((item) => item.status === "pending").length;
            return {
                running: true,
                results: nextResults.slice(0, Math.max(24, pendingCount + 12)),
            };
        });
        if (agentTaskId) {
            useWorkbenchAgentStore.getState().updateTask(agentTaskId, { status: "running", error: undefined });
        }

        const batchStartedAt = performance.now();
        try {
            const promptWithLabels = withImageReferenceLabels(snapshot.text, snapshot.references);
            const task = await createVideoGenerationTask(snapshot.config, promptWithLabels, snapshot.references, [], [], {
                signal: controller.signal,
            });
            if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
            const log = buildLog({
                prompt: snapshot.text,
                model: snapshot.model,
                config: snapshot.config,
                references: snapshot.references,
                durationMs: 0,
                status: "pending",
                task,
            });
            set((state) => ({
                results: updateResultById(state.results, slotId, { logId: log.id }),
            }));
            await saveLog(log, false);
            await pollTaskForSlot(slotId, log, controller, snapshot.config, agentTaskId);
        } catch (error) {
            if (slotControllers.get(slotId) === controller) {
                slotControllers.delete(slotId);
            }
            set({ running: slotControllers.size > 0 });
            if (controller.signal.aborted || isAbortError(error)) {
                if (agentTaskId) {
                    useWorkbenchAgentStore.getState().updateTask(agentTaskId, {
                        status: "failed",
                        successCount: 0,
                        failCount: 1,
                        error: i18n.t("imageWorkbench.canceled", { defaultValue: "已取消生成" }),
                    });
                }
                return;
            }
            const errorMessage = error instanceof Error ? error.message : i18n.t("workbench.generationFailed");
            set((state) => ({
                results: updateResultById(state.results, slotId, { status: "failed", error: errorMessage }),
            }));
            if (agentTaskId) {
                useWorkbenchAgentStore.getState().updateTask(agentTaskId, {
                    status: "failed",
                    successCount: 0,
                    failCount: 1,
                    error: errorMessage,
                });
            }
            await saveLog(
                buildLog({
                    prompt: snapshot.text,
                    model: snapshot.model,
                    config: snapshot.config,
                    references: snapshot.references,
                    durationMs: performance.now() - batchStartedAt,
                    status: "failed",
                    error: errorMessage,
                }),
                false,
            );
            notify("error", errorMessage);
        }
    };

    return {
        ownerUserId: undefined,
        prompt: "",
        references: [],
        results: [],
        logs: [],
        running: false,
        uploadingReferences: 0,
        priceRules: [],

        syncUserScope: (userId) => {
            const prev = get().ownerUserId;
            if (prev === userId) return;
            if (prev !== undefined && !get().running) {
                set({ ownerUserId: userId, prompt: "", references: [], results: [], logs: [] });
            } else {
                set({ ownerUserId: userId });
            }
            if (userId) {
                void loadPriceRules().then((rules) => set({ priceRules: rules }));
            } else {
                set({ priceRules: [] });
            }
            void get().refreshLogs(true);
        },

        loadInitial: async () => {
            const authed = Boolean(useUserStore.getState().user);
            const [rules, logs] = await Promise.all([authed ? loadPriceRules() : Promise.resolve([]), readStoredLogs()]);
            set({ priceRules: rules, logs });
            resumePendingLogs(logs);
        },

        refreshLogs: async (resumePending = false) => {
            const logs = await readStoredLogs();
            set({ logs });
            if (resumePending) resumePendingLogs(logs);
            return logs;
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
            if (MAX_VIDEO_REFERENCES - get().references.length < added.length) {
                notify("warning", i18n.t("imageWorkbench.referencesFull", { max: MAX_VIDEO_REFERENCES, defaultValue: `最多添加 ${MAX_VIDEO_REFERENCES} 张参考图` }));
            }
            set((state) => ({
                references: [...state.references, ...added.slice(0, Math.max(0, MAX_VIDEO_REFERENCES - state.references.length))],
            }));
        },

        addReferenceBlobs: async (blobs) => {
            if (!blobs.length) return 0;
            const room = Math.max(0, MAX_VIDEO_REFERENCES - get().references.length - get().uploadingReferences);
            if (room < blobs.length) {
                notify("warning", i18n.t("imageWorkbench.referencesFull", { max: MAX_VIDEO_REFERENCES, defaultValue: `最多添加 ${MAX_VIDEO_REFERENCES} 张参考图` }));
            }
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
                const added = settled
                    .filter((item): item is PromiseFulfilledResult<ReferenceImage> => item.status === "fulfilled")
                    .map((item) => item.value);
                const failed = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
                if (failed) {
                    notify("error", i18n.t("imageWorkbench.referenceUploadFailed", { error: failed.reason instanceof Error ? failed.reason.message : String(failed.reason) }));
                }
                get().pushReferences(added);
                return added.length;
            } finally {
                set((state) => ({ uploadingReferences: Math.max(0, state.uploadingReferences - accepted.length) }));
            }
        },

        addReferenceFromAsset: async (payload) => {
            if (get().references.length + get().uploadingReferences >= MAX_VIDEO_REFERENCES) {
                notify("warning", i18n.t("imageWorkbench.referencesFull", { max: MAX_VIDEO_REFERENCES, defaultValue: `最多添加 ${MAX_VIDEO_REFERENCES} 张参考图` }));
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

        dismissResult: (slotId) => {
            slotSnapshots.delete(slotId);
            set((state) => ({ results: state.results.filter((item) => item.id !== slotId) }));
        },

        deleteLog: (log) => {
            const mediaKeys = log.video?.storageKey ? [log.video.storageKey] : [];
            void Promise.all([deleteStoredMedia(mediaKeys), workbenchLogStore("video").removeItem(log.id)]).then(() => {
                notifyWorkbenchLogChange("video");
                void get().refreshLogs(false);
            });
            set((state) => ({
                logs: state.logs.filter((item) => item.id !== log.id),
                results: state.results.filter((item) => item.logId !== log.id && (!log.video || item.video?.id !== log.video.id)),
            }));
        },

        reuseLogInputs: (log) => {
            const updateConfig = useConfigStore.getState().updateConfig;
            set({ prompt: log.prompt, references: log.references || [] });
            if (log.config.videoModel || log.model) updateConfig("videoModel", log.config.videoModel || log.model);
            if (log.config.size) updateConfig("size", log.config.size);
            if (log.config.vquality) updateConfig("vquality", log.config.vquality);
            if (log.config.videoSeconds) updateConfig("videoSeconds", log.config.videoSeconds);
            if (log.config.videoGenerateAudio) updateConfig("videoGenerateAudio", log.config.videoGenerateAudio);
            if (log.config.videoWatermark) updateConfig("videoWatermark", log.config.videoWatermark);
            notify("success", i18n.t("imageWorkbench.reusedPrompt", { defaultValue: "已填入提示词与参数" }));
        },

        saveResultToAssets: (video, promptText) => {
            useAssetStore.getState().addAsset({
                kind: "video",
                title: i18n.t("videoWorkbench.resultTitle"),
                coverUrl: "",
                tags: [],
                source: i18n.t("videoWorkbench.source"),
                data: {
                    url: video.url,
                    storageKey: video.storageKey,
                    width: video.width,
                    height: video.height,
                    bytes: video.bytes,
                    mimeType: video.mimeType,
                },
                metadata: { source: "video-page", prompt: promptText ?? get().prompt },
            });
            notify("success", i18n.t("common.addedToAssets"));
        },

        generate: async (agentTaskId) => {
            const snapshot = buildRequestSnapshot();
            if (!snapshot) {
                if (agentTaskId) {
                    useWorkbenchAgentStore.getState().updateTask(agentTaskId, { status: "failed", error: i18n.t("videoWorkbench.invalidParams") });
                }
                return;
            }
            const pricing = estimateCurrentVideoPoints(snapshot.config);
            if (pricing.creditsEnabled && pricing.points > 0 && pricing.creditsBalance < pricing.points) {
                const error = i18n.t("workbench.creditsInsufficient", { points: pricing.points, balance: pricing.creditsBalance });
                notify("error", error);
                if (agentTaskId) {
                    useWorkbenchAgentStore.getState().updateTask(agentTaskId, { status: "failed", error });
                }
                return;
            }
            const slotId = nanoid();
            await executeSlot(slotId, snapshot, agentTaskId);
        },

        cancelSlot: (slotId) => {
            const target = get().results.find((item) => item.id === slotId);
            const controller = slotControllers.get(slotId);
            slotControllers.delete(slotId);
            slotSnapshots.delete(slotId);
            controller?.abort();
            set((state) => ({
                results: state.results.filter((item) => item.id !== slotId),
                running: slotControllers.size > 0,
            }));
            if (target?.logId) {
                void workbenchLogStore("video").removeItem(target.logId).then(() => {
                    notifyWorkbenchLogChange("video");
                    void get().refreshLogs(false);
                });
            }
        },

        retryResult: async (slotId) => {
            const snapshot = slotSnapshots.get(slotId) || buildRequestSnapshot();
            if (!snapshot) return;
            const pricing = estimateCurrentVideoPoints(snapshot.config);
            if (pricing.creditsEnabled && pricing.points > 0 && pricing.creditsBalance < pricing.points) {
                notify("error", i18n.t("workbench.creditsInsufficient", { points: pricing.points, balance: pricing.creditsBalance }));
                return;
            }
            await executeSlot(slotId, snapshot);
        },
    };
});

async function readStoredLogs(): Promise<VideoGenerationLog[]> {
    if (typeof window === "undefined") return [];
    try {
        const logs: VideoGenerationLog[] = [];
        await workbenchLogStore("video").iterate<VideoGenerationLog, void>((value) => {
            logs.push(value);
        });
        return (await Promise.all(logs.map(normalizeLog))).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } catch {
        return [];
    }
}

async function normalizeLog(log: Partial<VideoGenerationLog>): Promise<VideoGenerationLog> {
    const video = log.video?.storageKey ? { ...log.video, url: await resolveMediaUrl(log.video.storageKey, log.video.url) } : log.video;
    const references = await Promise.all(
        (log.references || []).map(async (item) => ({
            ...item,
            dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl),
        })),
    );
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || i18n.t("workbench.untitled"),
        prompt: log.prompt || "",
        time: log.time || new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: log.model || config.videoModel || "",
        config,
        references,
        durationMs: log.durationMs || 0,
        size: log.size || config.size || "",
        resolution: normalizeVideoResolutionValue(log.resolution || config.vquality || ""),
        seconds: log.seconds || config.videoSeconds || "",
        status: log.status || "success",
        task: log.task,
        video,
        error: log.error,
    };
}

function serializeLog(log: VideoGenerationLog): VideoGenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        video: log.video?.storageKey ? { ...log.video, url: "" } : log.video,
    };
}

function normalizeLogConfig(log: Partial<VideoGenerationLog>): VideoGenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        videoModel: log.config?.videoModel || log.model || "",
        size: log.config?.size || log.size || "",
        vquality: normalizeVideoResolutionValue(log.config?.vquality || log.resolution || ""),
        videoSeconds: log.config?.videoSeconds || log.seconds || "",
        videoGenerateAudio: log.config?.videoGenerateAudio || "true",
        videoWatermark: log.config?.videoWatermark || "false",
    };
}

function buildLog({
    prompt,
    model,
    config,
    references,
    durationMs,
    status,
    task,
    video,
    error,
}: {
    prompt: string;
    model: string;
    config: AiConfig;
    references: ReferenceImage[];
    durationMs: number;
    status: VideoGenerationLog["status"];
    task?: VideoGenerationTask;
    video?: GeneratedVideo;
    error?: string;
}): VideoGenerationLog {
    const logConfig: VideoGenerationLogConfig = {
        model: config.model,
        videoModel: config.videoModel,
        size: config.size,
        vquality: normalizeVideoResolutionValue(config.vquality),
        videoSeconds: config.videoSeconds,
        videoGenerateAudio: config.videoGenerateAudio,
        videoWatermark: config.videoWatermark,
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
        size: logConfig.size,
        resolution: logConfig.vquality,
        seconds: logConfig.videoSeconds,
        status,
        task,
        video,
        error,
    };
}
