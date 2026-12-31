import { getNodeSpec, NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import type { AiConfig } from "@/stores/use-config-store";
import type { UploadedImage } from "@/services/image-storage";
import type { UploadedFile } from "@/services/file-storage";
import type { ReferenceImage } from "@/types/image";
import { CanvasNodeType, type CanvasImageGenerationType, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId, type Position } from "@/types/canvas";

export function createCanvasNode(type: CanvasNodeTypeId, position: Position, metadata?: CanvasNodeMetadata): CanvasNodeData {
    const spec = getNodeSpec(type);
    const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    return {
        id,
        type,
        title: spec.title,
        position: {
            x: position.x - spec.width / 2,
            y: position.y - spec.height / 2,
        },
        width: spec.width,
        height: spec.height,
        metadata: { ...spec.metadata, ...metadata },
    };
}

/**
 * 三个 `*Metadata` 都做同一件事：把落库结果摊成节点字段。
 * `localOnly` 必须带下去 —— 它是「字节只在本机」的唯一留痕，
 * `dehydrateCanvasImages` 靠它决定不要把 blob: 伪装成服务器地址。
 */
export function imageMetadata(image: UploadedImage): CanvasNodeMetadata {
    return { content: image.url, storageKey: image.storageKey, status: "success", naturalWidth: image.width, naturalHeight: image.height, bytes: image.bytes, mimeType: image.mimeType, createdAt: new Date().toISOString(), ...(image.localOnly ? { localOnly: true } : {}) };
}

export function videoMetadata(video: UploadedFile): CanvasNodeMetadata {
    return { content: video.url, storageKey: video.storageKey, status: "success", naturalWidth: video.width, naturalHeight: video.height, bytes: video.bytes, mimeType: video.mimeType || "video/mp4", durationMs: video.durationMs, createdAt: new Date().toISOString(), ...(video.localOnly ? { localOnly: true } : {}) };
}

export function audioMetadata(audio: UploadedFile): CanvasNodeMetadata {
    return { content: audio.url, storageKey: audio.storageKey, status: "success", bytes: audio.bytes, mimeType: audio.mimeType || "audio/mpeg", durationMs: audio.durationMs, createdAt: new Date().toISOString(), ...(audio.localOnly ? { localOnly: true } : {}) };
}

export function referenceUrl(image: ReferenceImage) {
    return image.storageKey || image.url || (!image.dataUrl.startsWith("data:") ? image.dataUrl : undefined);
}

/**
 * 节点上「当前生效模型」的唯一取值口径 —— 生成管线（buildGenerationConfig）与两个面板的
 * buildNodeConfig 共用，别只改一处（三份副本的同步钉在 canvas-generation-config.test.ts）。
 *
 * `metadata.model` 有两种来历，长得一样但含义不同：
 *  - **生成记录**：图/视频/音频节点生成成功时写下的「这份产物是哪个模型做的」（与 content 同批落节点）。
 *    它是事实不是偏好 —— 用户再点开这个节点的模型下拉，必须停在这个模型上
 *    （2026-10-28 用户反馈：之前显示的是偏好默认/下拉第一个，跟这张图对不上）。
 *  - **创建快照**：配置节点、反推卡片创建那一刻的默认模型。它必须让位给偏好设置里的默认模型，
 *    否则改了默认对老节点不生效（2026-09-10 的 modelExplicit 修复，别退回去）。
 *
 * 优先级：用户手动选过（modelExplicit）> 生成记录（媒体节点且已有产物）> 偏好默认。
 * 返回值交给 resolveModelForCapability 做能力校验：渠道被删、模型下架、超分/抠图写的
 * 模型 id（不是渠道模型）都会自然回落到偏好默认，不会把坏值顶进下拉。
 */
export function nodeModelOverride(node: CanvasNodeData | undefined) {
    const model = node?.metadata?.model;
    if (!model) return undefined;
    if (node?.metadata?.modelExplicit) return model;
    const isMediaArtifact = node?.type === CanvasNodeType.Image || node?.type === CanvasNodeType.Video || node?.type === CanvasNodeType.Audio;
    // content 有值 = 节点上真有一份产物；loading 阶段和纯快照节点都还没有，继续跟随偏好默认。
    return isMediaArtifact && node?.metadata?.content ? model : undefined;
}

export function buildImageGenerationMetadata(type: CanvasImageGenerationType, config: AiConfig, count: number, references: ReferenceImage[]): CanvasNodeMetadata {
    return {
        generationType: type,
        model: config.model,
        size: config.size,
        quality: config.quality,
        ...(config.background ? { background: config.background } : {}),
        count,
        references: references.map(referenceUrl).filter((url): url is string => Boolean(url)),
        // AI 生成产物必须在提交时落生成日期：节点信息面板的「生成日期」读的是 metadata.createdAt，
        // 而这条链路（生图 / 蒙版 / 多角度 / 重试）原先只有图片上传后才由 imageMetadata() 补上，
        // 结果 AI 生成的图反而没有日期、导入的图却有 —— 与用户预期正好相反。
        createdAt: new Date().toISOString(),
    };
}

export function buildAudioGenerationMetadata(config: AiConfig): CanvasNodeMetadata {
    return {
        model: config.model,
        audioVoice: config.audioVoice,
        audioFormat: config.audioFormat,
        audioSpeed: config.audioSpeed,
        audioInstructions: config.audioInstructions,
        createdAt: new Date().toISOString(),
    };
}

export function applyNodeConfigPatch(node: CanvasNodeData, patch: Partial<CanvasNodeData["metadata"]>) {
    const safePatch = patch || {};
    const next = { ...node, metadata: { ...node.metadata, ...safePatch } };
    const spec = node.type === CanvasNodeType.Video ? NODE_DEFAULT_SIZE[CanvasNodeType.Video] : NODE_DEFAULT_SIZE[CanvasNodeType.Image];
    const size = typeof safePatch.size === "string" && !node.metadata?.content ? nodeSizeFromRatio(safePatch.size, spec.width, spec.height) : null;
    return size && (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) ? { ...next, ...size, position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 } } : next;
}
