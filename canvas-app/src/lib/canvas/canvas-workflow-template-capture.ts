import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeTypeId } from "@/types/canvas";
import type { WorkflowCategory, WorkflowTemplateChain, WorkflowTemplateStep, WorkflowTemplateStepType } from "@/types/workflow-template";

const NODE_TYPE_TO_STEP: Partial<Record<CanvasNodeTypeId, WorkflowTemplateStepType>> = {
    [CanvasNodeType.Image]: "image",
    [CanvasNodeType.Video]: "video",
    [CanvasNodeType.Audio]: "audio",
    [CanvasNodeType.Text]: "text",
};

export type TemplateCaptureResult = {
    category: WorkflowCategory;
    chain: WorkflowTemplateChain;
};

/**
 * 把画布上选中的节点（含它们两两之间的连线）串成链式模板草稿。
 *
 * 换素材复用编排：
 *   - **素材不进模板**——图片/视频节点只存参数与提示词，`content` 一律丢弃，
 *     应用模板时以空节点重建，由用户重新绑素材（否则模板会把某次的图固化进去）；
 *   - 只有**两端都在选中集里**的连线才收进 edges（选半截链就存半截）；
 *   - 空文本节点是噪声，不收；步骤按位置从左到右、从上到下排序，顺序稳定。
 */
export function buildChainDraftFromSelection(nodes: CanvasNodeData[], connections: CanvasConnection[], selectedIds: ReadonlySet<string>): TemplateCaptureResult | null {
    if (!selectedIds.size) return null;

    const candidates = nodes
        .filter((node) => selectedIds.has(node.id) && NODE_TYPE_TO_STEP[node.type])
        .filter((node) => node.type !== CanvasNodeType.Text || (node.metadata?.content || "").trim())
        .sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y);
    if (!candidates.length) return null;

    const indexById = new Map(candidates.map((node, index) => [node.id, index]));
    const steps: WorkflowTemplateStep[] = candidates.map((node) => {
        const metadata = node.metadata || {};
        const type = NODE_TYPE_TO_STEP[node.type]!;
        const step: WorkflowTemplateStep = { type, title: node.title || undefined };
        step.prompt = type === "text" ? metadata.content || "" : metadata.prompt || "";

        const params: NonNullable<WorkflowTemplateStep["params"]> = {};
        if (metadata.size) params.size = metadata.size;
        if (type === "image") {
            if (metadata.quality) params.quality = metadata.quality;
            if (metadata.resolution) params.resolution = metadata.resolution;
            if (metadata.count && metadata.count > 1) params.count = metadata.count;
            if (metadata.background) params.background = metadata.background;
        } else if (type === "video") {
            if (metadata.vquality) params.vquality = metadata.vquality;
            if (metadata.seconds) params.videoSeconds = metadata.seconds;
            if (metadata.videoRefMode) params.videoRefMode = metadata.videoRefMode === "ref" ? "ref" : "fl";
            if (metadata.videoVeda) params.videoVeda = metadata.videoVeda;
            if (metadata.videoTier) params.videoTier = metadata.videoTier;
        } else if (type === "audio") {
            if (metadata.audioVoice) params.audioVoice = metadata.audioVoice;
            if (metadata.audioFormat) params.audioFormat = metadata.audioFormat;
            if (metadata.audioSpeed) params.audioSpeed = metadata.audioSpeed;
            if (metadata.audioLyrics) params.audioLyrics = metadata.audioLyrics;
            if (metadata.audioSeconds) params.audioSeconds = metadata.audioSeconds;
            if (metadata.audioSeed) params.audioSeed = metadata.audioSeed;
        }
        step.params = params;
        return step;
    });

    const edges = connections
        .filter((connection) => indexById.has(connection.fromNodeId) && indexById.has(connection.toNodeId))
        .map((connection) => ({ from: indexById.get(connection.fromNodeId)!, to: indexById.get(connection.toNodeId)! }));

    const stepTypes = new Set(steps.map((step) => step.type));
    const category: WorkflowCategory = stepTypes.has("video") ? "video" : stepTypes.has("audio") ? "audio" : "image";

    return { category, chain: { steps, edges } };
}
