import { defaultConfig, resolveModelForCapability, type AiConfig } from "@/stores/use-config-store";
import i18n from "@/i18n";
import { mapWithConcurrency } from "@/lib/async-pool";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";
import { imageMetadata, nodeModelOverride, referenceUrl } from "@/lib/canvas/canvas-node-factory";
import { toPersistedContentUrl } from "@/lib/canvas/canvas-media-url";
import type { NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { ReferenceImage } from "@/types/image";
import { CanvasNodeType, type CanvasAssistantSession, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

/**
 * 从 MIME 或 data URL 推断导出后缀。画布节点的 content 是 `/api/fs/raw/<id>` 这种无后缀 URL，
 * 单看 URL 永远得不到真实格式，所以优先用节点上存的 mimeType（调用方传进来）。
 */
export function imageExtension(dataUrl: string, mimeType?: string) {
    return mimeType?.match(/^image[/]([^;]+)/)?.[1]?.replace("jpeg", "jpg") || dataUrl.match(/^data:image[/]([^;]+)/)?.[1] || dataUrl.match(/image[/](jpe?g|png|webp|gif|avif)/)?.[1] || "png";
}

export function audioExtension(mimeType?: string) {
    if (mimeType?.includes("wav")) return "wav";
    if (mimeType?.includes("opus")) return "opus";
    if (mimeType?.includes("aac")) return "aac";
    if (mimeType?.includes("flac")) return "flac";
    if (mimeType?.includes("pcm")) return "pcm";
    return "mp3";
}

export function generationReferenceUrls(context: { referenceImages: ReferenceImage[]; referenceVideos: Array<{ storageKey?: string; url?: string }>; referenceAudios?: Array<{ storageKey?: string; url?: string }> }) {
    return [
        ...context.referenceImages.map(referenceUrl).filter((url): url is string => Boolean(url)),
        ...context.referenceVideos.map((video) => video.storageKey || video.url).filter((url): url is string => Boolean(url)),
        ...(context.referenceAudios || []).map((audio) => audio.storageKey || audio.url).filter((url): url is string => Boolean(url)),
    ];
}

export async function resolveMetadataReferences(metadata: CanvasNodeMetadata) {
    if (metadata.generationType !== "edit") return [];
    if (!metadata.references?.length) return null;
    const references = await Promise.all(
        metadata.references.map(async (url, index) => {
            const dataUrl = url.startsWith("image:") ? await resolveImageUrl(url, "") : url;
            return dataUrl ? { id: `${index}`, name: `reference-${index}.png`, type: "image/png", dataUrl, storageKey: url.startsWith("image:") ? url : undefined } : null;
        }),
    );
    return references.every(Boolean) ? (references as ReferenceImage[]) : null;
}

export async function hydrateCanvasImages(nodes: CanvasNodeData[]) {
    // 大画布（如 1500 图）用有限并发（16 路）分批水合，避免一次性并发上千条 IndexedDB 事务堵塞首屏与缩放交互；
    // 未发生变更的节点原样返回引用，减少无谓的对象分配。
    return mapWithConcurrency(nodes, 16, async (node) => {
        const content = node.metadata?.content;
        if ((node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio) && node.metadata?.storageKey) {
            const resolved = await resolveMediaUrl(node.metadata.storageKey, content);
            if (resolved === content) return node;
            return { ...node, metadata: { ...node.metadata, content: resolved } };
        }
        if (node.type !== CanvasNodeType.Image || !content) return node;
        if (node.metadata?.storageKey) {
            const resolved = await resolveImageUrl(node.metadata.storageKey, content);
            if (resolved === content) return node;
            return { ...node, metadata: { ...node.metadata, content: resolved } };
        }
        if (!content.startsWith("data:image/")) return node;
        // 存量数据：早期把生成结果直接以 data URL 存在文档里，补上传时同样保留原图。
        return { ...node, metadata: { ...node.metadata, ...imageMetadata(await uploadImage(content, { compress: false })) } };
    });
}

/**
 * 把 hydration 产出的**会话级 `blob:` URL 还原成可持久化的服务器 URL**，再交给防抖保存写库。
 *
 * 为什么必须做：`hydrateCanvasImages` 会把 `content` 换成 `resolveImageUrl()` 的结果，
 * 而本地缓存命中时那是 `blob:http://host/<uuid>` —— **只在当前页面会话有效**。
 * 这份数据被防抖保存原样写进了画布文档，于是库里堆了一批 `blob:` 地址：
 * 实测 744 个节点里 **378 个**是 `blob:`。它们都还带 `storageKey`，所以每次加载会被重新解析、
 * 看着"正常"，但**任何直接读文档的地方都会拿到无效地址**（导出、服务端处理、外部工具），
 * 且换 origin 打开时 `blob:` 属于别的 origin，浏览器直接拒绝加载。
 *
 * 判据本身在 `canvas-media-url.ts`（纯函数、有用例）：四种媒体前缀都要剥，
 * 顺带把早期只剥 `image:` 留下的脏值 `/api/fs/raw/video:<id>` 就地修形。
 */
export function dehydrateCanvasImages(nodes: CanvasNodeData[]): CanvasNodeData[] {
    return nodes
        // 纯占位（正在上传、且还没有任何正式内容）：不进文档。这与改动前的行为一致 ——
        // 拖进来还没传完的图，刷新后本来就不该出现在画布里。
        .filter((node) => !(node.metadata?.uploading && !node.metadata?.content))
        .map((node): CanvasNodeData => {
            // 替换场景（占位期间 content 还是原图）保留节点，但整个占位态都不进文档：
            // 本地预览是随会话失效的 blob:，那个 uploading 标记写进去，
            // 别的浏览器打开就只剩一个永远闪的占位框。
            const uploading = node.metadata?.uploading;
            const uploadPreview = node.metadata?.uploadPreview;
            const nextUploadPreview = uploadPreview?.startsWith("blob:") ? undefined : uploadPreview;
            const content = node.metadata?.content;
            const nextContent = toPersistedContentUrl(content || "", node.metadata?.storageKey, node.metadata?.localOnly);
            if (nextContent === content && nextUploadPreview === uploadPreview && !uploading) return node;
            return { ...node, metadata: { ...node.metadata, content: nextContent, uploading: undefined, uploadPreview: nextUploadPreview } };
        });
}

export async function hydrateAssistantImages(sessions: CanvasAssistantSession[]) {
    const hydrateItem = async <T extends { dataUrl?: string; storageKey?: string }>(item: T) => {
        if (item.storageKey) return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        if (item.dataUrl?.startsWith("data:image/")) {
            // 助手会话里的图同样是生成结果，按原图存。
            const image = await uploadImage(item.dataUrl, { compress: false });
            return { ...item, dataUrl: image.url, storageKey: image.storageKey };
        }
        return item;
    };
    return Promise.all(
        sessions.map(async (session) => ({
            ...session,
            messages: await Promise.all(
                session.messages.map(async (message) => ({
                    ...message,
                    references: await Promise.all((message.references || []).map(hydrateItem)),
                })),
            ),
        })),
    );
}

export function getGenerationCount(count: string) {
    return Math.max(1, Math.min(8, Math.floor(Math.abs(Number(count)) || 1)));
}

export function getInputSummary(inputs: NodeGenerationInput[]) {
    return {
        textCount: inputs.filter((input) => input.type === "text").length,
        imageCount: inputs.filter((input) => input.type === "image").length,
        videoCount: inputs.filter((input) => input.type === "video").length,
        audioCount: inputs.filter((input) => input.type === "audio").length,
    };
}

export function buildGenerationConfig(config: AiConfig, node: CanvasNodeData | undefined, mode: CanvasNodeGenerationMode): AiConfig {
    // 节点模型优先级见 nodeModelOverride：用户手动选过 > 生成产物记录的模型 > 偏好设置默认。
    // （只认 modelExplicit 是 2026-09-10 的旧行为，2026-10-28 按用户反馈补上「生成记录也算数」。）
    const nodeModel = nodeModelOverride(node);
    return {
        ...config,
        model: resolveModelForCapability(config, nodeModel, mode),
        reasoningEffort: node?.metadata?.reasoningEffort || config.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node?.metadata?.quality || config.quality || defaultConfig.quality,
        resolution: node?.metadata?.resolution || config.resolution || defaultConfig.resolution,
        size: node?.metadata?.size || config.size || defaultConfig.size,
        background: node?.metadata?.background ?? config.background ?? defaultConfig.background,
        videoSeconds: node?.metadata?.seconds || config.videoSeconds || defaultConfig.videoSeconds,
        vquality: node?.metadata?.vquality || config.vquality || defaultConfig.vquality,
        videoGenerateAudio: node?.metadata?.generateAudio || config.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node?.metadata?.watermark || config.videoWatermark || defaultConfig.videoWatermark,
        // 本地 MiniMax-H3 三件套：面板写进节点 metadata 之后，这里必须读回来，否则是「按了没反应」的假开关
        videoVeda: node?.metadata?.videoVeda || config.videoVeda || defaultConfig.videoVeda,
        videoTier: node?.metadata?.videoTier || config.videoTier || defaultConfig.videoTier,
        videoSeed: node?.metadata?.videoSeed || config.videoSeed || defaultConfig.videoSeed,
        videoRefMode: node?.metadata?.videoRefMode || config.videoRefMode || defaultConfig.videoRefMode,
        videoMartialArts: node?.metadata?.videoMartialArts || config.videoMartialArts || defaultConfig.videoMartialArts,
        videoMotionSpeed: node?.metadata?.videoMotionSpeed || config.videoMotionSpeed || defaultConfig.videoMotionSpeed,
        audioVoice: node?.metadata?.audioVoice || config.audioVoice || defaultConfig.audioVoice,
        audioFormat: node?.metadata?.audioFormat || config.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node?.metadata?.audioSpeed || config.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node?.metadata?.audioInstructions || config.audioInstructions || defaultConfig.audioInstructions,
        audioLyrics: node?.metadata?.audioLyrics || config.audioLyrics || defaultConfig.audioLyrics,
        audioSeconds: node?.metadata?.audioSeconds || config.audioSeconds || defaultConfig.audioSeconds,
        audioSeed: node?.metadata?.audioSeed || config.audioSeed || defaultConfig.audioSeed,
        count: String(node?.metadata?.count || (mode === "image" ? config.canvasImageCount || config.count : config.count) || defaultConfig.count),
    };
}

/**
 * 修掉「反推链路」上被污染的历史 prompt（2026-09-19 用户实测报的重复）。
 *
 * 修复前的组装逻辑会把上游文本节点当成素材追加：从**反推结果卡片**生图时，上游是反推卡片，
 * 它的 content 是**反推指令**（「请根据参考图片反推…」），于是 prompt 成了「提示词 + 指令」；
 * 若再从这张（还空着的）图片节点生一次，上游反推结果卡片的内容又被追加一次，
 * 最终落库成「提示词 + 指令 + 提示词」—— 用户看到的就是输入框里那段重复。
 *
 * 组装逻辑本身已在 `buildNodeGenerationContext` 修好（见那里的两条过滤）。这里收拾存量数据：
 * 反推链路里图片节点的 prompt 应当**就是**反推结果卡片的内容，其余都是机器拼进去的噪声。
 * 条件卡得很紧 —— 只有「直接上游存在 reverseResult 文本节点」且「prompt 含该内容但不是它本身」
 * 才改写，所以普通文本节点当素材拼进提示词的既有行为、以及手写提示词都不会被碰到。
 */
export function normalizeReverseChainPrompts(nodes: CanvasNodeData[], connections: CanvasConnection[]): CanvasNodeData[] {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    let changed = false;
    const next = nodes.map((node) => {
        if (node.type !== CanvasNodeType.Image) return node;
        const prompt = node.metadata?.prompt;
        if (!prompt) return node;
        const reverseResult = connections
            .filter((connection) => connection.toNodeId === node.id)
            .map((connection) => byId.get(connection.fromNodeId))
            .find((upstream) => upstream?.type === CanvasNodeType.Text && upstream.metadata?.reverseResult && upstream.metadata?.content);
        const content = reverseResult?.metadata?.content;
        if (!content || prompt === content || !prompt.includes(content)) return node;
        changed = true;
        return { ...node, metadata: { ...node.metadata, prompt: content } };
    });
    return changed ? next : nodes;
}

export function resetInterruptedGeneration(nodes: CanvasNodeData[], resumableNodeIds?: Set<string>) {
    return nodes
        // 上传中途刷新/关页：纯占位节点（还没有任何正式内容）直接丢掉 —— 它的本地预览已经随会话失效，
        // 留着就是一个空图片节点；替换场景的占位节点下面只清标记，自动退回替换前那张图。
        .filter((node) => !(node.metadata?.uploading && !node.metadata?.content))
        // 裁剪中断同理：占位卡没有产物，也没有可续跑的东西（裁剪是本地操作，不存在服务端任务），
        // 留着只会变成一张「重试就会误走 AI 生图」的废卡，直接丢弃。
        .filter((node) => !(node.metadata?.cropping && !node.metadata?.content))
        .map((node) => {
            if (node.metadata?.uploading) return { ...node, metadata: { ...node.metadata, uploading: undefined, uploadPreview: undefined } };
            if (node.metadata?.status !== "loading") return node;
            // 有活任务句柄的 loading 节点**不判中断**：任务化之后浏览器断开不再掐上游，图还在服务端跑，
            // 由 project.tsx 载入后的续跑链挂回轮询。判据只有这一条正向依据 —— 别加「看起来像在中途」
            // 这类猜测性保留，写错的后果是节点永远转圈，比标成 error 更糟。
            if (resumableNodeIds?.has(node.id)) return node;
            return {
                ...node,
                metadata: {
                    ...node.metadata,
                    status: "error" as const,
                    errorDetails: i18n.t("canvas.generation.interrupted"),
                },
            };
        });
}

export function isGenerationCanceled(error: unknown) {
    return error instanceof Error && (error.message === i18n.t("common.requestCanceled") || error.name === "AbortError");
}

export function findRetrySourceNode(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const queue = connections.filter((connection) => connection.toNodeId === nodeId).map((connection) => connection.fromNodeId);
    const visited = new Set<string>();
    while (queue.length) {
        const id = queue.shift()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const node = nodes.find((item) => item.id === id);
        if (node?.type === CanvasNodeType.Config) return node;
        connections.filter((connection) => connection.toNodeId === id).forEach((connection) => queue.push(connection.fromNodeId));
    }
    return null;
}

export function sourceNodeReferenceImages(node: CanvasNodeData | null) {
    if (!node || node.type !== CanvasNodeType.Image || !node.metadata?.content) return [];
    return [
        {
            id: node.id,
            name: `${node.title || node.id}.png`,
            type: node.metadata.mimeType || "image/png",
            dataUrl: node.metadata.content,
            storageKey: node.metadata.storageKey,
        },
    ];
}

export function isAudioFile(file: File) {
    return file.type.startsWith("audio/") || /\.(mp3|wav)$/i.test(file.name);
}

export function buildAngleLabel(params: CanvasImageAngleParams) {
    const horizontal = params.horizontalAngle === 0 ? i18n.t("canvas.generation.front") : params.horizontalAngle > 0 ? i18n.t("canvas.generation.rotateRight", { angle: params.horizontalAngle }) : i18n.t("canvas.generation.rotateLeft", { angle: Math.abs(params.horizontalAngle) });
    const pitch = params.pitchAngle === 0 ? i18n.t("canvas.generation.level") : params.pitchAngle > 0 ? i18n.t("canvas.generation.topDown", { angle: params.pitchAngle }) : i18n.t("canvas.generation.lowAngle", { angle: Math.abs(params.pitchAngle) });
    return i18n.t("canvas.generation.angleLabel", { horizontal, pitch, distance: params.cameraDistance.toFixed(1), lens: i18n.t(params.wideAngle ? "canvas.editors.wide" : "canvas.editors.standard") });
}

export function buildAnglePrompt(params: CanvasImageAngleParams) {
    return i18n.t("canvas.generation.anglePrompt", { angle: buildAngleLabel(params) });
}
