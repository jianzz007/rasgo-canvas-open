import type { CanvasAgentOp } from "@/lib/canvas/canvas-agent-ops";

export interface AspectSourceNodeLike {
    id: string;
    type?: string;
    title?: string;
    size?: { width?: number; height?: number };
    metadata?: {
        naturalWidth?: number;
        naturalHeight?: number;
        size?: string;
        vquality?: string;
        seconds?: string | number;
        model?: string;
        [key: string]: unknown;
    };
}

export interface AspectConnectionLike {
    fromNodeId: string;
    toNodeId: string;
}

export interface InheritedAspectResult {
    size: string;
    orientationLabel: "竖版" | "横版" | "方形";
    sourceNodeId: string;
    sourceTitle?: string;
}

export interface VideoConfirmOverrides {
    /** 仅本次生效的视频模型覆盖（不改动全局 Agent 默认视频模型） */
    model?: string;
    size?: string;
    vquality?: string;
    seconds?: string;
}

export interface VideoConfirmRefCounts {
    imageCount: number;
    videoCount: number;
    audioCount: number;
}

export interface VideoConfirmParams {
    size: string;
    vquality: string;
    seconds: string;
    model?: string;
    inheritedFromTitle?: string;
    inheritedOrientation?: string;
}

const IMAGE_ASPECT_RATIOS: Array<{ label: string; ratio: number }> = [
    { label: "1:1", ratio: 1 },
    { label: "3:4", ratio: 3 / 4 },
    { label: "4:3", ratio: 4 / 3 },
    { label: "9:16", ratio: 9 / 16 },
    { label: "16:9", ratio: 16 / 9 },
    { label: "2:3", ratio: 2 / 3 },
    { label: "3:2", ratio: 3 / 2 },
    { label: "4:5", ratio: 4 / 5 },
    { label: "5:4", ratio: 5 / 4 },
    { label: "21:9", ratio: 21 / 9 },
];

/** 从 `"9:16"` 或 `"1024x1536"` 解析出宽高比数值。 */
export function parseAspectRatioString(raw?: unknown): number | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === "auto") return undefined;
    const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/);
    if (!match) return undefined;
    const w = Number(match[1]);
    const h = Number(match[2]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
    return w / h;
}

export function describeOrientation(ratio: number): "竖版" | "横版" | "方形" {
    if (ratio < 0.88) return "竖版";
    if (ratio > 1.15) return "横版";
    return "方形";
}

/**
 * 将宽高映射为标准画幅比例字符串：
 * - video 模式收敛到全视频模型通用的 `9:16` / `1:1` / `16:9`（防止竖版海报 2:3 / 3:4 落回默认横版 16:9）。
 * - image 模式匹配最接近的常见生图比例。
 */
export function inferAspectRatioFromDimensions(
    width?: number,
    height?: number,
    mode: "video" | "image" = "video",
): { size: string; orientationLabel: "竖版" | "横版" | "方形" } | null {
    if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null;
    }
    const ratio = width / height;
    const orientationLabel = describeOrientation(ratio);
    if (mode === "video") {
        if (ratio < 0.88) return { size: "9:16", orientationLabel };
        if (ratio > 1.15) return { size: "16:9", orientationLabel };
        return { size: "1:1", orientationLabel };
    }
    let best = IMAGE_ASPECT_RATIOS[0];
    let bestDiff = Math.abs(Math.log(ratio / best.ratio));
    for (let i = 1; i < IMAGE_ASPECT_RATIOS.length; i += 1) {
        const candidate = IMAGE_ASPECT_RATIOS[i];
        const diff = Math.abs(Math.log(ratio / candidate.ratio));
        if (diff < bestDiff) {
            best = candidate;
            bestDiff = diff;
        }
    }
    return { size: best.label, orientationLabel };
}

function resolveNodeDimensions(node: AspectSourceNodeLike): { width: number; height: number } | null {
    const nw = Number(node.metadata?.naturalWidth || 0);
    const nh = Number(node.metadata?.naturalHeight || 0);
    if (Number.isFinite(nw) && Number.isFinite(nh) && nw > 0 && nh > 0) {
        return { width: nw, height: nh };
    }
    const parsedRatio = parseAspectRatioString(node.metadata?.size);
    if (parsedRatio) {
        return { width: parsedRatio * 1000, height: 1000 };
    }
    const sw = Number(node.size?.width || 0);
    const sh = Number(node.size?.height || 0);
    if (Number.isFinite(sw) && Number.isFinite(sh) && sw > 0 && sh > 0) {
        return { width: sw, height: sh };
    }
    return null;
}

/**
 * 解析目标生成节点的上游连线参考图，自动继承其画幅比例。
 * 同时检查已有画布连线（existingConnections）与本批次 connect_nodes 操作。
 */
export function resolveInheritedAspectRatio(params: {
    targetNodeId: string;
    targetType: "video" | "image";
    existingNodes: readonly AspectSourceNodeLike[];
    existingConnections: readonly AspectConnectionLike[];
    batchOps?: readonly CanvasAgentOp[];
}): InheritedAspectResult | null {
    const { targetNodeId, targetType, existingNodes, existingConnections, batchOps = [] } = params;
    if (!targetNodeId) return null;

    const upstreamIds: string[] = [];
    const seen = new Set<string>();
    const pushUpstream = (fromId?: string) => {
        if (!fromId || fromId === targetNodeId || seen.has(fromId)) return;
        seen.add(fromId);
        upstreamIds.push(fromId);
    };

    for (const op of batchOps) {
        if (op.type === "connect_nodes" && op.toNodeId === targetNodeId) {
            pushUpstream(op.fromNodeId);
        }
    }
    for (const conn of existingConnections) {
        if (conn.toNodeId === targetNodeId) {
            pushUpstream(conn.fromNodeId);
        }
    }
    if (!upstreamIds.length) return null;

    const nodeMap = new Map<string, AspectSourceNodeLike>();
    for (const node of existingNodes) {
        nodeMap.set(node.id, node);
    }
    for (const op of batchOps) {
        if (op.type === "add_node" && op.id) {
            nodeMap.set(op.id, {
                id: op.id,
                type: op.nodeType,
                title: op.title,
                size: op.width && op.height ? { width: op.width, height: op.height } : undefined,
                metadata: op.metadata as AspectSourceNodeLike["metadata"],
            });
        }
    }

    // 优先选带真实分辨率的图片节点，其次视频节点。
    const candidates = upstreamIds
        .map((id) => nodeMap.get(id))
        .filter((node): node is AspectSourceNodeLike => Boolean(node))
        .sort((a, b) => {
            const score = (n: AspectSourceNodeLike) => (n.type === "image" ? 2 : n.type === "video" ? 1 : 0);
            return score(b) - score(a);
        });

    for (const source of candidates) {
        if (source.type && source.type !== "image" && source.type !== "video") continue;
        const dims = resolveNodeDimensions(source);
        if (!dims) continue;
        const inferred = inferAspectRatioFromDimensions(dims.width, dims.height, targetType);
        if (!inferred) continue;
        return {
            size: inferred.size,
            orientationLabel: inferred.orientationLabel,
            sourceNodeId: source.id,
            sourceTitle: source.title,
        };
    }
    return null;
}

function normalizeSeconds(raw: unknown): string {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return String(Math.round(raw));
    if (typeof raw === "string") {
        const m = raw.trim().match(/^(\d+)/);
        if (m) return m[1];
    }
    return "5";
}

function normalizeVQuality(raw: unknown): string {
    if (typeof raw === "string" && raw.trim()) {
        const low = raw.trim().toLowerCase();
        if (low === "540p" || low === "720p" || low === "1080p") return low;
    }
    return "720p";
}

function normalizeVideoSize(raw: unknown): string {
    if (typeof raw === "string" && raw.trim() && raw.trim().toLowerCase() !== "auto") {
        return raw.trim();
    }
    return "16:9";
}

/**
 * 从待确认工具入参（apply_ops / call_node_tool）提取当前视频生成参数，供确认卡片直接展示与微调。
 */
export function extractVideoConfirmParams(
    toolName: string,
    input: Record<string, unknown> | undefined,
    snapshotNodes?: readonly AspectSourceNodeLike[],
): VideoConfirmParams {
    let size: unknown;
    let vquality: unknown;
    let seconds: unknown;
    let model: unknown;
    let inheritedFromTitle: string | undefined;
    let inheritedOrientation: string | undefined;

    if (toolName === "apply_ops" && Array.isArray(input?.ops)) {
        const ops = input.ops as CanvasAgentOp[];
        const videoAdd = ops.find((op): op is Extract<CanvasAgentOp, { type: "add_node" }> => op.type === "add_node" && op.nodeType === "video");
        const videoRun = ops.find((op): op is Extract<CanvasAgentOp, { type: "run_generation" }> => op.type === "run_generation" && op.mode === "video");
        const targetId = videoAdd?.id || videoRun?.nodeId;
        const videoUpdate = targetId
            ? ops.find((op): op is Extract<CanvasAgentOp, { type: "update_node" }> => op.type === "update_node" && op.id === targetId)
            : undefined;
        const existingNode = targetId && snapshotNodes ? snapshotNodes.find((n) => n.id === targetId) : undefined;
        const merged = {
            ...(existingNode?.metadata || {}),
            ...((videoAdd?.metadata || {}) as Record<string, unknown>),
            ...((videoUpdate?.metadata || {}) as Record<string, unknown>),
        } as Record<string, unknown>;
        size = merged.size;
        vquality = merged.vquality;
        seconds = merged.seconds;
        model = merged.model;
        if (typeof merged._agentInheritedAspectTitle === "string") inheritedFromTitle = merged._agentInheritedAspectTitle;
        if (typeof merged._agentInheritedAspectOrientation === "string") inheritedOrientation = merged._agentInheritedAspectOrientation;
    } else if (toolName === "call_node_tool") {
        const nodeId = typeof input?.nodeId === "string" ? input.nodeId : "";
        const existingNode = nodeId && snapshotNodes ? snapshotNodes.find((n) => n.id === nodeId) : undefined;
        const args = (input?.args && typeof input.args === "object" ? input.args : {}) as Record<string, unknown>;
        const meta = (existingNode?.metadata || {}) as Record<string, unknown>;
        size = args.size ?? meta.size;
        vquality = args.vquality ?? meta.vquality;
        seconds = args.seconds ?? meta.seconds;
        model = args.model ?? meta.model;
        if (typeof args._agentInheritedAspectTitle === "string") inheritedFromTitle = args._agentInheritedAspectTitle;
        if (typeof args._agentInheritedAspectOrientation === "string") inheritedOrientation = args._agentInheritedAspectOrientation;
    }

    return {
        size: normalizeVideoSize(size),
        vquality: normalizeVQuality(vquality),
        seconds: normalizeSeconds(seconds),
        ...(typeof model === "string" && model.trim() ? { model: model.trim() } : {}),
        ...(inheritedFromTitle ? { inheritedFromTitle } : {}),
        ...(inheritedOrientation ? { inheritedOrientation } : {}),
    };
}

/**
 * 统计待确认视频生成节点的上游参考素材数量（图片/视频/音频），供确认卡切换模型时做兼容性提示。
 * 同时兼顾画布已有连线与本批次 `connect_nodes` / `add_node`。
 */
export function extractVideoConfirmRefCounts(
    toolName: string,
    input: Record<string, unknown> | undefined,
    snapshotNodes?: readonly AspectSourceNodeLike[],
    snapshotConnections?: readonly AspectConnectionLike[],
): VideoConfirmRefCounts {
    let targetNodeId = "";
    const batchOps: CanvasAgentOp[] = toolName === "apply_ops" && Array.isArray(input?.ops) ? (input.ops as CanvasAgentOp[]) : [];
    if (toolName === "apply_ops") {
        const videoAdd = batchOps.find((op): op is Extract<CanvasAgentOp, { type: "add_node" }> => op.type === "add_node" && op.nodeType === "video");
        const videoRun = batchOps.find((op): op is Extract<CanvasAgentOp, { type: "run_generation" }> => op.type === "run_generation" && op.mode === "video");
        targetNodeId = videoAdd?.id || videoRun?.nodeId || "";
    } else if (toolName === "call_node_tool") {
        targetNodeId = typeof input?.nodeId === "string" ? input.nodeId : "";
    }
    if (!targetNodeId) return { imageCount: 0, videoCount: 0, audioCount: 0 };

    const upstreamIds = new Set<string>();
    for (const op of batchOps) {
        if (op.type === "connect_nodes" && op.toNodeId === targetNodeId && op.fromNodeId && op.fromNodeId !== targetNodeId) {
            upstreamIds.add(op.fromNodeId);
        }
    }
    for (const conn of snapshotConnections || []) {
        if (conn.toNodeId === targetNodeId && conn.fromNodeId && conn.fromNodeId !== targetNodeId) {
            upstreamIds.add(conn.fromNodeId);
        }
    }
    if (!upstreamIds.size) return { imageCount: 0, videoCount: 0, audioCount: 0 };

    const nodeTypes = new Map<string, string>();
    for (const node of snapshotNodes || []) {
        if (node.id && node.type) nodeTypes.set(node.id, String(node.type));
    }
    for (const op of batchOps) {
        if (op.type === "add_node" && op.id && op.nodeType) nodeTypes.set(op.id, String(op.nodeType));
    }

    let imageCount = 0;
    let videoCount = 0;
    let audioCount = 0;
    for (const id of upstreamIds) {
        const type = nodeTypes.get(id);
        if (type === "image") imageCount += 1;
        else if (type === "video") videoCount += 1;
        else if (type === "audio") audioCount += 1;
    }
    return { imageCount, videoCount, audioCount };
}

/**
 * 将用户在视频确认卡片上修改的模型/画幅/清晰度/时长回写到待执行的工具入参中（就地更新，保持 confirmTool 返回 boolean 契约不变）。
 * 模型覆盖仅作用于本次执行（不改动全局 Agent 默认模型）。
 */
export function applyVideoConfirmOverrides(
    toolName: string,
    input: Record<string, unknown> | undefined,
    overrides: VideoConfirmOverrides | undefined,
): void {
    if (!input || !overrides) return;
    const patch: Record<string, unknown> = {};
    const nextModel = typeof overrides.model === "string" ? overrides.model.trim() : "";
    if (nextModel) {
        patch.model = nextModel;
        patch.modelExplicit = true;
    }
    if (overrides.size && overrides.size.trim()) patch.size = overrides.size.trim();
    if (overrides.vquality && overrides.vquality.trim()) patch.vquality = overrides.vquality.trim().toLowerCase();
    if (overrides.seconds && overrides.seconds.trim()) patch.seconds = normalizeSeconds(overrides.seconds);
    if (!Object.keys(patch).length) return;

    if (toolName === "apply_ops" && Array.isArray(input.ops)) {
        const ops = input.ops as CanvasAgentOp[];
        const applyOpsPatch: Record<string, unknown> = nextModel ? { ...patch, _agentVideoModelOverride: nextModel } : patch;
        let touched = false;
        const patchedNodeIds = new Set<string>();
        for (const op of ops) {
            if (op.type === "add_node" && op.nodeType === "video") {
                const md = { ...((op.metadata || {}) as Record<string, unknown>), ...applyOpsPatch };
                delete md._agentInheritedAspectTitle;
                delete md._agentInheritedAspectOrientation;
                op.metadata = md as typeof op.metadata;
                if (op.id) patchedNodeIds.add(op.id);
                touched = true;
            }
        }
        // 若批次针对已有视频节点触发 run_generation，补一条 update_node 放在 run_generation 之前。
        for (let i = 0; i < ops.length; i += 1) {
            const op = ops[i];
            if (op.type === "run_generation" && op.mode === "video" && op.nodeId && !patchedNodeIds.has(op.nodeId)) {
                const existingUpdate = ops.find((item): item is Extract<CanvasAgentOp, { type: "update_node" }> => item.type === "update_node" && item.id === op.nodeId);
                if (existingUpdate) {
                    existingUpdate.metadata = { ...((existingUpdate.metadata || {}) as Record<string, unknown>), ...applyOpsPatch } as typeof existingUpdate.metadata;
                } else {
                    ops.splice(i, 0, { type: "update_node", id: op.nodeId, metadata: applyOpsPatch as Extract<CanvasAgentOp, { type: "update_node" }>["metadata"] });
                    i += 1;
                }
                patchedNodeIds.add(op.nodeId);
                touched = true;
            }
        }
        if (!touched) {
            for (const op of ops) {
                if (op.type === "update_node") {
                    op.metadata = { ...((op.metadata || {}) as Record<string, unknown>), ...applyOpsPatch } as typeof op.metadata;
                }
            }
        }
        return;
    }

    if (toolName === "call_node_tool") {
        const args = (input.args && typeof input.args === "object" && !Array.isArray(input.args)
            ? (input.args as Record<string, unknown>)
            : {}) as Record<string, unknown>;
        const toolPatch: Record<string, unknown> = { ...patch };
        delete toolPatch.modelExplicit;
        args.__videoOverrides = { ...((args.__videoOverrides as Record<string, unknown> | undefined) || {}), ...toolPatch };
        input.args = args;
    }
}
