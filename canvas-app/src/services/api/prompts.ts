import localforage from "localforage";
import { localDayKey, shuffleForDay } from "@/lib/daily-shuffle";
import { derivePromptCategory } from "@/lib/prompt-category";
import { isSensitivePromptText } from "@/lib/image-safety";
import { TAG_ZH_MAP } from "@/lib/prompt-tags";

import { runPromptSource, type RawPrompt } from "./prompt-source-runtime";
import { usePromptSourceStore } from "@/stores/use-prompt-source-store";
import i18n from "@/i18n";
import type { PromptSource } from "./prompt-source-presets";

export type Prompt = RawPrompt & {
    sourceId: string;
    category: string;
    githubUrl: string;
};

export const ALL_PROMPTS_OPTION = "all";

export type PromptListResponse = {
    items: Prompt[];
    tags: string[];
    categories: string[];
    total: number;
};

export type PromptSourceStatus = {
    sourceId: string;
    count: number;
    lastSuccessAt: string;
    lastError: string;
};

export type PromptSourceRefreshResult = PromptSourceStatus & {
    sourceName: string;
    success: boolean;
};

export type PromptSourceRefreshSummary = {
    results: PromptSourceRefreshResult[];
    total: number;
    successCount: number;
    failureCount: number;
};

type SourceCache = PromptSourceStatus & {
    items: Prompt[];
    fetchedAt: number;
    signature: string;
    /** 远端文件指纹（HEAD 取得），用于在 TTL 内也能感知数据更新。 */
    etag?: string;
    lastModified?: string;
    contentLength?: string;
};

const cacheTtlMs = 1000 * 60 * 60;
const headRevalidateIntervalMs = 5 * 60 * 1000;
const promptCacheStore = localforage.createInstance({ name: "infinite-canvas", storeName: "prompt_cache" });
const loadingSources = new Map<string, Promise<PromptSourceRefreshResult>>();
const headCheckedAt = new Map<string, number>();
let memoryAllPrompts: { signature: string; items: Prompt[] } | null = null;
let inflightAllPrompts: Promise<Prompt[]> | null = null;
/** 内存缓存版本号：任何后台刷新使缓存失效时 +1；进行中的请求写回前比对，避免用旧数据覆盖新结果。 */
let memoryCacheVersion = 0;

function enabledSourcesSignature(sources: PromptSource[]): string {
    return sources.map((s) => `${s.id}:${sourceSignature(s)}`).join("|");
}

function invalidateMemoryCache() {
    memoryAllPrompts = null;
    memoryCacheVersion += 1;
}

function enabledSources() {
    return usePromptSourceStore.getState().sources.filter((source) => source.enabled);
}

function cacheKey(sourceId: string) {
    return `prompt-source:${sourceId}`;
}

function sourceSignature(source: PromptSource) {
    const value = `${source.name}\n${source.url}\n${source.homepage}`;
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) | 0;
    return `${value.length}:${hash}`;
}

function withSourceMeta(source: PromptSource, items: RawPrompt[]): Prompt[] {
    return items.map((item) => ({
        ...item,
        description: item.description || "",
        referenceImageUrls: Array.isArray(item.referenceImageUrls) ? item.referenceImageUrls : [],
        sourceId: source.id,
        category: source.name,
        githubUrl: item.sourceUrl || source.homepage,
    }));
}

async function readSourceCache(sourceId: string) {
    return promptCacheStore.getItem<SourceCache>(cacheKey(sourceId));
}

/** 远端文件轻量指纹（HEAD）：用于在缓存 TTL 内也判断「内容是否变过」。 */
type RemoteFingerprint = { etag: string; lastModified: string; contentLength: string };

async function headFingerprint(url: string): Promise<RemoteFingerprint | null> {
    try {
        const res = await fetch(url, { method: "HEAD", cache: "no-store" });
        if (!res.ok) return null;
        return {
            etag: res.headers.get("etag") || "",
            lastModified: res.headers.get("last-modified") || "",
            contentLength: res.headers.get("content-length") || "",
        };
    } catch {
        return null;
    }
}

function hasFingerprint(fp?: { etag?: string; lastModified?: string; contentLength?: string } | null) {
    return Boolean(fp && (fp.etag || fp.lastModified || fp.contentLength));
}

/** 新旧指纹是否表明「文件已变」。只在两者都有同类字段时比较，拿不准就当没变。 */
function fingerprintChanged(next: RemoteFingerprint | null, cached: SourceCache) {
    if (!next) return false;
    if (cached.etag && next.etag && cached.etag !== next.etag) return true;
    if (cached.lastModified && next.lastModified && cached.lastModified !== next.lastModified) return true;
    if (cached.contentLength && next.contentLength && cached.contentLength !== next.contentLength) return true;
    return false;
}

async function refreshSourceRecord(source: PromptSource): Promise<PromptSourceRefreshResult> {
    const previous = await readSourceCache(source.id);
    try {
        const items = withSourceMeta(source, await runPromptSource(source));
        const lastSuccessAt = new Date().toISOString();
        const fp = await headFingerprint(source.url);
        const cache: SourceCache = {
            sourceId: source.id,
            items,
            count: items.length,
            fetchedAt: Date.now(),
            lastSuccessAt,
            lastError: "",
            signature: sourceSignature(source),
            etag: fp?.etag || "",
            lastModified: fp?.lastModified || "",
            contentLength: fp?.contentLength || "",
        };
        await promptCacheStore.setItem(cacheKey(source.id), cache);
        invalidateMemoryCache();
        return { sourceId: source.id, sourceName: source.name, count: items.length, lastSuccessAt, lastError: "", success: true };
    } catch (error) {
        const lastError = error instanceof Error ? error.message : String(error);
        const cache: SourceCache = {
            sourceId: source.id,
            items: previous?.items || [],
            count: previous?.items?.length || 0,
            fetchedAt: previous?.fetchedAt || 0,
            lastSuccessAt: previous?.lastSuccessAt || "",
            lastError,
            signature: previous?.signature || sourceSignature(source),
            etag: previous?.etag || "",
            lastModified: previous?.lastModified || "",
            contentLength: previous?.contentLength || "",
        };
        await promptCacheStore.setItem(cacheKey(source.id), cache);
        return { sourceId: source.id, sourceName: source.name, count: cache.count, lastSuccessAt: cache.lastSuccessAt, lastError, success: false };
    }
}

function getOrStartRefresh(source: PromptSource) {
    const current = loadingSources.get(source.id);
    if (current) return current;
    const loading = refreshSourceRecord(source).finally(() => loadingSources.delete(source.id));
    loadingSources.set(source.id, loading);
    return loading;
}

async function getSourcePrompts(source: PromptSource): Promise<Prompt[]> {
    const cached = await readSourceCache(source.id);
    if (cached && Array.isArray(cached.items) && cached.items.length > 0) {
        const signatureChanged = cached.signature !== sourceSignature(source);
        const ttlExpired = Date.now() - cached.fetchedAt >= cacheTtlMs;
        // 真正的 SWR：命中本地缓存立即返回，绝不在首屏阻塞等待任何网络请求（尤其是海外 GitHub HEAD）。
        if (signatureChanged || ttlExpired || !hasFingerprint(cached)) {
            void getOrStartRefresh(source).catch(() => undefined);
        } else {
            const lastChecked = headCheckedAt.get(source.id) || 0;
            if (Date.now() - lastChecked >= headRevalidateIntervalMs) {
                headCheckedAt.set(source.id, Date.now());
                void headFingerprint(source.url)
                    .then((fp) => {
                        if (fp && fingerprintChanged(fp, cached)) {
                            return getOrStartRefresh(source);
                        }
                        return undefined;
                    })
                    .catch(() => undefined);
            }
        }
        return withSourceMeta(source, cached.items);
    }
    const result = await getOrStartRefresh(source);
    if (!result.success) throw new Error(result.lastError);
    return (await readSourceCache(source.id))?.items || [];
}

function interleavePromptGroups(groups: Prompt[][]): Prompt[] {
    const maxLen = groups.reduce((max, group) => Math.max(max, group.length), 0);
    const result: Prompt[] = [];
    for (let i = 0; i < maxLen; i += 1) {
        for (const group of groups) {
            if (i < group.length) result.push(group[i]);
        }
    }
    return result;
}

/**
 * 同步读取内存缓存中的全量提示词（同会话内二次进入首页或提示词库 0ms 返回）。
 */
export function getCachedAllPromptsSync(): Prompt[] | null {
    const sources = enabledSources();
    const sig = `${enabledSourcesSignature(sources)}@@${localDayKey()}`;
    if (memoryAllPrompts && memoryAllPrompts.signature === sig) {
        return memoryAllPrompts.items;
    }
    return null;
}

/**
 * 首页冷启动极速快路径：仅取已命中的本地源或最轻量的同源 JSON（haohaoxue.json ~346KB），
 * 不等 5.2MB meigen.json 和 7 路远端 GitHub 源，让首屏 16 张图在百毫秒内渲染。
 */
export async function getFastLocalPrompts(): Promise<Prompt[]> {
    const mem = getCachedAllPromptsSync();
    if (mem && mem.length > 0) return mem;

    const sources = enabledSources();
    const localSources = sources.filter((s) => s.url.startsWith("/"));
    // 1) 优先读本地已缓存的轻源（不阻塞在 meigen 5MB 或远端源）
    for (const source of localSources) {
        const cached = await readSourceCache(source.id);
        if (cached && cached.items.length > 0) {
            return withSourceMeta(source, cached.items);
        }
    }
    // 2) 冷启动全空：仅拉最轻量的第一个本地源（haohaoxue.json）快速铺首屏
    const fastest = localSources[0] || sources[0];
    if (!fastest) return [];
    try {
        return await getSourcePrompts(fastest);
    } catch {
        return [];
    }
}

export async function getAllPrompts(): Promise<Prompt[]> {
    const sources = enabledSources();
    const dayKey = localDayKey();
    const sig = `${enabledSourcesSignature(sources)}@@${dayKey}`;
    if (memoryAllPrompts && memoryAllPrompts.signature === sig) {
        return memoryAllPrompts.items;
    }
    if (inflightAllPrompts) return inflightAllPrompts;

    const versionAtStart = memoryCacheVersion;
    const req = Promise.all(
        sources.map(async (source) => {
            try {
                return await getSourcePrompts(source);
            } catch {
                return [];
            }
        }),
    )
        .then((settled) => {
            const merged = shuffleForDay(interleavePromptGroups(settled), dayKey);
            // 若期间有后台刷新完成（版本号变了），这次是旧数据，丢弃写回，避免本会话一直读旧缓存
            if (merged.length > 0 && versionAtStart === memoryCacheVersion) {
                memoryAllPrompts = { signature: sig, items: merged };
            }
            return merged;
        })
        .finally(() => {
            if (inflightAllPrompts === req) inflightAllPrompts = null;
        });

    inflightAllPrompts = req;
    return req;
}

export interface FetchPromptsOptions {
    keyword?: string;
    tag?: string[];
    category?: string;
    derivedCategory?: string;
    hideSensitive?: boolean;
    page?: number;
    pageSize?: number;
}

export async function fetchPrompts({
    keyword = "",
    tag = [],
    category = ALL_PROMPTS_OPTION,
    derivedCategory,
    hideSensitive = false,
    page = 1,
    pageSize = 20,
}: FetchPromptsOptions = {}) {
    const items = await getAllPrompts();
    const normalizedKeyword = keyword.trim().toLowerCase();
    const normalizedPage = Math.max(1, page);
    const normalizedPageSize = Math.max(1, Math.min(100, pageSize));
    const withoutTagFilter = filterPrompts(items, { keyword: normalizedKeyword, category, tags: [] });
    const filtered = filterPrompts(items, {
        keyword: normalizedKeyword,
        category,
        tags: tag,
        derivedCategory,
        hideSensitive,
    });
    const categories = enabledSources().map((source) => source.name);

    return {
        items: filtered.slice((normalizedPage - 1) * normalizedPageSize, normalizedPage * normalizedPageSize),
        tags: collectTags(withoutTagFilter),
        categories,
        total: filtered.length,
    };
}

export async function fetchSourcePrompts(sourceId: string): Promise<Prompt[]> {
    const source = usePromptSourceStore.getState().sources.find((item) => item.id === sourceId);
    if (!source) throw new Error(i18n.t("prompts.sourceMissing"));
    return getSourcePrompts(source);
}

export async function refreshSource(sourceId: string): Promise<PromptSourceRefreshResult> {
    const source = usePromptSourceStore.getState().sources.find((item) => item.id === sourceId);
    if (!source) throw new Error(i18n.t("prompts.sourceMissing"));
    const result = await getOrStartRefresh(source);
    if (!result.success) throw new Error(result.lastError);
    return result;
}

export async function refreshAllSources(): Promise<PromptSourceRefreshSummary> {
    const results = await Promise.all(enabledSources().map(getOrStartRefresh));
    return summarizeRefresh(results);
}

export async function refreshDueSources(maxAgeMs: number): Promise<PromptSourceRefreshSummary> {
    const sources = await Promise.all(
        enabledSources().map(async (source) => {
            const cached = await readSourceCache(source.id);
            const lastSuccess = cached?.lastSuccessAt ? new Date(cached.lastSuccessAt).getTime() : 0;
            return !lastSuccess || Boolean(cached?.lastError) || Date.now() - lastSuccess >= maxAgeMs || cached?.signature !== sourceSignature(source) ? source : null;
        }),
    );
    const results = await Promise.all(sources.filter((source): source is PromptSource => Boolean(source)).map(getOrStartRefresh));
    return summarizeRefresh(results);
}

export async function fetchPromptSourceStatuses(): Promise<Record<string, PromptSourceStatus>> {
    const entries = await Promise.all(
        usePromptSourceStore.getState().sources.map(async (source) => {
            const cache = await readSourceCache(source.id);
            return [source.id, { sourceId: source.id, count: cache?.items?.length || 0, lastSuccessAt: cache?.lastSuccessAt || "", lastError: cache?.lastError || "" }] as const;
        }),
    );
    return Object.fromEntries(entries);
}

function summarizeRefresh(results: PromptSourceRefreshResult[]): PromptSourceRefreshSummary {
    return {
        results,
        total: results.reduce((total, item) => total + item.count, 0),
        successCount: results.filter((item) => item.success).length,
        failureCount: results.filter((item) => !item.success).length,
    };
}

interface FilterPromptsOptions {
    keyword: string;
    category: string;
    tags: string[];
    derivedCategory?: string;
    hideSensitive?: boolean;
}

function filterPrompts(items: Prompt[], options: FilterPromptsOptions) {
    return items.filter((item) => {
        if (isActiveOption(options.category) && item.category !== options.category) {
            return false;
        }
        if (options.tags.length && !options.tags.some((tag) => item.tags.includes(tag))) {
            return false;
        }
        // 推导分类 + 敏感隐藏在全量库上过滤（2026-11-14：客户端过滤只覆盖已加载分页会导致分类/标签点开空结果的回归）
        if (isActiveOption(options.derivedCategory || "") && derivePromptCategory(item) !== options.derivedCategory) {
            return false;
        }
        if (
            options.hideSensitive &&
            isSensitivePromptText([item.title, item.description || "", (item.tags || []).join(" ")])
        ) {
            return false;
        }
        if (!options.keyword) {
            return true;
        }
        const localizedTags = (item.tags || []).map((tag) => TAG_ZH_MAP[tag.toLowerCase()] || "");
        return [item.title, item.prompt, item.description, item.category, ...item.tags, ...localizedTags]
            .join(" ")
            .toLowerCase()
            .includes(options.keyword);
    });
}

function collectTags(items: Prompt[]) {
    return Array.from(new Set(items.flatMap((item) => item.tags).filter(Boolean)));
}

function isActiveOption(value: string) {
    return value && value !== ALL_PROMPTS_OPTION && value !== "all";
}

export function formatPromptDate(value: string, locale?: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
