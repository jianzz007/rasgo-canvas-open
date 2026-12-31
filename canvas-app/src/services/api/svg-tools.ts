import axios from "axios";

export type SvgChannelInfo = {
    id: string;
    name: string;
    aliasId: string;
    model: string;
    label: string;
};

export type ToolsCapabilitiesResponse = {
    ok: boolean;
    svgLayering: { available: boolean; channels: SvgChannelInfo[] };
    multiLayerSplit: { available: boolean; channels: SvgChannelInfo[] };
};

export type SvgGroupMeta = {
    index: number;
    id: string | null;
    tag: string;
    visible: boolean;
    opacity: string;
    transform: string;
    childCount: number;
    previewText: string;
};

export type SvgTextMeta = {
    textIndex: number;
    id: string | null;
    parentGroupId: string | null;
    text: string;
    x: string;
    y: string;
    fontSize: string;
    fontWeight: string;
    fontFamily: string;
    fill: string;
    opacity: string;
    visible: boolean;
};

export type SvgDocumentMeta = {
    width: number;
    height: number;
    viewBox: string;
    groupCount: number;
    textCount: number;
    imageCount: number;
    groups: SvgGroupMeta[];
    texts: SvgTextMeta[];
};

export type SvgLayeringResult = {
    ok: boolean;
    svgUrl: string;
    svgStorageKey: string;
    svgBytes: number;
    previewDataUrl?: string | null;
    meta: SvgDocumentMeta;
    textNote?: string;
    model?: string;
    providerName?: string;
    error?: string;
};

export type SvgSaveResult = {
    ok: boolean;
    svgUrl: string;
    svgStorageKey: string;
    svgBytes: number;
    meta: SvgDocumentMeta;
    error?: string;
};

export type MultiLayerSplitItem = {
    index: number;
    b64_json?: string;
    mime?: string;
    serverPersisted?: {
        serverNodeId: string;
        serverUrl: string;
        width: number;
        height: number;
        bytes: number;
        mimeType: string;
    };
};

export type MultiLayerSplitResult = {
    ok: boolean;
    fallback?: boolean;
    error?: string;
    requestedCount?: number;
    returnedCount?: number;
    textNote?: string;
    data?: MultiLayerSplitItem[];
};

function readErrorMessage(error: unknown, fallback: string): string {
    if (axios.isAxiosError(error)) {
        const payload = error.response?.data as { error?: string | { message?: string }; message?: string } | undefined;
        if (typeof payload?.error === "string" && payload.error.trim()) return payload.error;
        if (payload?.error && typeof payload.error === "object" && typeof payload.error.message === "string") {
            return payload.error.message;
        }
        if (typeof payload?.message === "string" && payload.message.trim()) return payload.message;
        return error.message || fallback;
    }
    return error instanceof Error ? error.message : fallback;
}

export async function fetchToolsCapabilities(signal?: AbortSignal): Promise<ToolsCapabilitiesResponse> {
    const res = await axios.get<ToolsCapabilitiesResponse>("/api/v1/tools/capabilities", { signal });
    return res.data;
}

export type SvgLayeringResolution = "1K" | "2K" | "4K" | "8K";

export async function requestSvgLayering(
    params: {
        image?: string;
        prompt?: string;
        model?: string;
        size?: string;
        resolution?: SvgLayeringResolution;
        name?: string;
    },
    signal?: AbortSignal,
): Promise<SvgLayeringResult> {
    try {
        const res = await axios.post<SvgLayeringResult>("/api/v1/tools/svg-layering", params, {
            signal,
            timeout: 360_000,
        });
        if (!res.data?.ok || !res.data.svgUrl) {
            throw new Error(res.data?.error || "矢量生成未返回有效结果");
        }
        return res.data;
    } catch (error) {
        if (axios.isCancel(error)) throw error;
        throw new Error(readErrorMessage(error, "矢量生成失败"));
    }
}

export async function saveEditedSvg(
    params: { svgText: string; name?: string },
    signal?: AbortSignal,
): Promise<SvgSaveResult> {
    try {
        const res = await axios.post<SvgSaveResult>("/api/v1/tools/svg-save", params, {
            signal,
            timeout: 60_000,
        });
        if (!res.data?.ok || !res.data.svgUrl) {
            throw new Error(res.data?.error || "保存 SVG 失败");
        }
        return res.data;
    } catch (error) {
        if (axios.isCancel(error)) throw error;
        throw new Error(readErrorMessage(error, "保存 SVG 失败"));
    }
}

export async function fetchSvgText(svgUrl: string, signal?: AbortSignal): Promise<string> {
    const res = await fetch(svgUrl, { signal, credentials: "include" });
    if (!res.ok) throw new Error(`读取 SVG 失败（HTTP ${res.status}）`);
    return res.text();
}

export async function requestMultiLayerSplit(
    params: {
        image: string;
        count: number;
        layers: Array<{ index: number; name: string; elements?: string[]; description?: string; isBackground?: boolean }>;
        model?: string;
        size?: string;
        resolution?: string;
        persist?: boolean;
    },
    signal?: AbortSignal,
): Promise<MultiLayerSplitResult> {
    try {
        // 智能分层：原生 Gemini 协议 nano-banana-3 渠道（ikun / 官方）单次多图快路径调用本函数；
        // 一次请求返回全部层，超时抬到 15 分钟（覆盖 8K 长耗时），取消由调用方 AbortSignal 中断上游并全额退款。
        const res = await axios.post<MultiLayerSplitResult>("/api/v1/tools/layer-split-multi", params, {
            signal,
            timeout: 900_000,
        });
        return res.data;
    } catch (error) {
        if (axios.isCancel(error)) throw error;
        throw new Error(readErrorMessage(error, "单次多图拆层失败"));
    }
}
