export type Position = {
    x: number;
    y: number;
};

export type ViewportTransform = {
    x: number;
    y: number;
    k: number;
};

export enum CanvasNodeType {
    Image = "image",
    Text = "text",
    Config = "config",
    Video = "video",
    Audio = "audio",
    Group = "group",
    BatchTable = "batch-table",
    CharacterCard = "character-card",
    Storyboard = "storyboard",
}

export type CanvasBatchRow = {
    id: string;
    variable: string;
    referenceImageUrl?: string;
    referenceStorageKey?: string;
    status?: "idle" | "loading" | "success" | "error";
    resultNodeId?: string;
    resultUrl?: string;
    errorMessage?: string;
};

export type CanvasCharacterImageSlot = "hero" | "turnaround" | "detail";

export type CanvasCharacterProfile = {
    roleType: "character" | "scene" | "prop";
    name: string;
    appearance: string;
    voiceNote?: string;
    voiceUrl?: string;
    voiceName?: string;
    avoidTags?: string[];
    images: Array<{
        id: string;
        label: string;
        url: string;
        storageKey?: string;
        slot?: CanvasCharacterImageSlot;
    }>;
};

export type CanvasStoryboardRow = {
    id: string;
    shotNumber: string;
    shotSize: string;
    cameraMove?: string;
    durationSec: number;
    prompt: string;
    dialogue?: string;
    characterNodeIds?: string[];
    videoRefMode?: "fl" | "ref";
    frameStatus?: "idle" | "loading" | "success" | "error";
    frameNodeId?: string;
    frameUrl?: string;
    frameStorageKey?: string;
    videoStatus?: "idle" | "loading" | "success" | "error";
    videoNodeId?: string;
    videoUrl?: string;
    videoStorageKey?: string;
};

// Node types are open strings: built-ins use CanvasNodeType and plugins use "<pluginId>:<name>".
export type CanvasNodeTypeId = CanvasNodeType | (string & {});

export type CanvasNodeStatus = "idle" | "success" | "loading" | "error";
export type CanvasGenerationMode = "text" | "image" | "video" | "audio";
export type CanvasImageGenerationType = "generation" | "edit";

export type CanvasNodeMetadata = {
    content?: string;
    composerContent?: string;
    prompt?: string;
    status?: CanvasNodeStatus;
    errorDetails?: string;
    // 本地引擎自报的诊断行（MiniMax-H3 = Veda 实算了多少注意力），远端渠道没有就不写。
    engineNote?: string;
    fontSize?: number;
    generationMode?: CanvasGenerationMode;
    generationType?: CanvasImageGenerationType;
    /**
     * 「反推提示词」卡片专用：参考图所在的图片节点 id。
     * 存在该字段即表示这是一张反推卡片 —— 生成时走反推分支（拿卡片 content 当指令、
     * 按此 id 取参考图），而不是走「编辑已有文本」。
     */
    reverseSourceNodeId?: string;
    /**
     * 「反推结果」卡片专用：反推出的提示词可以直接拿去生图。
     * 与 `reverseSourceNodeId` 的区别是分工 —— 前者标的是**反推卡片**（负责产提示词），
     * 这个标的是**反推产物卡片**（负责拿提示词去生图）。两者不会同时出现在一个节点上。
     */
    reverseResult?: boolean;
    model?: string;
    /**
     * 用户是否在该节点上手动选过模型。
     * 节点模型谁说了算（nodeModelOverride，canvas-node-factory.ts）：
     * ① 手动选过（本标记）→ 节点值；② 媒体节点已生成出产物 → metadata.model 是「这份产物用的模型」，认它；
     * ③ 其余（创建快照）→ 跟随偏好设置里的默认模型。
     */
    modelExplicit?: boolean;
    reasoningEffort?: "auto" | "low" | "medium" | "high" | "xhigh";
    size?: string;
    quality?: string;
    resolution?: string;
    background?: string;
    count?: number;
    textCount?: number;
    seconds?: string;
    vquality?: string;
    generateAudio?: string;
    watermark?: string;
    // 本地 MiniMax-H3 的四个专属控件也要节点级覆盖，形态与上面 vquality/seconds 完全一致。
    videoVeda?: string;
    videoTier?: string;
    videoSeed?: string;
    videoRefMode?: string;
    videoMartialArts?: string;
    videoMotionSpeed?: string;
    audioVoice?: string;
    audioFormat?: string;
    audioSpeed?: string;
    audioInstructions?: string;
    // 本地音频引擎（comfy-audio-*）的三个专属控件，形态与 audioVoice 等完全一致。
    audioLyrics?: string;
    audioSeconds?: string;
    audioSeed?: string;
    references?: string[];
    /**
     * 「图已经在渠道那边生成好、字节却没取回来」时存下的上游图片直链。
     *
     * 存在的意义：这一跳失败是瞬时故障，但出图那笔账已经结了 —— 重试时先按原链再取一次，
     * 不必重新生成（见 `services/api/image.ts` 的 `recoverGeneratedImage`）。
     * 只在失败态有值，成功落图后即清除。直链会过期，过期就当没有、照常重新生成。
     */
    pendingImageUrl?: string;
    naturalWidth?: number;
    naturalHeight?: number;
    /** 该节点是「AI 超分」产物：loading 态下把文案显示为「正在超分中 Xs」而不是「生成中 Xs」。 */
    superResolving?: boolean;
    /** 该节点是「抠图（去背景）」产物：loading 态下把文案显示为「正在抠图中 Xs」。 */
    matting?: boolean;
    /** 该节点是「裁剪」产物：loading 态下把文案显示为「正在裁剪中 Xs」。 */
    cropping?: boolean;
    /** 该图片节点来自「视频截帧」：记录来源视频节点 id。 */
    frameCaptureSourceNodeId?: string;
    /** 逐帧拉片产物：所属拉片组 id 与该镜头的时间范围（标题与溯源用）。 */
    shotAnalysisGroupId?: string;
    shotIndex?: number;
    shotStartMs?: number;
    shotEndMs?: number;
    freeResize?: boolean;
    storageKey?: string;
    mimeType?: string;
    bytes?: number;
    durationMs?: number;
    /**
     * 用户手动「标记」该节点：画布上用与选中一致的蓝边高亮，且持久化在画布文档里。
     * 再次点击工具栏的标记按钮即取消（不是选中态，取消选中不会清掉它）。
     */
    marked?: boolean;
    /** 标记时间（ISO 8601），取消标记时清空。 */
    markedAt?: string;
    /** 节点生成/创建完成的时间（ISO 8601）。 */
    createdAt?: string;
    /**
     * 本轮生成的开始时间（epoch ms）。loading 期间「生成中 Xs」读的就是它。
     *
     * 必须存在节点上、不能用组件内的 `Date.now()`：节点列表会按视口裁剪（`visibleNodes`），
     * 拖动画布把节点移出视野会**卸载组件**，移回来再挂载就从 0 重新计时 —— 表现为
     * 「看到 50s，过一会又从头开始」。存进 metadata 后计时与组件生命周期无关。
     */
    generationStartedAt?: number;
    /** AI 生成耗时（毫秒），仅对 AI 生成的节点有意义。 */
    generationDurationMs?: number;
    /**
     * 该节点正在上传本地文件：画布上用它铺一张闪烁的占位图提示「上传中…」。
     *
     * 预览地址单独放在 `uploadPreview`、**不占用 `content`**，这样：
     * - 上传完成前 `content` 仍是旧值（替换场景下原图不丢），上传成功才被换掉；
     * - 会话级的 `blob:` 地址不会混进画布文档（`dehydrateCanvasImages` 会剥掉它）；
     * - 上传中途刷新/关页时，`resetInterruptedGeneration` 直接清掉这两个字段，
     *   替换场景自动退回原图，新建场景则丢掉这个还没有内容的空节点。
     */
    uploading?: boolean;
    /** 上传中的本地预览地址（`blob:`，仅当前会话有效，不落库）。 */
    uploadPreview?: string;
    /**
     * 字节只在这台机器的浏览器里（服务器 `PUT /api/fs/raw` 重试后仍失败）。
     *
     * 有这个标记时 `content` 保持 `blob:`，`dehydrateCanvasImages` **不会**把它伪造成服务器地址 ——
     * 伪装一次就等于留下一个「卡片在、图空白」的空引用，2026-09 全站那 21 处就是这么攒出来的。
     * 与 `uploading` 的区别：那是还没传完的占位，这是传完了但只落在本机。
     */
    localOnly?: boolean;
    /** 可编辑 SVG 源文件引用（不把数 MB 的 SVG 直接塞进 doc_json）。 */
    svgUrl?: string;
    svgStorageKey?: string;
    groupId?: string;
    // 提示词面板内上传的参考图（图片节点专用）：生成时并入参考图列表，编号图片1..N。
    uploadedImages?: Array<{
        id: string;
        label: string;
        url: string;
        storageKey: string;
        width: number;
        height: number;
        bytes: number;
        mimeType: string;
    }>;
    /** 结构化场景预设 ID（P1-1）。 */
    scenePresetId?: string;
    /** 批量创作表节点（P1-2）。 */
    batchTemplate?: string;
    batchRows?: CanvasBatchRow[];
    /** 角色 / 主体档案卡节点（P1-3）。 */
    characterProfile?: CanvasCharacterProfile;
    /** 分镜脚本表节点（P1-3）。 */
    storyboardScene?: string;
    storyboardRows?: CanvasStoryboardRow[];
    interactive?: boolean; // Plugin node interaction/move state; see CanvasNodeDefinition.interactionToggle.
};

export type CanvasNodeData = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    position: Position;
    width: number;
    height: number;
    metadata?: CanvasNodeMetadata;
};

export type CanvasConnection = {
    id: string;
    fromNodeId: string;
    toNodeId: string;
};

export type CanvasAssistantReference = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    dataUrl?: string;
    storageKey?: string;
    text?: string;
};

export type CanvasAssistantImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    prompt: string;
};

export type CanvasAssistantMessage = {
    id: string;
    role: "user" | "assistant" | "system" | "tool" | "error";
    title?: string;
    text: string;
    meta?: string;
    detail?: unknown;
    references?: CanvasAssistantReference[];
};

export type CanvasAssistantSession = {
    id: string;
    title: string;
    messages: CanvasAssistantMessage[];
    createdAt: string;
    updatedAt: string;
};

export type ConnectionHandle = {
    nodeId: string;
    handleType: "source" | "target";
};

export type SelectionBox = {
    startWorldX: number;
    startWorldY: number;
    currentWorldX: number;
    currentWorldY: number;
    additive: boolean;
    initialSelectedNodeIds: string[];
};

export type ContextMenuState =
    | {
          type: "node";
          x: number;
          y: number;
          nodeId: string;
      }
    | {
          type: "connection";
          x: number;
          y: number;
          connectionId: string;
      };
