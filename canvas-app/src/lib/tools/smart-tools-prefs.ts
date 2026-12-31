import { scopedKey } from "@/lib/storage-scope";

export type SmartToolPrefsKey = "maskEdit" | "layerSplit" | "svgLayering" | "outpaint" | "superResolve" | "matting" | "angle" | "lighting" | "material" | "characterCard" | "storyboard" | "batchTable";

export type SmartToolPrefsMap = {
    maskEdit?: { model?: string; resolution?: string };
    layerSplit?: { model?: string; resolution?: string; count?: number };
    svgLayering?: { model?: string; resolution?: string };
    outpaint?: { model?: string; resolution?: string; quality?: string };
    superResolve?: { model?: string; targetLongEdge?: number };
    matting?: { model?: string };
    angle?: { model?: string; resolution?: string };
    lighting?: { model?: string; resolution?: string };
    material?: { model?: string; resolution?: string; preset?: string; target?: string; depth?: string; background?: string };
    characterCard?: { model?: string; resolution?: string };
    storyboard?: {
        chatModel?: string;
        imageModel?: string;
        imageResolution?: string;
        imageRatio?: string;
        videoModel?: string;
        videoResolution?: string;
        videoRatio?: string;
        videoRefMode?: "fl" | "ref";
        videoSeed?: string;
        videoMartialArts?: boolean;
        videoMotionSpeed?: string;
    };
    batchTable?: { model?: string; resolution?: string; size?: string };
};

export type KeyValueStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const PREFS_BASE_KEY = "smart_tools_prefs";
const VALID_RESOLUTIONS = new Set(["auto", "1k", "2k", "4k", "8k"]);
const VALID_QUALITIES = new Set(["auto", "high", "medium", "low"]);

function defaultStorage(): KeyValueStorageLike | null {
    if (typeof window === "undefined") return null;
    try {
        return window.localStorage;
    } catch {
        return null;
    }
}

export function sanitizeResolutionPref(value: unknown): string | undefined {
    const v = typeof value === "string" ? value.trim().toLowerCase() : "";
    return VALID_RESOLUTIONS.has(v) ? v : undefined;
}

export function sanitizeQualityPref(value: unknown): string | undefined {
    const v = typeof value === "string" ? value.trim().toLowerCase() : "";
    return VALID_QUALITIES.has(v) ? v : undefined;
}

export function resolvePreferredImageModel(
    savedModel: string | undefined,
    availableModels: string[],
    fallback: string,
): string {
    const trimmed = typeof savedModel === "string" ? savedModel.trim() : "";
    if (!trimmed) return fallback;
    if (availableModels.length > 0 && !availableModels.includes(trimmed)) {
        return fallback;
    }
    return trimmed;
}

function readAllPrefs(storage: KeyValueStorageLike | null, scope?: string): SmartToolPrefsMap {
    if (!storage) return {};
    try {
        const raw = storage.getItem(scopedKey(PREFS_BASE_KEY, scope));
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        return parsed as SmartToolPrefsMap;
    } catch {
        return {};
    }
}

export function readSmartToolPrefs<K extends SmartToolPrefsKey>(
    toolId: K,
    options?: { storage?: KeyValueStorageLike | null; scope?: string },
): NonNullable<SmartToolPrefsMap[K]> {
    const storage = options?.storage !== undefined ? options.storage : defaultStorage();
    const all = readAllPrefs(storage, options?.scope);
    const entry = all[toolId];
    return (entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {}) as NonNullable<SmartToolPrefsMap[K]>;
}

export function writeSmartToolPrefs<K extends SmartToolPrefsKey>(
    toolId: K,
    patch: Partial<NonNullable<SmartToolPrefsMap[K]>>,
    options?: { storage?: KeyValueStorageLike | null; scope?: string },
): void {
    const storage = options?.storage !== undefined ? options.storage : defaultStorage();
    if (!storage) return;
    try {
        const all = readAllPrefs(storage, options?.scope);
        const current = (all[toolId] && typeof all[toolId] === "object" ? all[toolId] : {}) as Record<string, unknown>;
        const next: Record<string, unknown> = { ...current };
        for (const [key, val] of Object.entries(patch)) {
            if (val === undefined) {
                delete next[key];
            } else {
                next[key] = val;
            }
        }
        all[toolId] = next as SmartToolPrefsMap[K];
        storage.setItem(scopedKey(PREFS_BASE_KEY, options?.scope), JSON.stringify(all));
    } catch {
        /* 忽略存储受限 */
    }
}
