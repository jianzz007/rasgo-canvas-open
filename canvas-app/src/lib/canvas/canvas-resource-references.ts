import i18n from "@/i18n";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { imageToDataUrl } from "@/services/image-storage";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export type CanvasResourceKind = "image" | "video" | "audio" | "text";

export type CanvasResourceReference = {
    id: string;
    nodeId: string;
    kind: CanvasResourceKind;
    label: string;
    title: string;
    previewUrl?: string;
    text?: string;
    active: boolean;
};

export function buildNodeMentionReferences(node: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    // 面板上传图占据图片1..N，连线资源紧随其后继续编号，保持与生成时的参考图顺序一致。
    const uploads = buildPanelUploadReferences(node);
    const mentionNodes = getMentionResourceNodes(node.id, nodes, connections).filter(
        // 有上传图时排除图片节点对自身的引用，避免与上传图争抢同一个编号。
        (item) => !(uploads.length && item.id === node.id),
    );
    return [...uploads, ...labelResourceNodes(mentionNodes, true, { image: uploads.length })];
}

// 图片节点提示词面板上传的参考图 → @ 提及引用（编号沿用上传时的 label，删除后由面板重排）。
export function buildPanelUploadReferences(node: CanvasNodeData): CanvasResourceReference[] {
    return (node.metadata?.uploadedImages || []).map((image) => ({
        id: `upload:${image.id}`,
        nodeId: node.id,
        kind: "image",
        label: image.label,
        title: image.label,
        previewUrl: image.url,
        active: true,
    }));
}

export function buildCanvasResourceReferences(nodes: CanvasNodeData[]) {
    return labelResourceNodes(nodes, true);
}

/**
 * 输入框自己上传的素材 → @ 提及候选（首页三模式用：图片/视频模式的参考图、Agent 模式的附件）。
 * 编号与 uploadedImages / attachments 的发送顺序一致（图1..N），提示词里的 `@图N` 到生成时天然对得上。
 * 走这条而不是 `canvasReferences`：首页没有画布快照，按节点解析会指向不存在的东西。
 */
export function buildComposerUploadReferences(items: Array<{ id: string; url: string; name?: string; label?: string }>): CanvasResourceReference[] {
    return items.map((item, index) => ({
        id: `upload:${item.id}`,
        nodeId: item.id,
        kind: "image",
        label: labelForKind("image", index),
        title: item.name || item.label || labelForKind("image", index),
        previewUrl: item.url,
        active: true,
    }));
}

export async function resolveCanvasReferenceImages(references: CanvasResourceReference[], nodes: CanvasNodeData[]) {
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    return Promise.all(references.filter((reference) => reference.kind === "image").map(async (reference) => {
        const node = nodesById.get(reference.nodeId);
        if (!node) throw new Error(i18n.t("agent.composer.mentions.resourceMissing", { title: reference.title }));
        const metadata = node.metadata;
        const dataUrl = await imageToDataUrl({ storageKey: metadata?.storageKey, url: reference.previewUrl });
        if (!dataUrl.startsWith("data:image/")) throw new Error(i18n.t("agent.composer.mentions.imageReadFailed", { title: reference.title }));
        const meta = metadata?.naturalWidth && metadata.naturalHeight
            ? { width: metadata.naturalWidth, height: metadata.naturalHeight, mimeType: metadata.mimeType || dataUrl.match(/^data:([^;]+)/)?.[1] || "image/png" }
            : await readImageMeta(dataUrl);
        return {
            id: `canvas:${node.id}`,
            nodeId: node.id,
            // label 是「图1」这类 mention 编号（title 可能是节点标题），模型侧图片标注必须与用户输入里的 @marker 同源。
            label: reference.label,
            name: reference.title,
            type: metadata?.mimeType || meta.mimeType,
            size: metadata?.bytes || getDataUrlByteSize(dataUrl),
            width: meta.width,
            height: meta.height,
            url: reference.previewUrl || dataUrl,
            dataUrl,
        };
    }));
}

export type ResourceGraphIndex = {
    nodeById: Map<string, CanvasNodeData>;
    incomingByToId: Map<string, CanvasConnection[]>;
    outgoingConfigByFromId: Map<string, string>;
    groupResourceMembersById: Map<string, CanvasNodeData[]>;
};

/** 一次性构建画布资源依赖邻接表与组内排序成员，消除 configInputsById 的 O(K·E·N) 嵌套线性扫描。 */
export function createResourceGraphIndex(nodes: CanvasNodeData[], connections: CanvasConnection[]): ResourceGraphIndex {
    const nodeById = new Map<string, CanvasNodeData>();
    const groupResourceMembersById = new Map<string, CanvasNodeData[]>();
    for (const node of nodes) {
        nodeById.set(node.id, node);
        const groupId = node.metadata?.groupId;
        if (groupId && isResourceNode(node)) {
            let bucket = groupResourceMembersById.get(groupId);
            if (!bucket) {
                bucket = [];
                groupResourceMembersById.set(groupId, bucket);
            }
            bucket.push(node);
        }
    }
    for (const bucket of groupResourceMembersById.values()) {
        if (bucket.length > 1) bucket.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
    }
    const incomingByToId = new Map<string, CanvasConnection[]>();
    const outgoingConfigByFromId = new Map<string, string>();
    for (const conn of connections) {
        let inc = incomingByToId.get(conn.toNodeId);
        if (!inc) {
            inc = [];
            incomingByToId.set(conn.toNodeId, inc);
        }
        inc.push(conn);
        if (!outgoingConfigByFromId.has(conn.fromNodeId) && nodeById.get(conn.toNodeId)?.type === CanvasNodeType.Config) {
            outgoingConfigByFromId.set(conn.fromNodeId, conn.toNodeId);
        }
    }
    return { nodeById, incomingByToId, outgoingConfigByFromId, groupResourceMembersById };
}

export function getMentionResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const configInputs = getConnectedConfigResourceNodes(nodeId, nodes, connections);
    if (configInputs.length) return configInputs;
    const ownInputs = getContextResourceNodes(nodeId, nodes, connections);
    if (ownInputs.length) return ownInputs;
    const node = nodes.find((item) => item.id === nodeId);
    return node && isResourceNode(node) ? [node] : [];
}

export function getGenerationResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], index?: ResourceGraphIndex) {
    if (index) {
        const configId = index.outgoingConfigByFromId.get(nodeId);
        if (configId) {
            const configInputs = getContextResourceNodesIndexed(configId, index, nodeId);
            if (configInputs.length) return configInputs;
        }
        const ownInputs = getContextResourceNodesIndexed(nodeId, index);
        if (ownInputs.length) return ownInputs;
        return [];
    }
    const configInputs = getConnectedConfigResourceNodes(nodeId, nodes, connections);
    if (configInputs.length) return configInputs;
    const ownInputs = getContextResourceNodes(nodeId, nodes, connections);
    if (ownInputs.length) return ownInputs;
    return [];
}

function getContextResourceNodesIndexed(nodeId: string, index: ResourceGraphIndex, excludeId?: string) {
    const conns = index.incomingByToId.get(nodeId);
    if (!conns || !conns.length) return [];
    const result: CanvasNodeData[] = [];
    const seen = new Set<string>(excludeId ? [excludeId, nodeId] : [nodeId]);
    for (const conn of conns) {
        const from = index.nodeById.get(conn.fromNodeId);
        if (!from) continue;
        if (from.type === CanvasNodeType.Group) {
            const members = index.groupResourceMembersById.get(from.id);
            if (!members) continue;
            for (const member of members) {
                if (seen.has(member.id)) continue;
                seen.add(member.id);
                result.push(member);
            }
        } else if (isResourceNode(from) && !seen.has(from.id)) {
            seen.add(from.id);
            result.push(from);
        }
    }
    return result;
}

function getContextResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const fromNodes = connections
        .filter((connection) => connection.toNodeId === nodeId)
        .map((connection) => nodes.find((node) => node.id === connection.fromNodeId))
        .filter((node): node is CanvasNodeData => Boolean(node && (node.type === CanvasNodeType.Group || isResourceNode(node))));
    return expandGroupMembers(fromNodes, nodes, nodeId);
}

// 组线（组→节点）展开为组内资源成员：按画布阅读顺序（先 y 后 x）排序保证「图1..N」编号稳定，并与直连引用去重；
// excludeId 用于排除目标节点自身（从组拉线到组内成员时避免自己引用自己）。
function expandGroupMembers(fromNodes: CanvasNodeData[], nodes: CanvasNodeData[], excludeId?: string) {
    const result: CanvasNodeData[] = [];
    const seen = new Set<string>(excludeId ? [excludeId] : []);
    for (const node of fromNodes) {
        const members = node.type === CanvasNodeType.Group
            ? nodes
                .filter((member) => member.metadata?.groupId === node.id && isResourceNode(member))
                .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
            : [node];
        for (const member of members) {
            if (seen.has(member.id)) continue;
            seen.add(member.id);
            result.push(member);
        }
    }
    return result;
}

function getConnectedConfigResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const configConnection = connections.find((connection) => connection.fromNodeId === nodeId && nodes.find((node) => node.id === connection.toNodeId)?.type === CanvasNodeType.Config);
    if (!configConnection) return [];
    return getContextResourceNodes(configConnection.toNodeId, nodes, connections).filter((node) => node.id !== nodeId);
}

function labelResourceNodes(nodes: CanvasNodeData[], active: boolean, kindOffset: Partial<Record<CanvasResourceKind, number>> = {}) {
    const counts: Record<CanvasResourceKind, number> = { image: kindOffset.image || 0, video: kindOffset.video || 0, audio: kindOffset.audio || 0, text: kindOffset.text || 0 };
    return nodes.flatMap((node): CanvasResourceReference[] => {
        const kind = resourceKind(node);
        if (!kind) return [];
        const resource = getNodeDefinition(node.type)?.resource?.(node);
        const index = counts[kind]++;
        const label = labelForKind(kind, index);
        return [
            {
                id: node.id,
                nodeId: node.id,
                kind,
                label,
                title: node.title || label,
                previewUrl: node.metadata?.content || resource?.url,
                text: resourceText(node),
                active,
            },
        ];
    });
}

function labelForKind(kind: CanvasResourceKind, index: number) {
    // 与 image-reference-prompt 的 imageReferenceLabel 同串（imageReferences.label），此处直接走 i18n
    // 避免与该模块互相 import 成环（那边要反过来用本模块的全局编号映射做 @图N 兜底重写）。
    if (kind === "image") return i18n.t("imageReferences.label", { index: index + 1 });
    if (kind === "video") return i18n.t("canvas.configNode.videoReferences") + ` ${index + 1}`;
    if (kind === "audio") return i18n.t("canvas.configNode.audioReferences") + ` ${index + 1}`;
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function isResourceNode(node: CanvasNodeData) {
    return Boolean(resourceKind(node));
}

/**
 * 画布全局图片编号（nodeId → 图N，1-based）：与 composer @ 菜单 / agent 引用清单的 label 同源
 * （= labelResourceNodes 对 image 类资源的计数序）。供生成前把提示词里误写的全局 @图N
 * 重写成节点自身参考编号用（image-reference-prompt 的 remapGlobalImageMentions）。
 */
export function buildGlobalImageLabelMap(nodes: CanvasNodeData[]) {
    const map = new Map<string, number>();
    let index = 0;
    for (const node of nodes) {
        if (resourceKind(node) === "image") {
            index += 1;
            map.set(node.id, index);
        }
    }
    return map;
}

// 供组线物化（取消编组）等外部场景判断「该节点可作为引用资源」。
export function isCanvasResourceNode(node: CanvasNodeData) {
    return isResourceNode(node);
}

function resourceText(node: CanvasNodeData): string | undefined {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt;
    if (node.type === CanvasNodeType.CharacterCard) {
        const profile = node.metadata?.characterProfile;
        if (profile?.appearance?.trim()) {
            return `【${profile.name || node.title}】${profile.appearance.trim()}`;
        }
    }
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    return resource?.kind === "text" ? resource.text : undefined;
}

function resourceKind(node: CanvasNodeData): CanvasResourceKind | null {
    if (node.type === CanvasNodeType.Image && node.metadata?.content) return "image";
    if (node.type === CanvasNodeType.Video && node.metadata?.content) return "video";
    if (node.type === CanvasNodeType.Audio && node.metadata?.content) return "audio";
    if (node.type === CanvasNodeType.Text && (node.metadata?.content || node.metadata?.prompt)) return "text";
    if (node.type === CanvasNodeType.CharacterCard) {
        const profile = node.metadata?.characterProfile;
        if (profile?.images?.[0]?.url || node.metadata?.content) return "image";
        if (profile?.appearance?.trim()) return "text";
    }
    // Plugin nodes declare their input eligibility through definition.resource.
    return getNodeDefinition(node.type)?.resource?.(node)?.kind || null;
}
