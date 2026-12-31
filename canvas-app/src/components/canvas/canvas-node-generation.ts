import type { AiTextMessage } from "@/services/api/image";
import i18n from "@/i18n";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { getGenerationResourceNodes, type ResourceGraphIndex } from "@/lib/canvas/canvas-resource-references";

export type NodeGenerationContext = {
    prompt: string;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
};

export type NodeGenerationInput = {
    nodeId: string;
    type: "text" | "image" | "video" | "audio";
    title: string;
    text?: string;
    image?: ReferenceImage;
    video?: ReferenceVideo;
    audio?: ReferenceAudio;
};

export function buildNodeGenerationContext(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt: string): NodeGenerationContext {
    const sourceNode = nodes.find((node) => node.id === nodeId);
    const inputs = buildNodeGenerationInputs(nodeId, nodes, connections);
    if (sourceNode?.type === CanvasNodeType.Config && Boolean(sourceNode.metadata?.composerContent?.trim())) {
        return buildComposerGenerationContext(inputs, prompt);
    }

    // 反推结果卡片：content 就是「拿来生图的提示词」本身，上游（反推卡片）装的是**反推指令**
    // 而不是要拼进提示词的素材。拼进来就变成「提示词 + 指令」，用户看到的是串味。
    // 与参考图同理（见 project.tsx 里 isReverseResultNode 清空 referenceImages），上游整块不要。
    const skipUpstreamText = sourceNode?.type === CanvasNodeType.Text && Boolean(sourceNode.metadata?.reverseResult);
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const upstreamText = skipUpstreamText
        ? ""
        : inputs
              .map((input) => ({ input, text: input.text || "" }))
              .filter(({ text }) => Boolean(text))
              // 反推结果卡片是**提示词来源**而不是素材：从它生出的图片节点，prompt 本身就是它的内容，
              // 再沿连线追加一次就是同一段话出现两遍（用户实测报过）。所以它已在 prompt 里时不再追加。
              // 只对带 reverseResult 标记的上游生效 —— 普通文本节点当素材拼进去是既有设计，不动。
              .filter(({ input, text }) => !(nodeById.get(input.nodeId)?.metadata?.reverseResult && prompt.includes(text)))
              .map(({ text }) => text)
              .join("\n\n");
    // 面板上传图占据图片1..N（与 @ 提及编号一致）并排在参考图列表最前，连线资源紧随其后。
    const uploadRefs = buildUploadReferenceImages(sourceNode);
    const referenceImages = [...uploadRefs, ...inputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image))];
    const referenceVideos = inputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = inputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt: upstreamText ? `${prompt}\n\n${upstreamText}` : prompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: inputs.filter((input) => input.type === "text").length,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

function buildComposerGenerationContext(inputs: NodeGenerationInput[], prompt: string): NodeGenerationContext {
    const inputByNodeId = new Map(inputs.map((input) => [input.nodeId, input]));
    const selectedInputs: NodeGenerationInput[] = [];
    const labelByNodeId = new Map<string, string>();
    const textBlocks: string[] = [];
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    let hasToken = false;
    let lastIndex = 0;
    let nextPrompt = "";

    for (const match of prompt.matchAll(/@\[node:([^\]]+)\]/g)) {
        if (match.index === undefined) continue;
        hasToken = true;
        nextPrompt += prompt.slice(lastIndex, match.index);
        const input = inputByNodeId.get(match[1]);
        if (input) {
            let label = labelByNodeId.get(input.nodeId);
            if (!label) {
                label = generationLabel(input.type, counts[input.type]++);
                labelByNodeId.set(input.nodeId, label);
                if (input.type === "text") textBlocks.push(`【${label}】\n${input.text || ""}`);
                else selectedInputs.push(input);
            }
            nextPrompt += input.type === "text" ? `【${label}】` : label;
        }
        lastIndex = match.index + match[0].length;
    }

    nextPrompt += prompt.slice(lastIndex);
    if (textBlocks.length) nextPrompt = `${nextPrompt.trim()}\n\n${textBlocks.join("\n\n")}`;
    const referenceImages = selectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = selectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = selectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    if (!hasToken) {
        return {
            prompt,
            referenceImages: [],
            referenceVideos: [],
            referenceAudios: [],
            textCount: 0,
            imageCount: 0,
            videoCount: 0,
            audioCount: 0,
        };
    }

    return {
        prompt: nextPrompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: counts.text,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

export function buildNodeGenerationInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], index?: ResourceGraphIndex): NodeGenerationInput[] {
    return getGenerationResourceNodes(nodeId, nodes, connections, index).flatMap((node): NodeGenerationInput[] => {
        if (node.type === CanvasNodeType.CharacterCard) {
            const profile = node.metadata?.characterProfile;
            const out: NodeGenerationInput[] = [];
            const images = profile?.images || [];
            images.forEach((img, idx) => {
                if (!img.url) return;
                out.push({
                    nodeId: node.id,
                    type: "image",
                    title: `${profile?.name || node.title}-${img.label || idx + 1}`,
                    image: {
                        id: `${node.id}:${img.id}`,
                        name: `${profile?.name || node.title}-${img.label || idx + 1}.png`,
                        type: "image/png",
                        dataUrl: img.url,
                        storageKey: img.storageKey,
                    },
                });
            });
            if (!images.length && node.metadata?.content) {
                out.push({
                    nodeId: node.id,
                    type: "image",
                    title: profile?.name || node.title,
                    image: {
                        id: node.id,
                        name: `${profile?.name || node.title}.png`,
                        type: node.metadata.mimeType || "image/png",
                        dataUrl: node.metadata.content,
                        storageKey: node.metadata.storageKey,
                    },
                });
            }
            if (profile?.appearance?.trim()) {
                out.push({
                    nodeId: node.id,
                    type: "text",
                    title: profile.name || node.title,
                    text: `[主体特征锁定 · ${profile.name || node.title}] ${profile.appearance.trim()}`,
                });
            }
            return out;
        }
        const image = readReferenceImage(node);
        if (image) return [{ nodeId: node.id, type: "image" as const, title: node.title, image }];
        const video = readReferenceVideo(node);
        if (video) return [{ nodeId: node.id, type: "video" as const, title: node.title, video }];
        const audio = readReferenceAudio(node);
        if (audio) return [{ nodeId: node.id, type: "audio" as const, title: node.title, audio }];
        const text = readNodeTextInput(node);
        if (text) return [{ nodeId: node.id, type: "text" as const, title: node.title, text }];
        return [];
    });
}

export function buildNodeResponseMessages(context: NodeGenerationContext): AiTextMessage[] {
    if (!context.referenceImages.length) {
        return [{ role: "user", content: context.prompt }];
    }

    return [
        {
            role: "user",
            content: [{ type: "text" as const, text: context.prompt }, ...context.referenceImages.map((image) => ({ type: "image_url" as const, image_url: { url: image.dataUrl } }))],
        },
    ];
}

export async function hydrateNodeGenerationContext(context: NodeGenerationContext) {
    const { imageToDataUrl } = await import("@/services/image-storage");
    return { ...context, referenceImages: await Promise.all(context.referenceImages.map(async (image) => ({ ...image, dataUrl: await imageToDataUrl(image) }))) };
}

function readNodeTextInput(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
    return node.metadata?.prompt || "";
}

// 面板上传图 → 生成参考图。dataUrl 现阶段传空串，由 hydrateNodeGenerationContext 统一经 storageKey 解析。
function buildUploadReferenceImages(node: CanvasNodeData | undefined): ReferenceImage[] {
    return (node?.metadata?.uploadedImages || []).map((image) => ({
        id: `upload:${image.id}`,
        name: `${image.label}.png`,
        type: image.mimeType || "image/png",
        dataUrl: "",
        url: image.url,
        storageKey: image.storageKey,
    }));
}

function generationLabel(type: NodeGenerationInput["type"], index: number) {
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return i18n.t("canvas.configNode.videoReferences") + ` ${index + 1}`;
    if (type === "audio") return i18n.t("canvas.configNode.audioReferences") + ` ${index + 1}`;
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function readReferenceImage(node: CanvasNodeData): ReferenceImage | null {
    if (node.type !== CanvasNodeType.Image || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.png`,
        type: node.metadata.mimeType || "image/png",
        dataUrl: node.metadata.content,
        storageKey: node.metadata.storageKey,
    };
}

function readReferenceVideo(node: CanvasNodeData): ReferenceVideo | null {
    if (node.type !== CanvasNodeType.Video || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp4`,
        type: node.metadata.mimeType || "video/mp4",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        bytes: node.metadata.bytes,
        width: node.metadata.naturalWidth,
        height: node.metadata.naturalHeight,
        durationMs: node.metadata.durationMs,
    };
}

function readReferenceAudio(node: CanvasNodeData): ReferenceAudio | null {
    if (node.type !== CanvasNodeType.Audio || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp3`,
        type: node.metadata.mimeType || "audio/mpeg",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        durationMs: node.metadata.durationMs,
    };
}
