import i18n from "@/i18n";
import type { PromptSource } from "./prompt-source-presets";

export type RawPrompt = {
    id: string;
    title: string;
    prompt: string;
    description: string;
    coverUrl: string;
    referenceImageUrls: string[];
    tags: string[];
    preview: string;
    createdAt: string;
    updatedAt: string;
    author?: string;
    sourceUrl?: string;
    videoUrl?: string;
    imageMode?: string;
    imageModel?: string;
    imageSize?: string;
    imageCount?: number;
};

type RunOptions = { signal?: AbortSignal };

async function fetchSource(source: PromptSource, options?: RunOptions) {
    const response = await fetch(source.url, { cache: "no-store", signal: options?.signal });
    if (!response.ok) throw new Error(i18n.t("config.promptSources.runtime.requestFailed", { status: response.status }));
    return response.json();
}

export async function runPromptSource(source: PromptSource, options?: RunOptions): Promise<RawPrompt[]> {
    if (!source.url.trim()) throw new Error(i18n.t("config.promptSources.runtime.urlRequired"));
    let data: unknown;
    try {
        data = await fetchSource(source, options);
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        throw new Error(i18n.t("config.promptSources.runtime.fetchFailed", { name: source.name, error: error instanceof Error ? error.message : String(error) }));
    }

    const items = parseJsonSource(data, source);
    if (source.builtIn && !items.length) throw new Error(i18n.t("config.promptSources.runtime.noPrompts", { name: source.name }));
    return items;
}

function parseJsonSource(data: unknown, source: PromptSource) {
    const values = extractRootItems(data);
    if (!values) throw new Error(i18n.t("config.promptSources.runtime.invalidRoot", { name: source.name }));
    return normalizeItems(values, source);
}

// 第三方提示词库常见根节点是对象（如 { totalCases, cases: [...] }），这里按优先级探测数组字段，
// 兜底再扫描对象里第一个"看起来像提示词"的数组，避免用户手动转换格式。
const ROOT_ARRAY_KEYS = ["cases", "items", "prompts", "list", "data", "results", "records"];

function extractRootItems(data: unknown): unknown[] | null {
    if (Array.isArray(data)) return data;
    const record = asRecord(data);
    for (const key of ROOT_ARRAY_KEYS) {
        if (Array.isArray(record[key])) return record[key] as unknown[];
    }
    for (const value of Object.values(record)) {
        if (!Array.isArray(value)) continue;
        if (value.some((item) => pickText(asRecord(item), PROMPT_KEYS) && pickText(asRecord(item), TITLE_KEYS))) return value;
    }
    return null;
}

const TITLE_KEYS = ["title", "name", "promptTitle", "caseTitle"];
const PROMPT_KEYS = ["prompt", "promptText", "promptContent", "content", "text", "promptPreview"];
const COVER_KEYS = ["coverUrl", "cover", "imageUrl", "image", "thumbnail", "thumbUrl", "previewImage"];
const SOURCE_URL_KEYS = ["sourceUrl", "githubUrl", "url", "link", "originUrl"];
const AUTHOR_KEYS = ["author", "sourceLabel", "creator", "userName"];
const REFERENCE_KEYS = ["referenceImageUrls", "referenceImages", "refImages", "refImageUrls"];
// tags 之外的补充维度（分类/风格/场景），仅在源数据里存在时并入标签。
const EXTRA_TAG_KEYS = ["category", "styles", "scenes", "categories", "style", "scene"];

function normalizeItems(values: unknown[], source: PromptSource) {
    const seen = new Set<string>();
    const items: RawPrompt[] = [];
    values.forEach((value, index) => {
        const record = asRecord(value);
        const title = pickText(record, TITLE_KEYS).trim();
        const prompt = pickText(record, PROMPT_KEYS).trim();
        if (!title || !prompt) return;
        const id = stringValue(record.id).trim() || `${source.id}-${leftPad(index + 1)}`;
        if (seen.has(id)) return;
        seen.add(id);
        const referenceImageUrls = pickStringArray(record, REFERENCE_KEYS).map((url) => absoluteUrl(source.url, url));
        const coverUrl = absoluteUrl(source.url, pickText(record, COVER_KEYS)) || referenceImageUrls[0] || "";
        const sourceUrl = absoluteUrl(source.url, pickText(record, SOURCE_URL_KEYS));
        items.push({
            id,
            title,
            prompt,
            description: stringValue(record.description),
            coverUrl,
            referenceImageUrls,
            tags: collectTags(record),
            preview: stringValue(record.preview),
            createdAt: stringValue(record.createdAt),
            updatedAt: stringValue(record.updatedAt),
            author: optionalString(pickText(record, AUTHOR_KEYS)),
            sourceUrl: sourceUrl || undefined,
            videoUrl: optionalString(absoluteUrl(source.url, stringValue(record.videoUrl))),
            imageMode: optionalString(record.imageMode),
            imageModel: optionalString(record.imageModel) ?? optionalString(record.model),
            imageSize: optionalString(record.imageSize),
            imageCount: optionalNumber(record.imageCount),
        });
    });
    return items;
}

function collectTags(record: Record<string, unknown>) {
    const result: string[] = [];
    for (const key of ["tags", ...EXTRA_TAG_KEYS]) {
        for (const value of asArray(record[key])) {
            const text = stringValue(value).trim();
            if (text && !result.includes(text)) result.push(text);
        }
    }
    return result;
}

// 分类/风格字段既可能是数组也可能是单个字符串（如 "category": "Brand & Logos"），统一成数组处理。
function asArray(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    return stringValue(value).trim() ? [value] : [];
}

function pickText(record: Record<string, unknown>, keys: string[]) {
    for (const key of keys) {
        const value = stringValue(record[key]).trim();
        if (value) return value;
    }
    return "";
}

function pickStringArray(record: Record<string, unknown>, keys: string[]) {
    for (const key of keys) {
        const value = stringArray(record[key]);
        if (value.length) return value;
    }
    return [];
}

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown) {
    return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function stringArray(value: unknown) {
    return Array.isArray(value) ? value.map(stringValue).map((item) => item.trim()).filter(Boolean) : [];
}

function optionalString(value: unknown) {
    const result = stringValue(value).trim();
    return result || undefined;
}

function optionalNumber(value: unknown) {
    const result = Number(value);
    return Number.isFinite(result) && result > 0 ? result : undefined;
}

function absoluteUrl(baseUrl: string, path: string) {
    if (!path) return "";
    try {
        return new URL(path, baseUrl).toString();
    } catch {
        return path;
    }
}

function leftPad(value: number) {
    return String(value).padStart(4, "0");
}
