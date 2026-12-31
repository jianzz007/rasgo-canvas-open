import { apiDelete, apiGet, apiPost } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";

export type GenerationHistorySource = "image" | "video" | "tools" | "canvas" | "studio";
export type GenerationHistoryKind = "image" | "video" | "tool";

export type ServerGenerationHistoryItem = {
    id: string;
    source: GenerationHistorySource;
    kind: GenerationHistoryKind;
    title: string;
    prompt: string;
    model: string;
    url: string;
    storageKey?: string;
    mimeType?: string;
    width: number;
    height: number;
    projectId?: string;
    projectTitle?: string;
    createdAt: number;
};

export type GenerationHistoryCounts = {
    all: number;
    image: number;
    video: number;
    tools: number;
    canvas: number;
    studio: number;
};

export type RecordGenerationHistoryInput = {
    source: GenerationHistorySource;
    kind: GenerationHistoryKind;
    title?: string;
    prompt?: string;
    model?: string;
    url: string;
    storageKey?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    projectId?: string;
    projectTitle?: string;
    dedupeKey?: string;
    createdAt?: number;
};

export type GenerationHistoryPage = {
    items: ServerGenerationHistoryItem[];
    counts: GenerationHistoryCounts;
    hasMore: boolean;
    nextBefore: number | null;
    nextBeforeId: string | null;
};

/**
 * 异步非阻塞记录生成流水：
 * - 未登录访客直接跳过，绝不发 401；
 * - data: URI 超大内联串直接跳过，绝不撑大数据库；
 * - 任何网络异常静默吞掉，绝不影响生图/生视频/开画布主流程。
 */
export function recordGenerationHistory(input: RecordGenerationHistoryInput): void {
    try {
        if (!useUserStore.getState().user) return;
        const url = (input.url || "").trim();
        if (!url || url.startsWith("data:")) return;
        void apiPost("/api/generation-history", input).catch(() => {});
    } catch {
        // 静默忽略
    }
}

export async function fetchGenerationHistory(params: {
    source?: GenerationHistorySource;
    kind?: GenerationHistoryKind;
    q?: string;
    limit?: number;
    before?: number;
    beforeId?: string;
}): Promise<GenerationHistoryPage> {
    return apiGet<GenerationHistoryPage>("/api/generation-history", {
        ...(params.source ? { source: params.source } : {}),
        ...(params.kind ? { kind: params.kind } : {}),
        ...(params.q ? { q: params.q } : {}),
        limit: params.limit ?? 60,
        ...(params.before ? { before: params.before } : {}),
        ...(params.beforeId ? { beforeId: params.beforeId } : {}),
    });
}

export async function deleteGenerationHistoryItem(id: string): Promise<boolean> {
    const res = await apiDelete<{ deleted?: boolean }>(`/api/generation-history/${encodeURIComponent(id)}`);
    return Boolean(res?.deleted);
}
