import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Group, Video } from "lucide-react";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { recoverGeneratedImage, requestEdit, requestGeneration, requestImageQuestion, resumeImageTask } from "@/services/api/image";
import { requestMultiLayerSplit } from "@/services/api/svg-tools";
import { pruneNodeTaskMap, readNodeTaskMap, rememberNodeTask } from "@/services/api/image-task-state";
import { pruneNodeVideoTaskMap, readNodeVideoHandleMap, rememberNodeVideoTask, type VideoTaskHandle } from "@/services/api/video-task-state";
import { ImageDownloadError } from "@/services/api/image-error";
import { requestAudioGeneration, requestLocalTts, storeGeneratedAudio } from "@/services/api/audio";
import { requestVideoGeneration, resumeVideoGenerationTask, storeGeneratedVideo } from "@/services/api/video";
import { apiPost } from "@/services/api/request";
import type { CharacterWorkshopSubmitPayload } from "@/components/canvas/canvas-character-workshop-dialog";
import { canvasModelsByCapability, defaultConfig, isLocalComfyVideo, modelOptionName, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { downloadCanvasMedia, getCachedImageObjectUrl, imageToDataUrl, resolveImageUrl, storeServerImage, uploadImage } from "@/services/image-storage";
import { acquireHighPriorityNetwork } from "@/lib/canvas/canvas-network-priority";
import { uploadMediaFile } from "@/services/file-storage";
import { nanoid } from "nanoid";
import { getDataUrlByteSize, readImageMeta, readLocalImagePreview, releaseLocalImagePreview } from "@/lib/image-utils";
import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useAssetStore } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { parseUserFeatures } from "@/services/api/auth";
import { cropDataUrl, splitDataUrl, upscaleDataUrl } from "@/lib/canvas/canvas-image-data";
import { buildCanvasResourceReferences } from "@/lib/canvas/canvas-resource-references";
import { fitNodeSize, nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { App, Button, Image, Modal, Segmented } from "antd";
import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import { ActiveConnectionPath, ConnectionPath } from "@/components/canvas/canvas-connections";
import { CanvasConfigComposer } from "@/components/canvas/canvas-config-composer";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { BatchTableNodeContent } from "@/components/canvas/nodes/batch-table-node";
import { CharacterCardNodeContent } from "@/components/canvas/nodes/character-card-node";
import { StoryboardNodeContent } from "@/components/canvas/nodes/storyboard-node";
import { runBatchTableGeneration, runStoryboardFrameGeneration, runStoryboardVideoGeneration } from "@/components/canvas/nodes/canvas-table-runners";
import { CanvasNodeContextMenu } from "@/components/canvas/canvas-context-menu";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import type { CanvasDrawPayload } from "@/components/canvas/canvas-node-draw-dialog";
import type { CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import type { CanvasImageMaterialParams } from "@/components/canvas/canvas-node-material-dialog";
import type { CanvasImageSplitParams } from "@/components/canvas/canvas-node-split-dialog";
import type { CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import type { CanvasImageSuperResolveParams } from "@/components/canvas/canvas-node-super-resolve-dialog";
import type { CanvasImageMattingParams } from "@/components/canvas/canvas-node-matting-dialog";
import type { CanvasLayerSplitParams } from "@/components/canvas/canvas-node-layer-split-dialog";
import type { CanvasOutpaintParams } from "@/components/canvas/canvas-outpaint-dialog";
import {
    aspectRatioFromImageSize,
    buildLayerSplitPrompt,
    buildPlaceholderLayerPlan,
    clampLayerCount,
    isSerialFlowNanoModel,
    layerSplitMultiResolution,
    planImageLayersWithVision,
    supportsNativeMultiLayerSplit,
} from "@/lib/canvas/canvas-layer-split";
import type { ShotAnalysisOptions } from "@/components/canvas/canvas-node-shot-analysis-dialog";
import type { ExtractAudioFormat } from "@/components/canvas/canvas-node-extract-audio-dialog";
const CanvasNodeAngleDialog = lazy(() => import("@/components/canvas/canvas-node-angle-dialog").then((m) => ({ default: m.CanvasNodeAngleDialog })));
const CanvasNodeCropDialog = lazy(() => import("@/components/canvas/canvas-node-crop-dialog").then((m) => ({ default: m.CanvasNodeCropDialog })));
const CanvasNodeDrawDialog = lazy(() => import("@/components/canvas/canvas-node-draw-dialog").then((m) => ({ default: m.CanvasNodeDrawDialog })));
const CanvasNodeMaskEditDialog = lazy(() => import("@/components/canvas/canvas-node-mask-edit-dialog").then((m) => ({ default: m.CanvasNodeMaskEditDialog })));
const CanvasNodeSplitDialog = lazy(() => import("@/components/canvas/canvas-node-split-dialog").then((m) => ({ default: m.CanvasNodeSplitDialog })));
const CanvasNodeUpscaleDialog = lazy(() => import("@/components/canvas/canvas-node-upscale-dialog").then((m) => ({ default: m.CanvasNodeUpscaleDialog })));
const CanvasNodeSuperResolveDialog = lazy(() => import("@/components/canvas/canvas-node-super-resolve-dialog").then((m) => ({ default: m.CanvasNodeSuperResolveDialog })));
const CanvasNodeMattingDialog = lazy(() => import("@/components/canvas/canvas-node-matting-dialog").then((m) => ({ default: m.CanvasNodeMattingDialog })));
const CanvasNodeLayerSplitDialog = lazy(() => import("@/components/canvas/canvas-node-layer-split-dialog").then((m) => ({ default: m.CanvasNodeLayerSplitDialog })));
const CanvasNodeSvgEditorDialog = lazy(() => import("@/components/canvas/canvas-node-svg-editor-dialog").then((m) => ({ default: m.CanvasNodeSvgEditorDialog })));
import type { SvgEditorApplyPayload, SvgExportedLayer } from "@/components/canvas/canvas-node-svg-editor-dialog";
const CanvasOutpaintDialog = lazy(() => import("@/components/canvas/canvas-outpaint-dialog").then((m) => ({ default: m.CanvasOutpaintDialog })));
const CanvasNodeLightingDialog = lazy(() => import("@/components/canvas/canvas-node-lighting-dialog").then((m) => ({ default: m.CanvasNodeLightingDialog })));
const CanvasNodeMaterialDialog = lazy(() => import("@/components/canvas/canvas-node-material-dialog").then((m) => ({ default: m.CanvasNodeMaterialDialog })));
const CanvasNodePanoramaDialog = lazy(() => import("@/components/canvas/canvas-node-panorama-dialog").then((m) => ({ default: m.CanvasNodePanoramaDialog })));
const CanvasNodeFrameCaptureDialog = lazy(() => import("@/components/canvas/canvas-node-frame-capture-dialog").then((m) => ({ default: m.CanvasNodeFrameCaptureDialog })));
const CanvasNodeMediaTrimDialog = lazy(() => import("@/components/canvas/canvas-node-media-trim-dialog").then((m) => ({ default: m.CanvasNodeMediaTrimDialog })));
const CanvasNodeShotAnalysisDialog = lazy(() => import("@/components/canvas/canvas-node-shot-analysis-dialog").then((m) => ({ default: m.CanvasNodeShotAnalysisDialog })));
const CanvasNodeCompareDialog = lazy(() => import("@/components/canvas/canvas-node-compare-dialog").then((m) => ({ default: m.CanvasNodeCompareDialog })));
const CanvasCharacterWorkshopDialog = lazy(() => import("@/components/canvas/canvas-character-workshop-dialog").then((m) => ({ default: m.CanvasCharacterWorkshopDialog })));
const CanvasNodeExtractAudioDialog = lazy(() => import("@/components/canvas/canvas-node-extract-audio-dialog").then((m) => ({ default: m.CanvasNodeExtractAudioDialog })));
const PanoramaViewer = lazy(() => import("@/components/canvas/stages/panorama-viewer").then((module) => ({ default: module.PanoramaViewer })));
import { requestUpscale } from "@/services/api/upscale";
import { requestMatting } from "@/services/api/matting";
import { buildNodeGenerationContext, buildNodeGenerationInputs, buildNodeResponseMessages, hydrateNodeGenerationContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
const CanvasImageEditorDialog = lazy(() => import("@/components/canvas/canvas-image-editor-dialog").then((m) => ({ default: m.CanvasImageEditorDialog })));
import { CanvasNodeHoverToolbar, CanvasNodeInfoModal } from "@/components/canvas/canvas-node-hover-toolbar";
import type { ShortFilmAudioItem, ShortFilmItem, ShortFilmOptions } from "@/components/canvas/canvas-short-film-dialog";
const CanvasShortFilmDialog = lazy(() => import("@/components/canvas/canvas-short-film-dialog").then((m) => ({ default: m.CanvasShortFilmDialog })));
const StoryboardComposeDialog = lazy(() => import("@/components/canvas/storyboard-compose-dialog").then((m) => ({ default: m.StoryboardComposeDialog })));
const FilmWorkbench = lazy(() => import("@/components/canvas/film-workbench").then((module) => ({ default: module.FilmWorkbench })));
import { InfiniteCanvas, type InfiniteCanvasHandle } from "@/components/canvas/infinite-canvas";
import { CanvasLodLayer, type CanvasDragPreview } from "@/components/canvas/canvas-lod-layer";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import {
    CANVAS_CONNECTIONS_THRESHOLD,
    clampZoom,
    computeWorldBounds,
    evaluateLodMode,
    hitTestConnectionAt,
    isViewportInsideBounds,
    NodeSpatialIndex,
    ViewportChannel,
} from "@/lib/canvas/canvas-viewport-engine";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { CanvasNodePromptPanel, type CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { CanvasToolbar } from "@/components/canvas/canvas-toolbar";
import { CanvasMultiSelectBar } from "@/components/canvas/canvas-multi-select-bar";
import { alignNodes, distributeNodes, findNonOverlappingCenter, findNonOverlappingTopLeft, type CanvasAlignAxis, type CanvasDistributeAxis } from "@/lib/canvas/canvas-layout";
import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
const AssetPickerModal = lazy(() => import("@/components/canvas/asset-picker-modal").then((m) => ({ default: m.AssetPickerModal })));
const CanvasSidePanel = lazy(() => import("@/components/canvas/canvas-side-panel").then((m) => ({ default: m.CanvasSidePanel })));
import { useCanvasSidePanelStore } from "@/stores/use-canvas-side-panel-store";
import { toPersistedContentUrl } from "@/lib/canvas/canvas-media-url";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { useAgentStore } from "@/stores/use-agent-store";
import { usePluginManagerStore } from "@/stores/use-plugin-manager-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { applyOpsToProject } from "@/stores/canvas/canvas-patch";
import { useAgentBridge } from "@/pages/canvas/hooks/use-agent-bridge";
import { usePluginHost } from "@/pages/canvas/hooks/use-plugin-host";
import { remapPromptWithCurrentCanvas, withImageReferenceLabels } from "@/lib/image-reference-prompt";
import { buildNodeMentionReferences, createResourceGraphIndex, isCanvasResourceNode, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { applyNodeConfigPatch, audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { consumePendingNodeGen } from "@/lib/canvas/pending-node-gen";
import { consumePendingToolsToCanvas } from "@/lib/canvas/pending-tools-to-canvas";
import { findContainingGroupId, findGroupDropTarget, getConnectionTargetAnchor, normalizeConnection, snapNodesIntoGroup } from "@/lib/canvas/canvas-node-geometry";
import { buildCanvasClipboardPayload, clipboardMediaFiles, clipboardText, hasForeignClipboardContent, isClipboardEditableTarget, isElementRendered, readCanvasClipboard, writeCanvasClipboard, type CanvasClipboardPayload } from "@/lib/canvas/canvas-clipboard";
import { buildCanvasImageGallery, findGalleryIndex } from "@/lib/canvas/canvas-image-gallery";
import { isServerOriginalUrl, prefetchOriginalImage, prefetchViewportOriginalImages } from "@/lib/canvas/prefetch-original-image";
import { BATCH_GRID_GAP, BATCH_GROUP_PADDING, BATCH_MAX_COLUMNS, batchCellSize, batchGridLayout, flattenLegacyBatchNodes } from "@/lib/canvas/canvas-batch-flatten";
import {
    audioExtension,
    buildAngleLabel,
    buildGenerationConfig,
    dehydrateCanvasImages,
    findRetrySourceNode,
    generationReferenceUrls,
    getGenerationCount,
    getInputSummary,
    hydrateAssistantImages,
    hydrateCanvasImages,
    imageExtension,
    isAudioFile,
    isGenerationCanceled,
    normalizeReverseChainPrompts,
    resetInterruptedGeneration,
    resolveMetadataReferences,
    sourceNodeReferenceImages,
} from "@/lib/canvas/canvas-generation-helpers";
import { buildAiAnglePrompt, buildAiLightingPrompt, buildAiMaterialPrompt, buildAiPanoramaPrompt, materialPresets, type AiLightingParams, type AiPanoramaMode } from "@/lib/canvas/canvas-image-edit-prompts";
import { awaitMediaTask, generateShortFilmSegment, probeNodeMedia, submitAnalyzeShotsTask, submitExtractAudioTask, submitFilmExportTask, submitShortFilmComposeTask, submitShortFilmTask, submitTrimAudioTask, submitTrimVideoTask, type ServerPersistedMedia, type ShotAnalysisManifest } from "@/services/api/media-tasks";
import { getNodeDefinition, isBuiltinNodeType as isBuiltinType, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { CanvasEmptyState } from "@/components/canvas/canvas-empty-state";
import { CanvasNodePanelOverlay } from "@/components/canvas/canvas-node-panel-overlay";
import { CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { CanvasTopBar } from "@/components/canvas/canvas-top-bar";
import { ConnectionCreateMenu, NodeCreateMenu, type PendingConnectionCreate } from "@/components/canvas/canvas-create-menus";
import {
    CanvasNodeType,
    type CanvasAssistantImage,
    type CanvasAssistantSession,
    type CanvasConnection,
    type CanvasNodeData,
    type CanvasNodeMetadata,
    type CanvasNodeTypeId,
    type ConnectionHandle,
    type ContextMenuState,
    type Position,
    type SelectionBox,
    type ViewportTransform,
} from "@/types/canvas";
import { emitCanvasEvent, onCanvasEvent } from "@/lib/canvas/canvas-event-bus";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio } from "@/types/media";
import type { WorkflowTemplate, WorkflowTemplateChain } from "@/types/workflow-template";
import { buildChainDraftFromSelection } from "@/lib/canvas/canvas-workflow-template-capture";
const TemplateModal = lazy(() => import("@/components/canvas/template-modal").then((m) => ({ default: m.TemplateModal })));

// Register built-in nodes in the shared registry once when the module loads.
registerBuiltinNodes();

type CanvasClipboard = Pick<CanvasClipboardPayload, "nodes" | "connections">;

type ConnectionDropTarget = {
    nodeId: string | null;
    isNearNode: boolean;
};

type CanvasHistoryEntry = Pick<CanvasClipboard, "nodes" | "connections"> & {
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
};

type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
};

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
// Stable empty reference array prevents `... || []` from invalidating CanvasNode's React.memo on every render.
const EMPTY_REFERENCES: CanvasResourceReference[] = [];
const CONNECTION_HANDLE_HIT_RADIUS = 40;
const CONNECTION_NODE_HIT_PADDING = 32;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

/** 批量生成的 Group 包裹节点（与手动编组同款虚线框）。 */
function groupNode(id: string, title: string, bounds: { x: number; y: number; width: number; height: number }): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Group,
        title,
        position: { x: bounds.x - BATCH_GROUP_PADDING, y: bounds.y - BATCH_GROUP_PADDING },
        width: bounds.width + BATCH_GROUP_PADDING * 2,
        height: bounds.height + BATCH_GROUP_PADDING * 2,
        metadata: {},
    };
}

export default function CanvasPage() {
    const [mounted, setMounted] = useState(false);

    useEffect(() => {
        setMounted(true);
    }, []);

    if (!mounted) return <CanvasRefreshShell />;

    return <InfiniteCanvasPage />;
}

function InfiniteCanvasPage() {
    const { message, modal } = App.useApp();
    const { t, i18n } = useTranslation();
    // Subscribe to the registry version so plugin registration changes rerender the canvas.
    const nodeRegistryVersion = useNodeRegistryVersion((state) => state.version);
    const params = useParams<{ id: string }>();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const projectId = params.id || "";
    const localAgentConnected = useAgentStore((state) => state.connected);
    const localAgentActivity = useAgentStore((state) => state.activity);
    const localAgentEnabled = useAgentStore((state) => state.enabled);
    const agentPanelOpen = useAgentStore((state) => state.panelOpen);
    const toggleAgentPanel = useAgentStore((state) => state.togglePanel);
    const openAgentPanel = useAgentStore((state) => state.openPanel);
    const containerRef = useRef<HTMLDivElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const uploadTargetRef = useRef<{ nodeId?: string; position?: Position } | null>(null);
    // 内存兜底：系统剪贴板写入失败（浏览器拒绝自定义类型 / execCommand 不可用）时仍能在本页粘贴。
    // 它**不再是唯一来源** —— 判断优先级由 paste 事件里的剪贴板内容决定，见 handlePaste。
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    /** copy 事件里的「本次是画布复制」时间戳：只有它在窗口期内才把节点写进系统剪贴板。 */
    const canvasCopyAtRef = useRef(0);
    /** 光标所在的画布坐标，粘贴时贴到这里（Figma 手感）；从未移动过鼠标时为 null → 退回画布中心。 */
    const pointerWorldRef = useRef<Position | null>(null);
    const historyRef = useRef<{ past: CanvasHistoryEntry[]; future: CanvasHistoryEntry[] }>({ past: [], future: [] });
    const lastHistoryRef = useRef<CanvasHistoryEntry | null>(null);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const viewportSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const applyingHistoryRef = useRef(false);
    const historyPausedRef = useRef(false);
    const didInitialCenterRef = useRef(false);
    const rafRef = useRef<number | null>(null);
    const nodeDraggingRef = useRef(false);
    const dragRef = useRef<{
        isDraggingNode: boolean;
        hasMoved: boolean;
        startX: number;
        startY: number;
        initialSelectedNodes: { id: string; x: number; y: number }[];
    }>({
        isDraggingNode: false,
        hasMoved: false,
        startX: 0,
        startY: 0,
        initialSelectedNodes: [],
    });

    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const cleanupAssetImages = useAssetStore((state) => state.cleanupImages);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const createProject = useCanvasStore((state) => state.createProject);
    const openProject = useCanvasStore((state) => state.openProject);
    const ensureProjectLoaded = useCanvasStore((state) => state.ensureProjectLoaded);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const recordViewport = useCanvasStore((state) => state.recordViewport);
    const renameProject = useCanvasStore((state) => state.renameProject);
    const deleteProjects = useCanvasStore((state) => state.deleteProjects);
    const currentProject = useCanvasStore((state) => state.projects.find((project) => project.id === projectId));
    const projectSaveStatus = useCanvasStore((state) => (projectId ? state.saveStatuses[projectId] : undefined));
    const saveConflict = useCanvasStore((state) => (projectId ? state.saveConflicts[projectId] : undefined));
    const resolveConflictWithLocal = useCanvasStore((state) => state.resolveConflictWithLocal);
    const subscribeProjectRebase = useCanvasStore((state) => state.subscribeProjectRebase);
    const conflictPromptShownAt = useRef<string>("");
    // 保存被服务端拒了（别处也改过）：当场让本人选，不替他决定谁赢 —— 自动保存已暂停，两边都不会丢。
    useEffect(() => {
        if (!saveConflict || !projectId) return;
        if (conflictPromptShownAt.current === saveConflict.at) return;
        conflictPromptShownAt.current = saveConflict.at;
        modal.confirm({
            title: t("canvas.project.conflictTitle"),
            content: t("canvas.project.conflictBody", { title: saveConflict.copyTitle }),
            okText: t("canvas.project.conflictReload"),
            cancelText: t("canvas.project.conflictOverwrite"),
            maskClosable: false,
            // ⚠️ 必须关掉 ESC：确认框里 ESC 等于点「取消」，而这里的"取消"是**用我这版覆盖对方**。
            // 上一版没关，谁顺手按一下 ESC 就把别处的劳动抹掉了（2026-10-02 实测刷出 10 份副本）。
            keyboard: false,
            onOk: () => {
                window.location.reload();
            },
            onCancel: () => resolveConflictWithLocal(projectId),
        });
    }, [modal, projectId, resolveConflictWithLocal, saveConflict, t]);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [nodes, setNodes] = useState<CanvasNodeData[]>([]);
    const [connections, setConnections] = useState<CanvasConnection[]>([]);
    const [chatSessions, setChatSessions] = useState<CanvasAssistantSession[]>([]);
    const [activeChatId, setActiveChatId] = useState<string | null>(null);
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, k: 1 });
    const [canvasTool, setCanvasTool] = useState<"select" | "pan">("pan");
    const [size, setSize] = useState({ width: 1200, height: 720 });
    const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
    const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
    const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
    const [connectingParams, setConnectingParams] = useState<ConnectionHandle | null>(null);
    const [connectionTargetNodeId, setConnectionTargetNodeId] = useState<string | null>(null);
    const [pendingConnectionCreate, setPendingConnectionCreate] = useState<PendingConnectionCreate | null>(null);
    const [mouseWorld, setMouseWorld] = useState<Position>({ x: 0, y: 0 });
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    // 工作流模板弹窗：右上角按钮进「浏览」；右键「保存为工作流模板」带着选中链路草稿直达「保存」视图
    const [templateModalOpen, setTemplateModalOpen] = useState(false);
    const [templateChainDraft, setTemplateChainDraft] = useState<WorkflowTemplateChain | null>(null);
    const [nodeCreatePosition, setNodeCreatePosition] = useState<Position | null>(null);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [isMiniMapOpen, setIsMiniMapOpen] = useState(false);
    const [backgroundMode, setBackgroundMode] = useState<CanvasBackgroundMode>("lines");
    const [showImageInfo, setShowImageInfo] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const assetPickerTargetRef = useRef<
        | null
        | { kind: "batchRow"; nodeId: string; rowId: string }
        | { kind: "characterSlot"; nodeId: string; slotIdx: number }
    >(null);
    const [projectLoaded, setProjectLoaded] = useState(false);
    // 图片节点的 content 是否已解析完（hydrateCanvasImages 跑完）。视口预热要等它，
    // 否则本地 IndexedDB 命中的那些图此刻还是服务器 URL 形态，会被当成「没热过」白拉一趟。
    const [imagesResolved, setImagesResolved] = useState(false);
    const [toolbarNodeId, setToolbarNodeId] = useState<string | null>(null);
    const [nodeImageSettingsOpen, setNodeImageSettingsOpen] = useState(false);
    const [dialogNodeId, setDialogNodeId] = useState<string | null>(null);
    const [infoNodeId, setInfoNodeId] = useState<string | null>(null);
    const setPluginManagerOpen = usePluginManagerStore((state) => state.setOpen);
    const [cropNodeId, setCropNodeId] = useState<string | null>(null);
    /** 「编辑图片」弹窗：内嵌 Filerobot 编辑器，保存后生成新节点（不动源图）。 */
    const [imageEditorNodeId, setImageEditorNodeId] = useState<string | null>(null);
    const [maskEditNodeId, setMaskEditNodeId] = useState<string | null>(null);
    // 局部修改弹窗里用户选的模型（2026-11-11 用户报障「无法选择模型」）。空串 = 没选过，
    // 沿用 buildGenerationConfig 的节点/全局默认，与改动前行为一致。
    const [maskEditDialogModel, setMaskEditDialogModel] = useState("");
    const [drawDialogOpen, setDrawDialogOpen] = useState(false);
    const [splitNodeId, setSplitNodeId] = useState<string | null>(null);
    const [upscaleNodeId, setUpscaleNodeId] = useState<string | null>(null);
    const [superResolveNodeId, setSuperResolveNodeId] = useState<string | null>(null);
    const [mattingNodeId, setMattingNodeId] = useState<string | null>(null);
    const [layerSplitNodeId, setLayerSplitNodeId] = useState<string | null>(null);
    const [svgEditorNodeId, setSvgEditorNodeId] = useState<string | null>(null);
    const [outpaintNodeId, setOutpaintNodeId] = useState<string | null>(null);
    // 扩图弹窗里用户选的模型（与遮罩编辑同一语义）：打开时回显节点/全局默认，用户改过就覆盖本次请求。
    const [outpaintDialogModel, setOutpaintDialogModel] = useState("");
    // 扩图弹窗的质量/分辨率档位默认值（同样取节点当前生效配置）。
    const [outpaintDialogQuality, setOutpaintDialogQuality] = useState("auto");
    const [outpaintDialogResolution, setOutpaintDialogResolution] = useState("auto");
    const [angleNodeId, setAngleNodeId] = useState<string | null>(null);
    const [lightingNodeId, setLightingNodeId] = useState<string | null>(null);
    const [materialNodeId, setMaterialNodeId] = useState<string | null>(null);
    const [panoramaNodeId, setPanoramaNodeId] = useState<string | null>(null);
    const [captureFrameNodeId, setCaptureFrameNodeId] = useState<string | null>(null);
    const [trimVideoNodeId, setTrimVideoNodeId] = useState<string | null>(null);
    const [shortFilmOpen, setShortFilmOpen] = useState(false);
    const [composeStoryboardNodeId, setComposeStoryboardNodeId] = useState<string | null>(null);
    const [shortFilmBusy, setShortFilmBusy] = useState(false);
    const [shortFilmProgress, setShortFilmProgress] = useState("");
    const [filmWorkbenchOpen, setFilmWorkbenchOpen] = useState(false);
    const [trimAudioNodeId, setTrimAudioNodeId] = useState<string | null>(null);
    const [extractAudioNodeId, setExtractAudioNodeId] = useState<string | null>(null);
    const [analyzeShotsNodeId, setAnalyzeShotsNodeId] = useState<string | null>(null);
    const [compareNodeId, setCompareNodeId] = useState<string | null>(null);
    const [characterWorkshopNodeId, setCharacterWorkshopNodeId] = useState<string | null>(null);
    const [panoramaViewNodeId, setPanoramaViewNodeId] = useState<string | null>(null);
    const [panoramaViewMode, setPanoramaViewMode] = useState<"sphere" | "cylinder">("sphere");
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [previewImageId, setPreviewImageId] = useState<string | null>(null);
    const [customPreview, setCustomPreview] = useState<{ items: Array<{ src: string; alt?: string }>; current: number } | null>(null);
    const [titleEditing, setTitleEditing] = useState(false);
    const [titleDraft, setTitleDraft] = useState("");
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [isNodeResizing, setIsNodeResizing] = useState(false);
    const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);
    /** 批量生成组 id 的序号：同一源节点短时间内连续生成多个批次时，组的 id 不相撞。 */
    const batchGroupIdRef = useRef(0);

    const nodesRef = useRef(nodes);
    const connectionsRef = useRef(connections);
    const selectedNodeIdsRef = useRef(selectedNodeIds);
    const viewportRef = useRef(viewport);
    const viewportScaleRef = useRef(viewport.k);
    const sizeRef = useRef(size);
    sizeRef.current = size;
    const canvasHandleRef = useRef<InfiniteCanvasHandle | null>(null);
    const viewportChannel = useMemo(() => new ViewportChannel({ x: 0, y: 0, k: 1 }), []);
    const domNodesLayerRef = useRef<HTMLDivElement | null>(null);
    const lodRedrawRef = useRef<(() => void) | null>(null);
    const [lodMode, setLodMode] = useState(false);
    const lodRenderNodesRef = useRef(false);
    const lodRenderConnectionsRef = useRef(false);
    const lastDomSyncAtRef = useRef(0);
    const minimapCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const marqueeRafRef = useRef<number | null>(null);
    const pendingMarqueeEventRef = useRef<{ clientX: number; clientY: number; buttons: number } | null>(null);
    const dragPreviewRef = useRef<CanvasDragPreview>(null);
    const dragIdsRef = useRef<Set<string>>(new Set());
    const dragDomCacheRef = useRef<Array<{ el: HTMLElement; x: number; y: number }>>([]);
    const dragSvgCacheRef = useRef<Array<{ paths: NodeListOf<SVGPathElement>; from: CanvasNodeData; to: CanvasNodeData; moveFrom: boolean; moveTo: boolean }>>([]);
    const dragGroupSnapshotRef = useRef<CanvasNodeData[]>([]);
    const dragDropGroupIdRef = useRef<string | null>(null);
    const skipNextPersistRef = useRef(false);
    const sidePanelMounted = useCanvasSidePanelStore((state) => state.panelMounted);
    useEffect(() => {
        useCanvasSidePanelStore.getState().resetPanel();
    }, []);
    const focusAnimRef = useRef<number | null>(null);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => Promise<void>) | null>(null);
    const connectingParamsRef = useRef(connectingParams);
    const connectionTargetNodeIdRef = useRef(connectionTargetNodeId);
    const selectionBoxRef = useRef(selectionBox);
    const pendingConnectionCreateRef = useRef(pendingConnectionCreate);
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());

    const createHistoryEntry = useCallback(
        (): CanvasHistoryEntry => ({
            nodes: nodesRef.current,
            connections: connectionsRef.current,
            chatSessions,
            activeChatId,
            backgroundMode,
            showImageInfo,
        }),
        [activeChatId, backgroundMode, chatSessions, showImageInfo],
    );

    const cleanupCanvasFiles = useCallback(
        (extra?: unknown) => {
            cleanupAssetImages({ extra, history: historyRef.current, lastHistory: lastHistoryRef.current });
        },
        [cleanupAssetImages],
    );

    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        const previous = generationRequestsRef.current.get(targetNodeId);
        if (previous?.controller !== controller) previous?.controller.abort();
        generationRequestsRef.current.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller });
        return controller;
    }, []);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller === controller) generationRequestsRef.current.delete(targetNodeId);
    }, []);

    /**
     * 生图/改图请求的统一 options：带上 `onGenerationTask`，提交一成功就把 taskId 记进本机映射。
     *
     * 「停止」不需要额外接线：本地 `controller.abort()` 会让 `image.ts` 的轮询捕获取消，
     * 由那里去调 `/api/canvas/cancel-generation` 掐上游（不掐就等于点了停止还照样扣钱）。
     */
    const generationTaskOptions = useCallback(
        (controller: AbortController, targetNodeId: string) => ({
            signal: controller.signal,
            persistCanvasId: projectId,
            onGenerationTask: (taskId: string) => rememberNodeTask(projectId, targetNodeId, taskId),
        }),
        [projectId],
    );

    /**
     * 视频请求的统一 options：**拿到任务 id 那一刻**就把句柄记进本机映射（不是等出片之后）。
     *
     * 服务端两条视频轨（内置网关、本地 MiniMax-H3）都是建完任务就 `void runVideoTask()`，脱离这条
     * HTTP 连接在后台跑，所以刷新/关页根本掐不断它，丢的一直是前端那份 id。
     * 「停止」不用额外接线：abort 掐的是本页轮询，服务端那条本来就跑完了。
     */
    const videoGenerationOptions = useCallback(
        (controller: AbortController, targetNodeId: string) => ({
            signal: controller.signal,
            persistCanvasId: projectId,
            onGenerationTask: (task: VideoTaskHandle) => rememberNodeVideoTask(projectId, targetNodeId, task),
        }),
        [projectId],
    );

    const resumedTasksRef = useRef(new Set<string>());

    /**
     * 续跑一个**已提交**的任务（刷新 / 重开画布后用，凭本机映射里的 taskId）。
     *
     * 落图字段逐条照 `handleGenerateNode` 的成功分支抄（2689 那段），只多一处不同：
     * 尺寸**收缩进节点已有的格子**、不改位置 —— 续跑发生在刷新之后，邻居都已就位，
     * 这时涨出去就会压到别人（与「批量格子」同一套几何）。
     */
    const resumeGenerationTask = useCallback(
        async (nodeId: string, taskId: string) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            const startedAt = Number(node.metadata?.generationStartedAt) || Date.now();
            const controller = startGenerationRequest(nodeId, nodeId, nodeId);
            try {
                // 一个任务 = 一次请求（画布批量是每张一个任务），返回形态与 requestGeneration 一致
                const [image] = await resumeImageTask(taskId, { signal: controller.signal, persistCanvasId: projectId });
                if (!image) throw new Error(t("apiErrors.noImageReturned"));
                const uploaded = image.serverPersisted ? await storeServerImage(image.serverPersisted) : await uploadImage(image.dataUrl, { compress: false });
                const size = fitNodeSize(uploaded.width || node.width, uploaded.height || node.height, node.width, node.height);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id !== nodeId
                            ? item
                            : {
                                  ...item,
                                  ...size,
                                  metadata: {
                                      ...item.metadata,
                                      content: uploaded.url,
                                      storageKey: uploaded.storageKey,
                                      naturalWidth: uploaded.width,
                                      naturalHeight: uploaded.height,
                                      bytes: uploaded.bytes,
                                      mimeType: uploaded.mimeType,
                                      status: NODE_STATUS_SUCCESS,
                                      errorDetails: undefined,
                                      pendingImageUrl: undefined,
                                      generationDurationMs: Date.now() - startedAt,
                                  },
                              },
                    ),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === nodeId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(nodeId, controller);
            }
        },
        [finishGenerationRequest, projectId, startGenerationRequest, t],
    );

    /**
     * 续跑一条**已提交**的视频（刷新 / 重开画布后用，凭本机映射里的句柄）。
     *
     * 落节点字段逐条照 `handleGenerateNode` 的视频成功分支抄，三处刻意不同：
     * 1. 尺寸收缩进节点已有的格子、**不改位置** —— 续跑发生在刷新之后，邻居都已就位，涨出去会压到别人；
     * 2. prompt / size / seconds / vquality 这些参数**不回写** —— 节点建的时候就存了本次的，
     *    回写只会拿当前面板的值把本次记录覆盖掉（续跑期间用户完全可能已经改了面板）；
     * 3. `createdAt` 保住建节点那一刻的 —— 与成功分支同一口径，生成日期不该等于完成时间。
     */
    const resumeVideoGeneration = useCallback(
        async (nodeId: string, handle: VideoTaskHandle) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            const startedAt = Number(node.metadata?.generationStartedAt) || Date.now();
            const controller = startGenerationRequest(nodeId, nodeId, nodeId);
            try {
                // model 取句柄里那个，不取节点的：节点 metadata.model 只有在用户手动选过模型时才参与解析
                // （modelExplicit），否则 buildGenerationConfig 会按偏好设置里的默认模型**重新解析**一遍 ——
                // 续跑要接着问的恰恰是当初提交的那个模型。
                const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "video"), model: handle.model };
                const result = await resumeVideoGenerationTask(generationConfig, handle, { signal: controller.signal });
                const video = await storeGeneratedVideo(result);
                const size = fitNodeSize(video.width || node.width, video.height || node.height, node.width, node.height);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id !== nodeId
                            ? item
                            : {
                                  ...item,
                                  ...size,
                                  metadata: {
                                      ...item.metadata,
                                      ...videoMetadata(video),
                                      createdAt: item.metadata?.createdAt || new Date().toISOString(),
                                      generationDurationMs: Date.now() - startedAt,
                                      errorDetails: undefined,
                                      // 引擎自报的诊断行（本地 MiniMax-H3 才有）：与成功分支同样「没有就清掉」，
                                      // 不能留着上一次换引擎之前的账。
                                      engineNote: result.engineNote || "",
                                  },
                              },
                    ),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === nodeId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(nodeId, controller);
            }
        },
        [effectiveConfig, finishGenerationRequest, startGenerationRequest, t],
    );

    // 载入完成后，把「还在等任务」的 loading 节点挂回轮询。没有这条，任务化就只是
    // 「服务端别掐了但前端仍然报中断」——白改。
    useEffect(() => {
        if (!projectLoaded) return;
        const aliveNodeIds = new Set(nodesRef.current.map((item) => item.id));
        pruneNodeTaskMap(projectId, aliveNodeIds);
        pruneNodeVideoTaskMap(projectId, aliveNodeIds);
        const imageTasks = readNodeTaskMap(projectId);
        const videoTasks = readNodeVideoHandleMap(projectId);
        nodesRef.current.forEach((node) => {
            if (node.metadata?.status !== NODE_STATUS_LOADING || resumedTasksRef.current.has(node.id)) return;
            // 按节点类型认领，不按「哪张表里有 id」：登记点各自只写自己那条轨，所以顺序本不会有歧义，
            // 但认领条件写成类型判断，才挡得住一张表被外部/旧数据塞进别的类型节点 id 的情况。
            const handle = node.type === CanvasNodeType.Video ? videoTasks[node.id] : undefined;
            const taskId = node.type === CanvasNodeType.Video ? undefined : imageTasks[node.id];
            if (!handle && !taskId) return;
            resumedTasksRef.current.add(node.id);
            const run = handle ? resumeVideoGeneration(node.id, handle) : resumeGenerationTask(node.id, taskId as string);
            void run.finally(() => resumedTasksRef.current.delete(node.id));
        });
    }, [projectLoaded, projectId, resumeGenerationTask, resumeVideoGeneration]);

    const stopGenerationByRunningId = useCallback((runningId: string) => {
        const affectedNodeIds = new Set<string>();
        generationRequestsRef.current.forEach((request) => {
            if (request.runningNodeId !== runningId) return;
            request.controller.abort();
            generationRequestsRef.current.delete(request.targetNodeId);
            affectedNodeIds.add(request.targetNodeId);
            affectedNodeIds.add(request.originNodeId);
        });
        setRunningNodeId((current) => (current === runningId ? null : current));
        if (!affectedNodeIds.size) return;
        // 中断的子节点标成 error（带「请求已取消」），用户可以单独重试其中任意一张。
        setNodes((prev) =>
            prev.map((node) =>
                affectedNodeIds.has(node.id) && node.metadata?.status === NODE_STATUS_LOADING
                    ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } }
                    : node,
            ),
        );
    }, [t]);

    const confirmStopGeneration = useCallback(
        (nodeId: string) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            const isVideoGeneration =
                node?.type === CanvasNodeType.Video ||
                (node?.type === CanvasNodeType.Config && node.metadata?.generationMode === "video");
            if (isVideoGeneration) {
                message.info(t("canvas.promptPanel.videoCancelDisabledTip"));
                return;
            }
            modal.confirm({
                title: t("canvas.projectPage.stopTitle"),
                content: t("canvas.projectPage.stopDescription"),
                okText: t("canvas.projectPage.stop"),
                cancelText: t("canvas.projectPage.continue"),
                okButtonProps: { danger: true },
                onOk: () => stopGenerationByRunningId(nodeId),
            });
        },
        [message, modal, stopGenerationByRunningId, t],
    );

    useEffect(() => {
        if (!hydrated) return;
        setProjectLoaded(false);
        setImagesResolved(false);
        const existing = openProject(projectId);
        if (!existing) {
            navigate("/canvas", { replace: true });
            return;
        }

        // 水合/按需拉取是异步的，期间用户可能切走画布或组件卸载。
        // disposed 在 cleanup 里置位，await 后逐段早退。
        let disposed = false;

        const restore = async () => {
            const project = existing.docLoaded === false ? await ensureProjectLoaded(projectId) : existing;
            if (disposed) return;
            if (!project) {
                navigate("/canvas", { replace: true });
                return;
            }
            // 任务化：本机映射里还留着句柄的 loading 节点**不判中断**（服务端仍在出图/出片），
            // 由上面那条载入 effect 挂回轮询。判据只认「有句柄」这一条正向依据。
            // 两张表都要看：生图存的是 taskId，视频存的是整条 handle，认领条件与载入 effect 一致按类型分。
            const imageTasks = readNodeTaskMap(projectId);
            const videoTasks = readNodeVideoHandleMap(projectId);
            const resumableNodeIds = new Set(project.nodes.filter((node) => node.metadata?.status === NODE_STATUS_LOADING && Boolean((node.type === CanvasNodeType.Video ? videoTasks[node.id] : imageTasks[node.id]))).map((node) => node.id));
            // 旧「单节点装 images[]」的批量节点在读档时摊平成真节点编组（确定性 id + 幂等，双端各自迁移可按 id 合并）。
            const restoredRaw = flattenLegacyBatchNodes(resetInterruptedGeneration(project.nodes, resumableNodeIds));
            const normalizedNodes = normalizeReverseChainPrompts(restoredRaw, project.connections);
            // 首屏非阻塞出画面：先把带 storageKey 的非 localOnly 节点规范为持久 URL（节点渲染自动走缩略图），
            // 立即铺开画布，不再阻塞在几百次 IndexedDB 事务上；随后后台增量回填本地 blob: 缓存与历史 data URL。
            const initialNodes = normalizedNodes.map((node) => {
                const content = node.metadata?.content;
                if (!content || !node.metadata?.storageKey || node.metadata?.localOnly) return node;
                const persisted = toPersistedContentUrl(content, node.metadata.storageKey, node.metadata.localOnly);
                if (persisted === content) return node;
                return { ...node, metadata: { ...node.metadata, content: persisted } };
            });
            const initialSessions = project.chatSessions || [];

            setNodes(initialNodes);
            setConnections(project.connections);
            setChatSessions(initialSessions);
            setActiveChatId(project.activeChatId || null);
            setBackgroundMode(project.backgroundMode);
            setShowImageInfo(project.showImageInfo || false);
            const initVp = project.viewport;
            const initK = clampZoom(initVp.k);
            const initW = sizeRef.current.width || (typeof window !== "undefined" ? window.innerWidth : 1280);
            const initH = sizeRef.current.height || (typeof window !== "undefined" ? window.innerHeight : 800);
            const initLeft = -initVp.x / initK;
            const initTop = -initVp.y / initK;
            const initRight = initLeft + initW / initK;
            const initBottom = initTop + initH / initK;
            let initVisibleCount = 0;
            for (let i = 0; i < initialNodes.length; i++) {
                const n = initialNodes[i];
                if (n.position.x + n.width > initLeft && n.position.x < initRight && n.position.y + n.height > initTop && n.position.y < initBottom) {
                    initVisibleCount++;
                    if (initVisibleCount >= 128) break;
                }
            }
            const initialLod = evaluateLodMode({
                wasLod: false,
                scale: initK,
                visibleNodeCount: initVisibleCount,
                totalNodeCount: initialNodes.length,
                isInteracting: false,
            });
            lodRenderNodesRef.current = initialLod;
            lodRenderConnectionsRef.current = initialLod || project.connections.length > CANVAS_CONNECTIONS_THRESHOLD;
            setLodMode(initialLod);
            didInitialCenterRef.current = true;
            setViewport(initVp);
            viewportChannel.emit(initVp, false);
            canvasHandleRef.current?.setImmediate(initVp, false);
            historyRef.current = { past: [], future: [] };
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
            lastHistoryRef.current = {
                nodes: initialNodes,
                connections: project.connections,
                chatSessions: initialSessions,
                activeChatId: project.activeChatId || null,
                backgroundMode: project.backgroundMode,
                showImageInfo: project.showImageInfo || false,
            };
            skipNextPersistRef.current = true;
            setProjectLoaded(true);

            // 后台增量水合图片/媒体节点（命中本地 IndexedDB 时将 content 升级为秒开 blob:，老 data:image/ 补上传落库）
            const hydratedNodes = await hydrateCanvasImages(initialNodes);
            if (disposed) return;

            const updatesById = new Map<string, { beforeContent?: string; nextMetadata: CanvasNodeMetadata }>();
            let needsPersist = false;
            for (let i = 0; i < initialNodes.length; i++) {
                const before = initialNodes[i];
                const after = hydratedNodes[i];
                if (!after || before === after) continue;
                if (before.metadata?.content !== after.metadata?.content || before.metadata?.storageKey !== after.metadata?.storageKey) {
                    if (before.metadata?.content?.startsWith("data:image/")) needsPersist = true;
                    updatesById.set(before.id, { beforeContent: before.metadata?.content, nextMetadata: after.metadata || {} });
                }
            }
            if (updatesById.size > 0) {
                if (!needsPersist) skipNextPersistRef.current = true;
                setNodes((prev) => {
                    let changed = false;
                    const next = prev.map((node) => {
                        const patch = updatesById.get(node.id);
                        if (!patch) return node;
                        // 若用户在水合期间已经修改了该节点内容，保留用户新值不回滚
                        if (node.metadata?.content !== patch.beforeContent) return node;
                        changed = true;
                        return { ...node, metadata: { ...node.metadata, ...patch.nextMetadata } };
                    });
                    if (changed && lastHistoryRef.current) {
                        lastHistoryRef.current = { ...lastHistoryRef.current, nodes: next };
                    }
                    return changed ? next : prev;
                });
            }
            setImagesResolved(true);

            // 助手历史图片同样后台水合，不阻塞画布首屏与交互
            if (initialSessions.length > 0) {
                const restoredSessions = await hydrateAssistantImages(initialSessions);
                if (disposed) return;
                if (restoredSessions !== initialSessions) {
                    skipNextPersistRef.current = true;
                    setChatSessions(restoredSessions);
                    if (lastHistoryRef.current) {
                        lastHistoryRef.current = { ...lastHistoryRef.current, chatSessions: restoredSessions };
                    }
                }
            }
        };
        void restore();

        return () => {
            disposed = true;
        };
    }, [ensureProjectLoaded, hydrated, navigate, openProject, projectId]);

    /**
     * 卸载时掐断所有在途生成请求。
     *
     * 此前只有「点停止」和「请求正常结束」两条路会 abort（stopGenerationByRunningId /
     * finishGenerationRequest）。切到别的画布、返回列表后，进行中的 requestGeneration /
     * requestEdit 会继续跑，随后的 uploadImage 还会写服务端 + IndexedDB，`.then` 里的
     * setNodes 落在已卸载组件上 —— 既浪费上游额度，又造成竞态。
     *
     * 这里只 abort，不 setState（组件已卸载），也不清 generationRequestsRef：清理交给
     * 各自请求的 finishGenerationRequest，避免与正在收尾的请求互相踩。
     */
    const unmountAbortTimerRef = useRef<number | null>(null);
    useEffect(() => {
        // 开发期 StrictMode 会「挂载 → 卸载 → 再挂载」，全在同一 tick 内完成。若 cleanup 里
        // 立刻 abort，上面那条续跑 effect 刚登记的控制器会被误杀，而 `resumedTasksRef` 又
        // 已经把节点标成「已认领」，再挂载时不再补跑 —— 结果刷新后任务直接断掉。
        // 推迟一拍：真卸载时定时器照常触发；StrictMode 再挂载会先把它清掉。
        if (unmountAbortTimerRef.current !== null) {
            window.clearTimeout(unmountAbortTimerRef.current);
            unmountAbortTimerRef.current = null;
        }
        return () => {
            unmountAbortTimerRef.current = window.setTimeout(() => {
                unmountAbortTimerRef.current = null;
                generationRequestsRef.current.forEach((request) => {
                    try {
                        request.controller.abort();
                    } catch (_) {
                        /* 已经 abort 过的忽略 */
                    }
                });
            }, 0);
        };
    }, []);

    useEffect(() => {
        if (!projectLoaded || !["new", "recent", "choose"].includes(searchParams.get("mode") || "")) return;
        if (!searchParams.has("agentUrl")) openAgentPanel();

        // 创作页（Dashboard）提交的 prompt 预填：写 store 供 Agent 面板显示，并清掉暂存；
        // 同步递增 autoSubmitTick 通知面板（条件满足时引擎=web + 已配模型 → 自动 send，自循环生成图节点）。
        const pending = (() => {
            try { return sessionStorage.getItem("rasgo:pending-composer-prompt") || ""; } catch { return ""; }
        })();
        console.log("[autosubmit] mode effect fired, pending =", JSON.stringify(pending), "mode =", searchParams.get("mode"), "projectLoaded =", projectLoaded);
        if (pending) {
            useAgentStore.setState((state) => ({ prompt: pending, autoSubmitTick: state.autoSubmitTick + 1 }));
            console.log("[autosubmit] tick incremented");
            try { sessionStorage.removeItem("rasgo:pending-composer-prompt"); } catch { /* ignore */ }
        }
    }, [openAgentPanel, projectLoaded, searchParams]);

    useEffect(() => {
        if (!projectLoaded || applyingHistoryRef.current || historyPausedRef.current) return;
        const next = createHistoryEntry();
        const previous = lastHistoryRef.current;
        if (
            previous?.nodes === next.nodes &&
            previous.connections === next.connections &&
            previous.chatSessions === next.chatSessions &&
            previous.activeChatId === next.activeChatId &&
            previous.backgroundMode === next.backgroundMode &&
            previous.showImageInfo === next.showImageInfo
        )
            return;

        if (historyCommitTimerRef.current) clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = setTimeout(() => {
            const current = createHistoryEntry();
            const last = lastHistoryRef.current;
            if (!last) return;
            // 大画布（>500 节点）收敛撤销栈深度至 25 步，减少删除/回收扫描与内存占用。
            const maxPast = current.nodes.length > 500 ? 24 : 49;
            historyRef.current.past = [...historyRef.current.past.slice(-maxPast), last];
            historyRef.current.future = [];
            setHistoryState({ canUndo: true, canRedo: false });
            lastHistoryRef.current = current;
            historyCommitTimerRef.current = null;
        }, 180);

        return () => {
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
        };
    }, [activeChatId, backgroundMode, chatSessions, connections, createHistoryEntry, nodes, projectLoaded, showImageInfo]);

    /**
     * 字节只在这台浏览器里（上传服务器重试后仍失败）时提示一次。
     *
     * 挂在保存这条收口上而不是十几个上传点：这一刻才是风险成真的时刻 —— 文档一旦记下这个节点，
     * 别人打开、或本人清了站点数据，就只剩一张空白卡（2026-09 全站 21 处空引用就是这么攒的）。
     * 按节点 id 去重，否则 400ms 防抖会把提示刷屏。
     */
    const localOnlyWarnedRef = useRef(new Set<string>());
    useEffect(() => {
        const pending = nodes.filter((node) => node.metadata?.localOnly && !localOnlyWarnedRef.current.has(node.id));
        if (!pending.length) return;
        pending.forEach((node) => localOnlyWarnedRef.current.add(node.id));
        message.warning(t("canvas.projectPage.localOnlyWarning"), 8);
    }, [message, nodes, t]);

    useEffect(() => {
        if (!projectLoaded || historyPausedRef.current) return;
        if (skipNextPersistRef.current) {
            skipNextPersistRef.current = false;
            return;
        }
        // 写库前把会话级 blob: URL 还原成服务器 URL —— 否则本地缓存命中的那批图会把
        // `blob:http://host/<uuid>` 存进文档（实测库里 744 个节点有 378 个是这种），
        // 换浏览器/换 origin 打开就是裂图，导出与外部工具也拿不到。见 dehydrateCanvasImages。
        updateProject(projectId, { nodes: dehydrateCanvasImages(nodes), connections, chatSessions, activeChatId, backgroundMode, showImageInfo });
    }, [activeChatId, backgroundMode, chatSessions, connections, nodes, projectId, projectLoaded, showImageInfo, updateProject]);

    // 多端并发自动 rebase 成功后，无回环合入远端增量 ops（不丢失本地未冲突改动）。
    useEffect(() => {
        if (!projectLoaded || !projectId) return;
        return subscribeProjectRebase(projectId, (remoteOps) => {
            const currentSnap = {
                id: projectId,
                title: currentProject?.title || "",
                createdAt: currentProject?.createdAt || "",
                updatedAt: currentProject?.updatedAt || "",
                nodes: nodesRef.current,
                connections: connectionsRef.current,
                chatSessions,
                activeChatId,
                backgroundMode,
                showImageInfo,
                viewport: viewportRef.current,
            };
            const merged = applyOpsToProject(currentSnap, remoteOps);
            // 只带回 viewport 等非渲染字段时不改本地 state：此时不能置跳过标记，否则下一次真实编辑会被持久化 effect 跳过。
            const nodesChanged = merged.nodes !== currentSnap.nodes;
            const connectionsChanged = merged.connections !== currentSnap.connections;
            const chatSessionsChanged = merged.chatSessions !== currentSnap.chatSessions;
            const metaChanged =
                merged.activeChatId !== currentSnap.activeChatId ||
                merged.backgroundMode !== currentSnap.backgroundMode ||
                merged.showImageInfo !== currentSnap.showImageInfo;
            if (!nodesChanged && !connectionsChanged && !chatSessionsChanged && !metaChanged) return;
            skipNextPersistRef.current = true;
            if (nodesChanged) setNodes(merged.nodes);
            if (connectionsChanged) setConnections(merged.connections);
            if (chatSessionsChanged) setChatSessions(merged.chatSessions);
            if (merged.activeChatId !== currentSnap.activeChatId) setActiveChatId(merged.activeChatId);
            if (merged.backgroundMode !== currentSnap.backgroundMode) setBackgroundMode(merged.backgroundMode);
            if (merged.showImageInfo !== currentSnap.showImageInfo) setShowImageInfo(merged.showImageInfo);
        });
    }, [activeChatId, backgroundMode, chatSessions, currentProject?.createdAt, currentProject?.title, currentProject?.updatedAt, projectId, projectLoaded, showImageInfo, subscribeProjectRebase]);

    useEffect(() => {
        if (!dialogNodeId) setNodeImageSettingsOpen(false);
    }, [dialogNodeId]);

    useEffect(() => {
        if (!projectLoaded) return;
        if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = setTimeout(() => {
            // 只记视口、不写库：写一次就是整份 doc 覆盖，两个标签页各自拖一下画布就会互相顶旧版本号
            recordViewport(projectId, viewportRef.current);
            viewportSaveTimerRef.current = null;
        }, 500);
        return () => {
            if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        };
    }, [projectId, projectLoaded, recordViewport, viewport]);

    useLayoutEffect(() => {
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        selectedNodeIdsRef.current = selectedNodeIds;
        viewportRef.current = viewport;
        viewportScaleRef.current = viewport.k;
        connectingParamsRef.current = connectingParams;
        connectionTargetNodeIdRef.current = connectionTargetNodeId;
        pendingConnectionCreateRef.current = pendingConnectionCreate;
    }, [nodes, connections, selectedNodeIds, viewport, connectingParams, connectionTargetNodeId, pendingConnectionCreate]);

    useLayoutEffect(() => {
        selectionBoxRef.current = selectionBox;
    }, [selectionBox]);

    useEffect(() => {
        if (!projectLoaded) return;
        const el = containerRef.current;
        if (!el) return;

        const updateSize = () => {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            setSize((prev) => (Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5 ? prev : { width: rect.width, height: rect.height }));
            if (!didInitialCenterRef.current) {
                didInitialCenterRef.current = true;
                const centered = { x: rect.width / 2, y: rect.height / 2, k: 1 };
                setViewport(centered);
                viewportChannel.emit(centered, false);
                canvasHandleRef.current?.setImmediate(centered, false);
            }
        };

        updateSize();
        const resizeObserver = new ResizeObserver(updateSize);
        resizeObserver.observe(el);
        return () => resizeObserver.disconnect();
    }, [projectLoaded, viewportChannel]);

    const screenToCanvas = useCallback((clientX: number, clientY: number) => {
        const rect = containerRef.current?.getBoundingClientRect();
        const currentViewport = viewportRef.current;
        const localX = clientX - (rect?.left || 0);
        const localY = clientY - (rect?.top || 0);

        return {
            x: (localX - currentViewport.x) / currentViewport.k,
            y: (localY - currentViewport.y) / currentViewport.k,
        };
    }, []);

    const getCanvasCenter = useCallback(() => {
        const rect = containerRef.current?.getBoundingClientRect();
        return screenToCanvas((rect?.left || 0) + (rect?.width || size.width) / 2, (rect?.top || 0) + (rect?.height || size.height) / 2);
    }, [screenToCanvas, size.height, size.width]);

    /** 视口动画：把世界坐标 (worldX, worldY) 以缩放 k 居中到屏幕（focusNode / 模板链路共用）。走命令式对数阻尼管线，动画期间零 React 重渲染。 */
    const animateViewportTo = useCallback(
        (worldX: number, worldY: number, k: number) => {
            const clampedK = clampZoom(k);
            const target = { x: size.width / 2 - worldX * clampedK, y: size.height / 2 - worldY * clampedK, k: clampedK };
            if (focusAnimRef.current) {
                cancelAnimationFrame(focusAnimRef.current);
                focusAnimRef.current = null;
            }
            if (canvasHandleRef.current) {
                canvasHandleRef.current.animateTo(target, 13);
            } else {
                setViewport(target);
            }
        },
        [size.height, size.width],
    );

    /** 聚焦到一组节点的包围盒（不改选中集——调用方自己决定选中谁）；模板铺开链路 / Shift+1 / Shift+2 共用 */
    const focusNodeBounds = useCallback(
        (bounds: { x: number; y: number; width: number; height: number }, fillRatio = 0.6) => {
            if (bounds.width <= 0 || bounds.height <= 0) return;
            const k = Math.min(Math.max(Math.min((size.width * fillRatio) / bounds.width, (size.height * fillRatio) / bounds.height), 0.05), 1);
            animateViewportTo(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, k);
        },
        [animateViewportTo, size.height, size.width],
    );

    const fitNodesToViewport = useCallback(
        (targets: CanvasNodeData[], fillRatio = 0.84) => {
            if (!targets.length) return false;
            let minX = Infinity;
            let minY = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            for (let i = 0; i < targets.length; i++) {
                const n = targets[i];
                if (n.position.x < minX) minX = n.position.x;
                if (n.position.y < minY) minY = n.position.y;
                if (n.position.x + n.width > maxX) maxX = n.position.x + n.width;
                if (n.position.y + n.height > maxY) maxY = n.position.y + n.height;
            }
            if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return false;
            focusNodeBounds({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, fillRatio);
            return true;
        },
        [focusNodeBounds],
    );

    // 工作流模板：「选模板 → 一条链路整体落画布」。
    // 连线语义（见 canvas-node-generation.ts）：上游文本拼进提示词、上游图片/视频/音频成参考素材，
    // 所以链路是功能性的——文案节点直接喂生成节点。
    const handleApplyTemplate = useCallback(
        (template: WorkflowTemplate) => {
            const chain = template.chain;
            if (!chain || chain.steps.length === 0) {
                // 无 chain 的模板 = 单节点参数预设（用户自定义模板的现状）
                const type = template.category === "image" ? CanvasNodeType.Image : template.category === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio;
                const metadata: CanvasNodeMetadata = { prompt: "" };
                if (template.category === "image") {
                    if (template.size) metadata.size = template.size;
                    if (template.quality) metadata.quality = template.quality;
                    if (template.resolution) metadata.resolution = template.resolution;
                    metadata.count = template.count ?? 1;
                    if (template.background) metadata.background = template.background;
                } else if (template.category === "video") {
                    if (template.size) metadata.size = template.size;
                    if (template.vquality) metadata.vquality = template.vquality;
                    if (template.videoSeconds) metadata.seconds = template.videoSeconds;
                    if (template.videoVeda) metadata.videoVeda = template.videoVeda;
                    if (template.videoTier) metadata.videoTier = template.videoTier;
                    if (template.videoRefMode) metadata.videoRefMode = template.videoRefMode;
                } else {
                    if (template.audioVoice) metadata.audioVoice = template.audioVoice;
                    if (template.audioFormat) metadata.audioFormat = template.audioFormat;
                    if (template.audioSpeed) metadata.audioSpeed = template.audioSpeed;
                    if (template.audioLyrics) metadata.audioLyrics = template.audioLyrics;
                    if (template.audioSeconds) metadata.audioSeconds = template.audioSeconds;
                    if (template.audioSeed) metadata.audioSeed = template.audioSeed;
                }
                let newNode = createCanvasNode(type, getCanvasCenter(), metadata);
                if ((type === CanvasNodeType.Image || type === CanvasNodeType.Video) && template.size && template.size !== "auto") {
                    newNode = applyNodeConfigPatch(newNode, { size: template.size });
                }
                // 单节点模板同样以编组状态落画布，方便整体拖动与命名识别
                const padding = 36;
                const rawGroupX = newNode.position.x - padding;
                const rawGroupY = newNode.position.y - padding;
                const groupWidth = newNode.width + padding * 2;
                const groupHeight = newNode.height + padding * 2;
                const placed = findNonOverlappingTopLeft(
                    { x: rawGroupX, y: rawGroupY },
                    { width: groupWidth, height: groupHeight },
                    nodesRef.current,
                    { gap: 48 },
                );
                const dx = placed.x - rawGroupX;
                const dy = placed.y - rawGroupY;
                const groupNode: CanvasNodeData = {
                    ...createCanvasNode(CanvasNodeType.Group, { x: placed.x + groupWidth / 2, y: placed.y + groupHeight / 2 }),
                    title: template.name || t("canvas.node.group"),
                    position: { x: placed.x, y: placed.y },
                    width: groupWidth,
                    height: groupHeight,
                };
                const groupedChild: CanvasNodeData = {
                    ...newNode,
                    position: { x: newNode.position.x + dx, y: newNode.position.y + dy },
                    metadata: { ...newNode.metadata, groupId: groupNode.id },
                };
                setNodes((prev) => [...prev, groupedChild, groupNode]);
                setSelectedNodeIds(new Set([groupNode.id]));
                setSelectedConnectionId(null);
                focusNodeBounds({ x: groupNode.position.x, y: groupNode.position.y, width: groupNode.width, height: groupNode.height });
                return;
            }

            // —— 链式模板：按拓扑深度分列，列内纵向居中，整体以画布为中心铺开 ——
            const center = getCanvasCenter();
            const hGap = 96;
            const vGap = 60;
            const depth = chain.steps.map(() => 0);
            for (const edge of chain.edges) {
                if (edge.to >= 0 && edge.to < chain.steps.length && edge.from >= 0 && edge.from < chain.steps.length) {
                    depth[edge.to] = Math.max(depth[edge.to], depth[edge.from] + 1);
                }
            }
            const columns: number[][] = [];
            depth.forEach((column, index) => {
                (columns[column] ||= []).push(index);
            });

            // 每列的尺寸预算（列宽取该列最宽节点；节点框按比例参数先算好）
            const stepSpecs = chain.steps.map((step) => {
                const nodeType = step.type === "text" ? CanvasNodeType.Text : step.type === "video" ? CanvasNodeType.Video : step.type === "audio" ? CanvasNodeType.Audio : CanvasNodeType.Image;
                const spec = getNodeSpec(nodeType);
                const ratioSize = step.params?.size && step.params.size !== "auto" ? nodeSizeFromRatio(step.params.size, spec.width, spec.height) : null;
                return { nodeType, width: ratioSize?.width ?? spec.width, height: ratioSize?.height ?? spec.height };
            });
            const colWidths = columns.map((indices) => Math.max(...indices.map((index) => stepSpecs[index].width)));
            const totalWidth = colWidths.reduce((sum, width) => sum + width, 0) + hGap * (columns.length - 1);

            const newNodes: CanvasNodeData[] = [];
            const stepNodeIds: string[] = [];
            let columnX = center.x - totalWidth / 2;
            columns.forEach((indices, columnIndex) => {
                const columnWidth = colWidths[columnIndex];
                const columnHeight = indices.reduce((sum, index) => sum + stepSpecs[index].height, 0) + vGap * (indices.length - 1);
                let y = center.y - columnHeight / 2;
                for (const index of indices) {
                    const step = chain.steps[index];
                    const { nodeType, width, height } = stepSpecs[index];
                    const metadata: CanvasNodeMetadata = {};
                    if (step.type === "text") {
                        metadata.content = step.prompt ?? "";
                    } else {
                        metadata.prompt = step.prompt ?? "";
                    }
                    const params = step.params || {};
                    if (params.size) metadata.size = params.size;
                    if (step.type === "image") {
                        if (params.quality) metadata.quality = params.quality;
                        if (params.resolution) metadata.resolution = params.resolution;
                        metadata.count = params.count ?? 1;
                        if (params.background) metadata.background = params.background;
                    } else if (step.type === "video") {
                        if (params.vquality) metadata.vquality = params.vquality;
                        if (params.videoSeconds) metadata.seconds = params.videoSeconds;
                        if (params.videoRefMode) metadata.videoRefMode = params.videoRefMode;
                        if (params.videoVeda) metadata.videoVeda = params.videoVeda;
                        if (params.videoTier) metadata.videoTier = params.videoTier;
                    } else if (step.type === "audio") {
                        if (params.audioVoice) metadata.audioVoice = params.audioVoice;
                        if (params.audioFormat) metadata.audioFormat = params.audioFormat;
                        if (params.audioSpeed) metadata.audioSpeed = params.audioSpeed;
                        if (params.audioLyrics) metadata.audioLyrics = params.audioLyrics;
                        if (params.audioSeconds) metadata.audioSeconds = params.audioSeconds;
                        if (params.audioSeed) metadata.audioSeed = params.audioSeed;
                    }
                    let node = createCanvasNode(nodeType, { x: columnX + width / 2, y: y + height / 2 }, metadata);
                    if (step.title) node = { ...node, title: step.title };
                    if ((nodeType === CanvasNodeType.Image || nodeType === CanvasNodeType.Video) && params.size && params.size !== "auto") {
                        node = applyNodeConfigPatch(node, { size: params.size });
                    }
                    newNodes.push(node);
                    stepNodeIds[index] = node.id;
                    y += height + vGap;
                }
                columnX += columnWidth + hGap;
            });

            const newConnections = chain.edges
                .filter((edge) => stepNodeIds[edge.from] && stepNodeIds[edge.to])
                .map((edge) => ({ id: nanoid(), fromNodeId: stepNodeIds[edge.from], toNodeId: stepNodeIds[edge.to] }));

            // 调用出的工作流默认处于编组状态（Group 壳包住整条链路，且自动避让已有画布节点）
            const minX = Math.min(...newNodes.map((node) => node.position.x));
            const minY = Math.min(...newNodes.map((node) => node.position.y));
            const maxX = Math.max(...newNodes.map((node) => node.position.x + node.width));
            const maxY = Math.max(...newNodes.map((node) => node.position.y + node.height));
            const padding = 40;
            const rawGroupX = minX - padding;
            const rawGroupY = minY - padding;
            const groupWidth = maxX - minX + padding * 2;
            const groupHeight = maxY - minY + padding * 2;
            const placed = findNonOverlappingTopLeft(
                { x: rawGroupX, y: rawGroupY },
                { width: groupWidth, height: groupHeight },
                nodesRef.current,
                { gap: 48 },
            );
            const dx = placed.x - rawGroupX;
            const dy = placed.y - rawGroupY;
            const groupNode: CanvasNodeData = {
                ...createCanvasNode(CanvasNodeType.Group, { x: placed.x + groupWidth / 2, y: placed.y + groupHeight / 2 }),
                title: template.name || t("canvas.node.group"),
                position: { x: placed.x, y: placed.y },
                width: groupWidth,
                height: groupHeight,
            };
            const groupedNodes = newNodes.map((node) => ({
                ...node,
                position: { x: node.position.x + dx, y: node.position.y + dy },
                metadata: { ...node.metadata, groupId: groupNode.id },
            }));

            setNodes((prev) => [...prev, ...groupedNodes, groupNode]);
            if (newConnections.length) setConnections((prev) => [...prev, ...newConnections]);
            setSelectedNodeIds(new Set([groupNode.id]));
            setSelectedConnectionId(null);
            // 视口飞到整个工作流编组
            focusNodeBounds({ x: groupNode.position.x, y: groupNode.position.y, width: groupNode.width, height: groupNode.height });
        },
        [getCanvasCenter, focusNodeBounds],
    );

    const setConnecting = useCallback((next: ConnectionHandle | null) => {
        connectingParamsRef.current = next;
        setConnectingParams(next);
        if (!next) {
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
        }
    }, []);

    const keepNodeToolbar = useCallback(
        (nodeId: string) => {
            if (nodeDraggingRef.current || nodeImageSettingsOpen || !selectedNodeIdsRef.current.has(nodeId)) return;
            setToolbarNodeId(nodeId);
        },
        [nodeImageSettingsOpen],
    );

    const hideNodeToolbar = useCallback(() => {}, []);

    const connectNodes = useCallback(
        (current: ConnectionHandle, targetNodeId: string) => {
            if (current.nodeId === targetNodeId) return;

            const connection = normalizeConnection(current.nodeId, targetNodeId, nodesRef.current, current.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            const { fromNodeId, toNodeId } = connection;
            const exists = connectionsRef.current.some((conn) => conn.fromNodeId === fromNodeId && conn.toNodeId === toNodeId);
            if (!exists) {
                setConnections((prev) => [...prev, { id: `conn-${Date.now()}`, fromNodeId, toNodeId }]);
            }
            setContextMenu(null);
        },
        [message, t],
    );

    const createConnectedNode = useCallback(
        (type: CanvasNodeType.Image | CanvasNodeType.Text | CanvasNodeType.Config | CanvasNodeType.Video | CanvasNodeType.Audio, pending: PendingConnectionCreate) => {
            const metadata = type === CanvasNodeType.Config ? { model: effectiveConfig.imageModel || effectiveConfig.model, size: effectiveConfig.size, count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count) } : undefined;
            const newNode = createCanvasNode(type, pending.position, metadata);
            const connection = normalizeConnection(pending.connection.nodeId, newNode.id, [...nodesRef.current, newNode], pending.connection.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            setNodes((prev) => [...prev, newNode]);
            setConnections((prev) => [...prev, { id: nanoid(), ...connection }]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            if (type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio) setDialogNodeId(newNode.id);
            setPendingConnectionCreate(null);
            setConnecting(null);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, setConnecting, t],
    );

    const cancelPendingConnectionCreate = useCallback(() => {
        setPendingConnectionCreate(null);
        setConnecting(null);
    }, [setConnecting]);

    const getConnectionDropTarget = useCallback(
        (clientX: number, clientY: number, current: ConnectionHandle): ConnectionDropTarget => {
            const world = screenToCanvas(clientX, clientY);
            const scale = Math.max(viewportRef.current.k, 0.05);
            const padding = CONNECTION_NODE_HIT_PADDING / scale;
            const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
            let isNearNode = false;
            let bestNodeId: string | null = null;
            let bestPriority = Number.POSITIVE_INFINITY;

            [...nodesRef.current]
                .reverse()
                .forEach((node) => {
                    const anchor = getConnectionTargetAnchor(node, current);
                    const dx = world.x - anchor.x;
                    const dy = world.y - anchor.y;
                    const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
                    const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
                    const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;

                    if (!hitsHandle && !hitsInside && !hitsExpanded) return;
                    isNearNode = true;
                    if (node.id === current.nodeId || !normalizeConnection(current.nodeId, node.id, nodesRef.current, current.handleType)) return;

                    const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
                    if (priority < bestPriority) {
                        bestNodeId = node.id;
                        bestPriority = priority;
                    }
                });

            return { nodeId: bestNodeId, isNearNode };
        },
        [screenToCanvas],
    );

    const spatialIndex = useMemo(() => new NodeSpatialIndex(nodes), [nodes]);
    const spatialIndexRef = useRef(spatialIndex);
    spatialIndexRef.current = spatialIndex;

    const viewBounds = useMemo(() => computeWorldBounds(viewport, size, 280), [size, viewport]);
    const viewBoundsRef = useRef(viewBounds);
    viewBoundsRef.current = viewBounds;

    const visibleNodes = useMemo(() => {
        if (lodMode) {
            // LOD 模式下由 Canvas2D 接管 1500+ 节点渲染；若当前正展开单节点提示词面板且缩放尚可阅读，仅保留该 1 个节点在 DOM 中。
            if (dialogNodeId && viewport.k >= 0.24) {
                const active = nodes.find((node) => node.id === dialogNodeId);
                return active ? [active] : [];
            }
            return [];
        }
        return spatialIndex.queryRect(viewBounds.viewLeft, viewBounds.viewTop, viewBounds.viewRight, viewBounds.viewBottom);
    }, [dialogNodeId, lodMode, nodes, spatialIndex, viewBounds, viewport.k]);

    /**
     * 视口停住后，只预热**离视口中心最近的那一张**原图（就一张，不批量）。
     *
     * 为什么不批量了（2026-11-24 提速 P0）：外网链路上行/回源实测常在 0.4~2MB/s 之间抖动，
     * 一次排 8 张平均 2.8MB 的原图等于占满链路几十秒，反而把用户当下真正在做的操作（点开、
     * 下载）拖慢。用户「马上要看」的那张改由 hover 触发精确预热（见 canvas-node.tsx），
     * 这里只兜个底：视口最中央那张顺手热一下，量大头交给 hover 与生图后的单张预取。
     *
     * 判据用「水合完成后还是不是服务器 URL」：IndexedDB 命中时 content 已经换成 blob:，于是既不
     * 会重复热，也不会把本机已有的图再下一遍。
     */
    useEffect(() => {
        if (!imagesResolved) return;
        const timer = window.setTimeout(() => {
            // 有生成请求在途时不抢带宽：那些请求正等着上行，比「用户待会儿可能要看」重要。
            if (generationRequestsRef.current.size) return;
            const centerX = (-viewport.x + viewBounds.width / 2) / viewport.k;
            const centerY = (-viewport.y + viewBounds.height / 2) / viewport.k;
            const candidates: { url: string; distance: number }[] = [];
            for (const node of visibleNodes) {
                const content = node.metadata?.content;
                if (node.type !== CanvasNodeType.Image || !isServerOriginalUrl(content)) continue;
                candidates.push({ url: content, distance: Math.hypot(node.position.x + node.width / 2 - centerX, node.position.y + node.height / 2 - centerY) });
            }
            const nearest = candidates.sort((a, b) => a.distance - b.distance).slice(0, 1).map((item) => item.url);
            if (nearest.length) prefetchViewportOriginalImages(nearest);
        }, 1200);
        return () => window.clearTimeout(timer);
    }, [imagesResolved, viewBounds.height, viewBounds.width, viewport.k, viewport.x, viewport.y, visibleNodes]);

    const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
    const nodeByIdRef = useRef(nodeById);
    nodeByIdRef.current = nodeById;

    // SVG 连线视口裁剪：LOD 模式或可见连线超过阈值时由 Canvas2D 层接管绘制，避免上千条 SVG <path> 拖垮缩放帧率。
    const visibleConnections = useMemo(() => {
        if (lodMode) return [];
        const { viewLeft, viewTop, viewRight, viewBottom } = viewBounds;
        const margin = 120;
        const result: Array<{ connection: CanvasConnection; from: CanvasNodeData; to: CanvasNodeData }> = [];
        for (const connection of connections) {
            const from = nodeById.get(connection.fromNodeId);
            const to = nodeById.get(connection.toNodeId);
            if (!from || !to) continue;
            const x1 = from.position.x + from.width;
            const y1 = from.position.y + from.height / 2;
            const x2 = to.position.x;
            const y2 = to.position.y + to.height / 2;
            const minX = Math.min(x1, x2) - margin;
            const maxX = Math.max(x1, x2) + margin;
            const minY = Math.min(y1, y2) - margin;
            const maxY = Math.max(y1, y2) + margin;
            if (maxX >= viewLeft && minX <= viewRight && maxY >= viewTop && minY <= viewBottom) {
                result.push({ connection, from, to });
            }
        }
        return result;
    }, [connections, lodMode, nodeById, viewBounds]);

    const useCanvasConnections = lodMode || visibleConnections.length > CANVAS_CONNECTIONS_THRESHOLD;

    // 同步 Canvas2D 连线层开关，并在退出 LOD 回到 DOM 后延后 1 帧再清画布，彻底消除切换瞬间的 1 帧白闪。
    useEffect(() => {
        lodRenderConnectionsRef.current = useCanvasConnections;
        if (lodMode) {
            lodRenderNodesRef.current = true;
            if (domNodesLayerRef.current) domNodesLayerRef.current.style.visibility = dialogNodeId && viewport.k >= 0.24 ? "" : "hidden";
            lodRedrawRef.current?.();
            return;
        }
        const frame = requestAnimationFrame(() => {
            if (domNodesLayerRef.current) domNodesLayerRef.current.style.visibility = "";
            lodRenderNodesRef.current = false;
            lodRenderConnectionsRef.current = visibleConnections.length > CANVAS_CONNECTIONS_THRESHOLD;
            lodRedrawRef.current?.();
        });
        return () => cancelAnimationFrame(frame);
    }, [dialogNodeId, lodMode, useCanvasConnections, viewport.k, visibleConnections.length]);

    // 节点数量或容器尺寸变化时（非交互态）同步检查是否应进入/退出 LOD 模式（例如批量新增 1500 节点后立刻保护帧率）。
    useEffect(() => {
        if (viewportChannel.isInteracting()) return;
        const vp = viewportRef.current;
        const s = sizeRef.current;
        const k = clampZoom(vp.k);
        const left = -vp.x / k;
        const top = -vp.y / k;
        const visibleCount = spatialIndex.countInRect(left, top, left + (s.width || 1280) / k, top + (s.height || 800) / k, 128);
        const nextLod = evaluateLodMode({
            wasLod: lodMode,
            scale: k,
            visibleNodeCount: visibleCount,
            totalNodeCount: nodes.length,
            isInteracting: false,
        });
        if (nextLod !== lodMode) {
            if (nextLod) {
                lodRenderNodesRef.current = true;
                lodRenderConnectionsRef.current = true;
                if (domNodesLayerRef.current) domNodesLayerRef.current.style.visibility = "hidden";
                lodRedrawRef.current?.();
            }
            setLodMode(nextLod);
        }
    }, [lodMode, nodes.length, size.height, size.width, spatialIndex, viewportChannel]);

    // 缩放/平移每一帧的命令式回调：绝不调用 setViewport 触发 5000 行根组件重渲染，仅更新 ref 并按需在同一帧无缝切入 LOD。
    const handleViewportFrame = useCallback((next: ViewportTransform, interacting: boolean) => {
        viewportRef.current = next;
        viewportScaleRef.current = next.k;

        const s = sizeRef.current;
        const k = clampZoom(next.k);
        const left = -next.x / k;
        const top = -next.y / k;
        const right = left + (s.width || 1280) / k;
        const bottom = top + (s.height || 800) / k;
        const visibleCount = spatialIndexRef.current.countInRect(left, top, right, bottom, 128);

        const nextLod = evaluateLodMode({
            wasLod: lodRenderNodesRef.current,
            scale: k,
            visibleNodeCount: visibleCount,
            totalNodeCount: nodesRef.current.length,
            isInteracting: interacting,
        });

        if (nextLod && !lodRenderNodesRef.current) {
            lodRenderNodesRef.current = true;
            lodRenderConnectionsRef.current = true;
            if (domNodesLayerRef.current) domNodesLayerRef.current.style.visibility = "hidden";
            setLodMode(true);
            return;
        }

        // DOM 模式下长距离平移离开 overscan 缓冲区时，以 160ms 节流补刷一次 DOM 可见节点，避免边缘出现空窗。
        if (!lodRenderNodesRef.current && interacting) {
            if (!isViewportInsideBounds(next, s, viewBoundsRef.current)) {
                const now = performance.now();
                if (now - lastDomSyncAtRef.current > 160) {
                    lastDomSyncAtRef.current = now;
                    setViewport(next);
                }
            }
        }
    }, []);

    const handleViewportChange = useCallback((next: ViewportTransform) => {
        viewportRef.current = next;
        viewportScaleRef.current = next.k;
        const s = sizeRef.current;
        const k = clampZoom(next.k);
        const left = -next.x / k;
        const top = -next.y / k;
        const visibleCount = spatialIndexRef.current.countInRect(left, top, left + (s.width || 1280) / k, top + (s.height || 800) / k, 128);
        const nextLod = evaluateLodMode({
            wasLod: lodRenderNodesRef.current,
            scale: k,
            visibleNodeCount: visibleCount,
            totalNodeCount: nodesRef.current.length,
            isInteracting: false,
        });
        if (nextLod) {
            lodRenderNodesRef.current = true;
            lodRenderConnectionsRef.current = true;
            if (domNodesLayerRef.current) domNodesLayerRef.current.style.visibility = "hidden";
            setLodMode(true);
        } else {
            setLodMode(false);
        }
        setViewport(next);
        setContextMenu((current) => (current ? null : current));
    }, []);

    const handleMinimapViewportChange = useCallback(
        (next: ViewportTransform) => {
            canvasHandleRef.current?.setImmediate(next, false);
            if (minimapCommitTimerRef.current) clearTimeout(minimapCommitTimerRef.current);
            minimapCommitTimerRef.current = setTimeout(() => {
                minimapCommitTimerRef.current = null;
                handleViewportChange(viewportRef.current);
            }, 90);
        },
        [handleViewportChange],
    );

    useEffect(
        () => () => {
            if (minimapCommitTimerRef.current) clearTimeout(minimapCommitTimerRef.current);
            if (marqueeRafRef.current !== null) cancelAnimationFrame(marqueeRafRef.current);
        },
        [],
    );

    const handleConnectionSelect = useCallback((connectionId: string) => {
        setSelectedConnectionId(connectionId);
        setSelectedNodeIds(new Set());
        setContextMenu(null);
    }, []);

    const handleConnectionContextMenu = useCallback((event: ReactMouseEvent<SVGPathElement>, connectionId: string) => {
        setSelectedConnectionId(connectionId);
        setSelectedNodeIds(new Set());
        setContextMenu({ type: "connection", x: event.clientX, y: event.clientY, connectionId });
    }, []);
    const imageEditorNode = imageEditorNodeId ? nodeById.get(imageEditorNodeId) || null : null;
    // The toolbar follows a single selected node selected by click, creation, marquee, or keyboard.
    // It stays hidden for multi-selection and while isNodeDragging is true.
    const singleSelectedNodeId = selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null;
    const toolbarNode = (toolbarNodeId ? nodeById.get(toolbarNodeId) || null : null) || (singleSelectedNodeId ? nodeById.get(singleSelectedNodeId) || null : null);
    const infoNode = infoNodeId ? nodeById.get(infoNodeId) || null : null;
    const cropNode = cropNodeId ? nodeById.get(cropNodeId) || null : null;
    const maskEditNode = maskEditNodeId ? nodeById.get(maskEditNodeId) || null : null;
    const splitNode = splitNodeId ? nodeById.get(splitNodeId) || null : null;
    const upscaleNode = upscaleNodeId ? nodeById.get(upscaleNodeId) || null : null;
    const superResolveNode = superResolveNodeId ? nodeById.get(superResolveNodeId) || null : null;
    const mattingNode = mattingNodeId ? nodeById.get(mattingNodeId) || null : null;
    const layerSplitNode = layerSplitNodeId ? nodeById.get(layerSplitNodeId) || null : null;
    const svgEditorNode = svgEditorNodeId ? nodeById.get(svgEditorNodeId) || null : null;
    const handleNodeEditSvg = useCallback((node: CanvasNodeData) => setSvgEditorNodeId(node.id), []);
    const outpaintNode = outpaintNodeId ? nodeById.get(outpaintNodeId) || null : null;
    const angleNode = angleNodeId ? nodeById.get(angleNodeId) || null : null;
    const lightingNode = lightingNodeId ? nodeById.get(lightingNodeId) || null : null;
    const materialNode = materialNodeId ? nodeById.get(materialNodeId) || null : null;
    const panoramaNode = panoramaNodeId ? nodeById.get(panoramaNodeId) || null : null;
    const captureFrameNode = captureFrameNodeId ? nodeById.get(captureFrameNodeId) || null : null;
    const trimVideoSourceNode = trimVideoNodeId ? nodeById.get(trimVideoNodeId) || null : null;
    const trimAudioSourceNode = trimAudioNodeId ? nodeById.get(trimAudioNodeId) || null : null;
    const analyzeShotsNode = analyzeShotsNodeId ? nodeById.get(analyzeShotsNodeId) || null : null;
    const compareNode = compareNodeId ? nodeById.get(compareNodeId) || null : null;
    const characterWorkshopNode = characterWorkshopNodeId ? nodeById.get(characterWorkshopNodeId) || null : null;
    const panoramaViewNode = panoramaViewNodeId ? nodeById.get(panoramaViewNodeId) || null : null;
    // 画廊：按需仅在打开大图预览时构建与排序，优先直取刚生成/本地缓存的 RAM blob: URL 实现 0ms 原图秒开。
    const imageGallery = useMemo(() => (previewNodeId ? buildCanvasImageGallery(nodes) : []), [nodes, previewNodeId]);
    const galleryItems = useMemo(
        () =>
            previewNodeId
                ? imageGallery.map((image) => ({
                      src: getCachedImageObjectUrl(image.storageKey) || image.content,
                      alt: image.alt || t("assets.kinds.image"),
                  }))
                : [],
        [imageGallery, previewNodeId, t],
    );
    // 当前预览项由 (节点, 图片) 反查而来，保持单一事实来源：方向键切换时只更新这两个 id。
    const previewIndex = useMemo(() => findGalleryIndex(imageGallery, previewNodeId, previewImageId), [imageGallery, previewNodeId, previewImageId]);
    const previewOpen = Boolean(previewNodeId) && previewIndex >= 0;

    // 打开原图灯箱或节点生成期间通知远景 LOD 让路，把外网隧道带宽 100% 留给当前操作。
    useEffect(() => {
        if (!previewOpen && !runningNodeId) return;
        return acquireHighPriorityNetwork();
    }, [previewOpen, runningNodeId]);
    const hasMultipleSelectedNodes = selectedNodeIds.size > 1;
    const activeNodeId = hasMultipleSelectedNodes ? null : hoveredNodeId || (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null);
    const groupChildCountById = useMemo(() => {
        const map = new Map<string, number>();
        nodes.forEach((node) => {
            const groupId = node.metadata?.groupId;
            if (groupId) map.set(groupId, (map.get(groupId) || 0) + 1);
        });
        return map;
    }, [nodes]);
    const relatedHighlight = useMemo(() => {
        const nodeIds = new Set<string>();
        const connectionIds = new Set<string>();

        if (!activeNodeId) return { nodeIds, connectionIds };

        nodeIds.add(activeNodeId);
        connections.forEach((connection) => {
            if (connection.fromNodeId !== activeNodeId && connection.toNodeId !== activeNodeId) return;
            connectionIds.add(connection.id);
            nodeIds.add(connection.fromNodeId);
            nodeIds.add(connection.toNodeId);
        });

        return { nodeIds, connectionIds };
    }, [activeNodeId, connections]);

    const resourceGraphIndex = useMemo(() => createResourceGraphIndex(nodes, connections), [connections, nodes]);
    const configInputsById = useMemo(() => {
        const map = new Map<string, NodeGenerationInput[]>();
        nodes.forEach((node) => {
            if (node.type !== CanvasNodeType.Config) return;
            map.set(node.id, buildNodeGenerationInputs(node.id, nodes, connections, resourceGraphIndex));
        });
        return map;
    }, [connections, nodes, resourceGraphIndex]);
    // 按需计算 @ 引用列表：仅对展开提示词面板的节点及选中的文本节点计算，彻底消除 1500 节点下的 O(N²) 全表重算。
    const mentionReferencesByNodeId = useMemo(() => {
        const map = new Map<string, ReturnType<typeof buildNodeMentionReferences>>();
        const targetIds = new Set<string>();
        if (dialogNodeId) targetIds.add(dialogNodeId);
        selectedNodeIds.forEach((id) => {
            const node = nodeById.get(id);
            if (node?.type === CanvasNodeType.Text) targetIds.add(id);
        });
        targetIds.forEach((id) => {
            const node = nodeById.get(id);
            if (node) map.set(id, buildNodeMentionReferences(node, nodes, connections));
        });
        return map;
    }, [connections, dialogNodeId, nodeById, nodes, selectedNodeIds]);
    // 展开面板的节点：上游参考视频总时长（秒），给视频「参考视频 积分/秒」预估用（与提交时同一份 durationMs）。
    const panelReferenceVideoSeconds = useMemo(() => {
        if (!dialogNodeId) return 0;
        return buildNodeGenerationInputs(dialogNodeId, nodes, connections, resourceGraphIndex).reduce(
            (sum, input) => sum + (Number(input.video?.durationMs) > 0 ? Number(input.video?.durationMs) / 1000 : 0),
            0,
        );
    }, [connections, dialogNodeId, nodes, resourceGraphIndex]);
    const undoCanvasRef = useRef<(() => boolean) | null>(null);
    const undoCanvasForAgent = useCallback(() => Boolean(undoCanvasRef.current?.()), []);
    const { applyAgentOps } = useAgentBridge({
        projectId,
        title: currentProject?.title,
        nodes,
        connections,
        selectedNodeIds,
        viewport,
        nodesRef,
        connectionsRef,
        selectedNodeIdsRef,
        viewportRef,
        generateNodeRef,
        setNodes,
        setConnections,
        setSelectedNodeIds,
        setSelectedConnectionId,
        setViewport,
        setContextMenu,
        undoCanvas: undoCanvasForAgent,
        canUndoCanvas: historyState.canUndo,
    });

    const { pluginHost, renderPluginPanel, buildNodeToolbarItems } = usePluginHost({
        effectiveConfig,
        isAiConfigReady,
        openConfigDialog,
        theme,
        nodesRef,
        connectionsRef,
        viewportRef,
        setNodes,
        setDialogNodeId,
        applyAgentOps,
    });
    const createNode = useCallback(
        (type: CanvasNodeTypeId, position?: Position) => {
            const desiredCenter = position || getCanvasCenter();
            const spec = getNodeSpec(type);
            const targetPosition = position
                ? desiredCenter
                : findNonOverlappingCenter(desiredCenter, { width: spec.width, height: spec.height }, nodesRef.current);
            const configMetadata =
                type === CanvasNodeType.Config
                    ? {
                          model: effectiveConfig.imageModel || effectiveConfig.model,
                          size: effectiveConfig.size,
                          count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                      }
                    : undefined;
            const newNode = createCanvasNode(type, targetPosition, configMetadata);

            setNodes((prev) => [...prev, newNode]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            const definition = getNodeDefinition(type);
            // Display-only plugin nodes with hidePanel do not open a panel; custom Panels require autoOpenPanel on creation.
            // Plugin nodes declaring useBuiltinPanel open the built-in generation panel on creation, like image nodes.
            // Built-in image, video, and config nodes retain their existing open-on-create behavior.
            const wantsPanel = definition?.hidePanel
                ? false
                : definition?.Panel
                  ? Boolean(definition.autoOpenPanel)
                  : definition?.useBuiltinPanel
                    ? true
                    : isBuiltinType(type) && type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Group;
            if (wantsPanel) setDialogNodeId(newNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, getCanvasCenter],
    );

    const deleteNodes = useCallback(
        (ids: Set<string>) => {
            if (!ids.size) return;
            const allIds = new Set(ids);
            setNodes((prev) => {
                const next = prev.filter((node) => !allIds.has(node.id));
                return next.map((node) => {
                    const groupId = node.metadata?.groupId;
                    if (groupId && allIds.has(groupId)) return { ...node, metadata: { ...node.metadata, groupId: undefined } };
                    return node;
                });
            });
            setConnections((prev) => prev.filter((conn) => !allIds.has(conn.fromNodeId) && !allIds.has(conn.toNodeId)));
            setSelectedNodeIds(new Set());
            setSelectedConnectionId(null);
            setHoveredNodeId((current) => (current && allIds.has(current) ? null : current));
            setToolbarNodeId((current) => (current && allIds.has(current) ? null : current));
            setDialogNodeId((current) => (current && allIds.has(current) ? null : current));
            setInfoNodeId((current) => (current && allIds.has(current) ? null : current));
            setCropNodeId((current) => (current && allIds.has(current) ? null : current));
            setMaskEditNodeId((current) => (current && allIds.has(current) ? null : current));
            setAngleNodeId((current) => (current && allIds.has(current) ? null : current));
            setPreviewNodeId((current) => (current && allIds.has(current) ? null : current));
            setRunningNodeId((current) => (current && allIds.has(current) ? null : current));
            setContextMenu((current) => (current?.type === "node" && allIds.has(current.nodeId) ? null : current));
            cleanupCanvasFiles({ projectId, nodes: nodesRef.current.filter((node) => !allIds.has(node.id)), chatSessions });
        },
        [chatSessions, cleanupCanvasFiles, projectId],
    );

    const deleteConnection = useCallback((connectionId: string) => {
        setConnections((prev) => prev.filter((conn) => conn.id !== connectionId));
        setSelectedConnectionId((current) => (current === connectionId ? null : current));
        setContextMenu((current) => (current?.type === "connection" && current.connectionId === connectionId ? null : current));
    }, []);

    // 右键「断开节点」：移除该节点的全部连线（节点本身保留）；setConnections 变化自动进 undo 历史。
    const disconnectNode = useCallback((nodeId: string) => {
        setConnections((prev) => prev.filter((conn) => conn.fromNodeId !== nodeId && conn.toNodeId !== nodeId));
        setSelectedConnectionId(null);
    }, []);

    // 多选（框选/Ctrl+点选）→ 编组：新建 Group 节点包住所选节点包围盒，所选节点 groupId 指向新组。
    // 组本身不嵌套（跳过 Group 节点）；选中集合 <2 或有效节点 <2 时不动作。入口：右键「编组」+ Ctrl/Cmd+G。
    const groupSelectedNodes = useCallback(() => {
        const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && node.type !== CanvasNodeType.Group);
        if (selected.length < 2) return;
        const minX = Math.min(...selected.map((node) => node.position.x));
        const minY = Math.min(...selected.map((node) => node.position.y));
        const maxX = Math.max(...selected.map((node) => node.position.x + node.width));
        const maxY = Math.max(...selected.map((node) => node.position.y + node.height));
        const padding = 32;
        const framed = { ...createCanvasNode(CanvasNodeType.Group, { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }), position: { x: minX - padding, y: minY - padding }, width: maxX - minX + padding * 2, height: maxY - minY + padding * 2 };
        const groupedIds = new Set(selected.map((node) => node.id));
        setNodes((prev) => [...prev.map((node) => (groupedIds.has(node.id) ? { ...node, metadata: { ...node.metadata, groupId: framed.id } } : node)), framed]);
        setSelectedNodeIds(new Set([framed.id]));
        setSelectedConnectionId(null);
        setContextMenu(null);
    }, []);

    // 右键「取消编组」：清空成员节点的 groupId 并移除组节点本身，节点位置保持不变；选中切换为原子节点。
    // 组线物化：组→X 展开为各资源成员→X（保留已建立的引用意图）；同时清掉 X→组 的血统线（组壳已删，留着是死边）。
    const ungroupNode = useCallback((groupId: string) => {
        const children = nodesRef.current.filter((node) => node.metadata?.groupId === groupId);
        const childIds = new Set(children.map((node) => node.id));
        const resourceMemberIds = children.filter(isCanvasResourceNode).map((node) => node.id);
        setNodes((prev) =>
            prev
                .filter((node) => node.id !== groupId)
                .map((node) => (node.metadata?.groupId === groupId ? { ...node, metadata: { ...node.metadata, groupId: undefined } } : node)),
        );
        setConnections((prev) => {
            const materialized = prev
                .filter((conn) => conn.fromNodeId === groupId)
                .flatMap((conn) =>
                    resourceMemberIds
                        .filter((memberId) => !prev.some((other) => other.fromNodeId === memberId && other.toNodeId === conn.toNodeId))
                        .map((memberId) => ({ id: `conn-${nanoid()}`, fromNodeId: memberId, toNodeId: conn.toNodeId })),
                );
            return [...prev.filter((conn) => conn.fromNodeId !== groupId && conn.toNodeId !== groupId), ...materialized];
        });
        setSelectedNodeIds(childIds);
        setSelectedConnectionId(null);
        setToolbarNodeId((current) => (current === groupId ? null : current));
        setDialogNodeId((current) => (current === groupId ? null : current));
        setInfoNodeId((current) => (current === groupId ? null : current));
        setPreviewNodeId((current) => (current === groupId ? null : current));
        setContextMenu(null);
    }, []);

    // Alt+L / 多选条「聚合连线」：将选中的资源节点批量连入唯一空生成目标，或在右侧自动避让生成新图片节点并聚拢连线。
    const batchWireSelectedNodes = useCallback(() => {
        const selectedIds = new Set(selectedNodeIdsRef.current);
        if (selectedIds.size < 2) return;
        const selected = nodesRef.current.filter((node) => selectedIds.has(node.id) && node.type !== CanvasNodeType.Group);
        if (selected.length < 2) return;
        const existingTargets = selected.filter(
            (node) =>
                node.type === CanvasNodeType.Config ||
                ((node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) && !node.metadata?.content),
        );
        const resources = selected.filter(isCanvasResourceNode);
        if (existingTargets.length === 1 && resources.some((res) => res.id !== existingTargets[0].id)) {
            const target = existingTargets[0];
            const sources = resources.filter((res) => res.id !== target.id);
            setConnections((prev) => {
                const next = [...prev];
                for (const src of sources) {
                    const normalized = normalizeConnection(src.id, target.id, nodesRef.current, "source");
                    if (normalized && !next.some((c) => c.fromNodeId === normalized.fromNodeId && c.toNodeId === normalized.toNodeId)) {
                        next.push({ id: `conn-${nanoid()}`, ...normalized });
                    }
                }
                return next;
            });
            setSelectedNodeIds(new Set([target.id]));
            setDialogNodeId(target.id);
            message.success(`已将 ${sources.length} 个选中节点连线至「${target.title}」`);
            return;
        }
        const sources = resources.length ? resources : selected;
        const maxX = Math.max(...selected.map((n) => n.position.x + n.width));
        const minY = Math.min(...selected.map((n) => n.position.y));
        const maxY = Math.max(...selected.map((n) => n.position.y + n.height));
        const spec = getNodeSpec(CanvasNodeType.Image);
        const pos = findNonOverlappingTopLeft(
            { x: maxX + 96, y: (minY + maxY) / 2 - spec.height / 2 },
            { width: spec.width, height: spec.height },
            nodesRef.current,
        );
        const newNode = createCanvasNode(CanvasNodeType.Image, {
            x: pos.x + spec.width / 2,
            y: pos.y + spec.height / 2,
        });
        setNodes((prev) => [...prev, newNode]);
        setConnections((prev) => [
            ...prev,
            ...sources.map((src) => ({ id: `conn-${nanoid()}`, fromNodeId: src.id, toNodeId: newNode.id })),
        ]);
        setSelectedNodeIds(new Set([newNode.id]));
        setSelectedConnectionId(null);
        setDialogNodeId(newNode.id);
        message.success(`已将 ${sources.length} 个选中节点一键聚合连线到新生成节点`);
    }, [message]);

    const deselectCanvas = useCallback(() => {
        cancelPendingConnectionCreate();
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setSelectionBox(null);
        setHoveredNodeId(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
    }, [cancelPendingConnectionCreate]);

    const duplicateNode = useCallback((nodeId: string) => {
        const source = nodesRef.current.find((node) => node.id === nodeId);
        if (!source) return;

        const id = `${source.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const position = findNonOverlappingTopLeft(
            { x: source.position.x + 36, y: source.position.y + 36 },
            { width: source.width, height: source.height },
            nodesRef.current,
        );
        const next: CanvasNodeData = {
            ...source,
            id,
            title: `${source.title} Copy`,
            position,
        };

        setNodes((prev) => [...prev, next]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        if (next.type !== CanvasNodeType.Group) setDialogNodeId(id);
    }, []);

    const copySelectedNodes = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;

        const copiedNodes = nodesRef.current
            .filter((node) => selectedIds.has(node.id))
            .map((node) => ({
                ...node,
                position: { ...node.position },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            }));

        if (!copiedNodes.length) return;

        clipboardRef.current = {
            nodes: copiedNodes,
            connections: connectionsRef.current.filter((connection) => selectedIds.has(connection.fromNodeId) && selectedIds.has(connection.toNodeId)).map((connection) => ({ ...connection })),
        };

        // 打一个时间戳，告诉 copy 监听「这次复制是画布节点」。
        // 不用布尔标记 + 事后清空：那中间有一小段「标记已置位但事件还没来」的窗口，
        // 若此刻发生别的复制会被误当成画布复制（放进时间戳里就不需要手动清，见 CANVAS_COPY_WINDOW_MS）。
        canvasCopyAtRef.current = Date.now();
    }, []);

    /**
     * 把剪贴板载荷贴到指定画布坐标（默认以 content 中心对齐该点，与 Figma 的「贴到光标处」一致）。
     * 节点 id / 连线 id 全部重新生成，组内引用 groupId 一并重映射。
     */
    const pasteCanvasNodes = useCallback((payload: CanvasClipboardPayload, center: Position) => {
        const clipboard = payload;
        if (!clipboard?.nodes.length) return;

        const bounds = clipboard.nodes.reduce(
            (acc, node) => ({
                left: Math.min(acc.left, node.position.x),
                top: Math.min(acc.top, node.position.y),
                right: Math.max(acc.right, node.position.x + node.width),
                bottom: Math.max(acc.bottom, node.position.y + node.height),
            }),
            { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
        const dx = center.x - (bounds.left + bounds.right) / 2;
        const dy = center.y - (bounds.top + bounds.bottom) / 2;
        const idMap = new Map<string, string>();
        const nextNodes = clipboard.nodes.map((node, index) => {
            const id = `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`;
            idMap.set(node.id, id);
            return {
                ...node,
                id,
                title: node.title.endsWith(" Copy") ? node.title : `${node.title} Copy`,
                position: {
                    x: node.position.x + dx,
                    y: node.position.y + dy,
                },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            };
        });

        const pastedNodes = nextNodes.map((node) => {
            const groupId = node.metadata?.groupId;
            if (!groupId) return node;
            return { ...node, metadata: { ...node.metadata, groupId: idMap.get(groupId) } };
        });

        const nextConnections = clipboard.connections.flatMap((connection, index) => {
            const fromNodeId = idMap.get(connection.fromNodeId);
            const toNodeId = idMap.get(connection.toNodeId);
            if (!fromNodeId || !toNodeId) return [];
            return [
                {
                    ...connection,
                    id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
                    fromNodeId,
                    toNodeId,
                },
            ];
        });

        setNodes((prev) => [...prev, ...pastedNodes]);
        setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set(pastedNodes.map((node) => node.id)));
        setSelectedConnectionId(null);
        setContextMenu(null);
        setDialogNodeId(pastedNodes[0]?.type === CanvasNodeType.Group ? null : pastedNodes[0]?.id || null);
    }, []);

    const resetViewport = useCallback(() => {
        // 有节点时自动居中并完整适配全部内容（比例上限 100%，四周留呼吸边距）；仅空画布回原点 100%。
        if (!fitNodesToViewport(nodesRef.current, 0.84)) {
            const target = { x: size.width / 2, y: size.height / 2, k: 1 };
            if (canvasHandleRef.current) {
                canvasHandleRef.current.animateTo(target, 16);
            } else {
                setViewport(target);
            }
        }
        setContextMenu(null);
    }, [fitNodesToViewport, size.height, size.width]);

    const fitAllScale = useMemo(() => {
        if (!nodes.length || size.width <= 0 || size.height <= 0) return 1;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            if (n.position.x < minX) minX = n.position.x;
            if (n.position.y < minY) minY = n.position.y;
            if (n.position.x + n.width > maxX) maxX = n.position.x + n.width;
            if (n.position.y + n.height > maxY) maxY = n.position.y + n.height;
        }
        const bw = maxX - minX;
        const bh = maxY - minY;
        if (!Number.isFinite(bw) || bw <= 0 || bh <= 0) return 1;
        return Math.min(Math.max(Math.min((size.width * 0.84) / bw, (size.height * 0.84) / bh), 0.05), 1);
    }, [nodes, size.height, size.width]);

    const fitAllNodes = useCallback(() => {
        if (!fitNodesToViewport(nodesRef.current, 0.84)) resetViewport();
        setContextMenu(null);
    }, [fitNodesToViewport, resetViewport]);

    const fitSelectedNodes = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;
        const selected = nodesRef.current.filter((n) => selectedIds.has(n.id));
        if (selected.length) {
            fitNodesToViewport(selected, 0.76);
            setContextMenu(null);
        }
    }, [fitNodesToViewport]);

    const focusNode = useCallback(
        (nodeId: string) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            setSelectedNodeIds(new Set([nodeId]));
            setSelectedConnectionId(null);
            setContextMenu(null);
            animateViewportTo(node.position.x + node.width / 2, node.position.y + node.height / 2, Math.min(Math.max(Math.min((size.width * 0.6) / node.width, (size.height * 0.6) / node.height), 0.05), 1));
        },
        [animateViewportTo, size.height, size.width],
    );

    // Agent 面板联动：单节点聚焦、多节点框选聚焦（agent:focus-bounds）、操作脉冲高亮（agent:highlight-nodes）
    useEffect(() => {
        const pulseTimers = new Map<string, ReturnType<typeof setTimeout>>();
        const offFocus = onCanvasEvent("agent:focus-node", (payload) => {
            const nodeId = (payload as { nodeId?: string } | undefined)?.nodeId;
            if (nodeId) focusNode(nodeId);
        });
        const offBounds = onCanvasEvent("agent:focus-bounds", (payload) => {
            const rawIds = (payload as { nodeIds?: unknown } | undefined)?.nodeIds;
            const ids = Array.isArray(rawIds) ? rawIds.map(String).filter(Boolean) : [];
            if (!ids.length) return;
            if (ids.length === 1) {
                focusNode(ids[0]);
                return;
            }
            const idSet = new Set(ids);
            const matched = nodesRef.current.filter((item) => idSet.has(item.id));
            if (!matched.length) return;
            setSelectedNodeIds(new Set(matched.map((item) => item.id)));
            setSelectedConnectionId(null);
            setContextMenu(null);
            fitNodesToViewport(matched, 0.76);
        });
        const offHighlight = onCanvasEvent("agent:highlight-nodes", (payload) => {
            const detail = payload as { nodeIds?: unknown; kind?: "read" | "write" } | undefined;
            const ids = Array.isArray(detail?.nodeIds) ? detail.nodeIds.map(String).filter(Boolean) : [];
            if (!ids.length) return;
            const cls = detail?.kind === "read" ? "rasgo-agent-pulse-read" : "rasgo-agent-pulse-write";
            const trigger = () => {
                for (const id of ids) {
                    const el = document.querySelector(`[data-node-id="${CSS.escape(id)}"]`);
                    if (!el) continue;
                    el.classList.remove("rasgo-agent-pulse-read", "rasgo-agent-pulse-write");
                    void (el as HTMLElement).offsetWidth;
                    el.classList.add(cls);
                    const prevTimer = pulseTimers.get(id);
                    if (prevTimer) clearTimeout(prevTimer);
                    pulseTimers.set(
                        id,
                        setTimeout(() => {
                            el.classList.remove("rasgo-agent-pulse-read", "rasgo-agent-pulse-write");
                            pulseTimers.delete(id);
                        }, 1600),
                    );
                }
            };
            requestAnimationFrame(trigger);
        });
        const offCancel = onCanvasEvent("agent:cancel-generation", (payload) => {
            const rawIds = (payload as { nodeIds?: unknown } | undefined)?.nodeIds;
            const filterSet = Array.isArray(rawIds) && rawIds.length ? new Set(rawIds.map(String).filter(Boolean)) : null;
            const runningIdsToStop = new Set<string>();
            generationRequestsRef.current.forEach((request) => {
                if (
                    !filterSet ||
                    filterSet.has(request.targetNodeId) ||
                    filterSet.has(request.originNodeId) ||
                    filterSet.has(request.runningNodeId)
                ) {
                    runningIdsToStop.add(request.runningNodeId);
                }
            });
            runningIdsToStop.forEach((runningId) => stopGenerationByRunningId(runningId));
        });
        return () => {
            offFocus();
            offBounds();
            offHighlight();
            offCancel();
            pulseTimers.forEach((timer) => clearTimeout(timer));
            pulseTimers.clear();
        };
    }, [fitNodesToViewport, focusNode, stopGenerationByRunningId]);

    useEffect(() => () => void (focusAnimRef.current && cancelAnimationFrame(focusAnimRef.current)), []);

    const setZoomScale = useCallback(
        (scale: number) => {
            const nextScale = clampZoom(scale);
            const prev = viewportRef.current;
            const next = {
                x: size.width / 2 - ((size.width / 2 - prev.x) / prev.k) * nextScale,
                y: size.height / 2 - ((size.height / 2 - prev.y) / prev.k) * nextScale,
                k: nextScale,
            };
            if (canvasHandleRef.current) {
                canvasHandleRef.current.setImmediate(next, false);
                if (minimapCommitTimerRef.current) clearTimeout(minimapCommitTimerRef.current);
                minimapCommitTimerRef.current = setTimeout(() => {
                    minimapCommitTimerRef.current = null;
                    handleViewportChange(viewportRef.current);
                }, 90);
            } else {
                setViewport(next);
            }
            setContextMenu(null);
        },
        [handleViewportChange, size.height, size.width],
    );

    const applyHistory = useCallback((entry: CanvasHistoryEntry) => {
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
        }
        applyingHistoryRef.current = true;
        setNodes(entry.nodes);
        setConnections(entry.connections);
        setChatSessions(entry.chatSessions);
        setActiveChatId(entry.activeChatId);
        setBackgroundMode(entry.backgroundMode);
        setShowImageInfo(entry.showImageInfo);
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setTimeout(() => {
            lastHistoryRef.current = entry;
            applyingHistoryRef.current = false;
            setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: historyRef.current.future.length > 0 });
        });
    }, []);

    const undoCanvas = useCallback(() => {
        // 若 180ms 历史防抖尚未落盘（例如 Agent 刚改完节点就点撤销），先同步落盘再回退，避免漏掉最近一次改动。
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
            const currentEntry = createHistoryEntry();
            const last = lastHistoryRef.current;
            if (last && (last.nodes !== currentEntry.nodes || last.connections !== currentEntry.connections)) {
                const maxPast = currentEntry.nodes.length > 500 ? 24 : 49;
                historyRef.current.past = [...historyRef.current.past.slice(-maxPast), last];
                historyRef.current.future = [];
                lastHistoryRef.current = currentEntry;
            }
        }
        const previous = historyRef.current.past.pop();
        const current = lastHistoryRef.current;
        if (!previous || !current) return false;
        historyRef.current.future.push(current);
        applyHistory(previous);
        return true;
    }, [applyHistory, createHistoryEntry]);
    undoCanvasRef.current = undoCanvas;

    const redoCanvas = useCallback(() => {
        const next = historyRef.current.future.pop();
        const current = lastHistoryRef.current;
        if (!next || !current) return;
        historyRef.current.past.push(current);
        applyHistory(next);
    }, [applyHistory]);

    const createAndOpenProject = useCallback(() => {
        const id = createProject(t("canvas.defaultTitle", { count: useCanvasStore.getState().projects.length + 1 }));
        navigate(`/canvas/${id}`);
    }, [createProject, navigate, t]);

    const deleteCurrentProject = useCallback(() => {
        deleteProjects([projectId]);
        cleanupAssetImages();
        navigate("/canvas");
    }, [cleanupAssetImages, deleteProjects, navigate, projectId]);

    const exportCurrentProject = useCallback(async () => {
        const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
        if (!project) return message.error(t("canvas.projectPage.notFound"));
        const hide = message.loading(t("canvas.projectPage.exporting"), 0);
        try {
            await exportCanvasProjects([project], project.title || t("canvas.title"));
            message.success(t("canvas.projectPage.exported"));
        } catch (error) {
            console.error(error);
            message.error(t("canvas.sidePanel.exportFailed"));
        } finally {
            hide();
        }
    }, [message, projectId, t]);

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            setContextMenu(null);
            setNodeCreatePosition(null);
            setHoveredNodeId(null);
            setToolbarNodeId(null);
            setDialogNodeId(null);
            if (pendingConnectionCreateRef.current) cancelPendingConnectionCreate();
            // 点画布背景 = 用户想把注意力交回画布，把画布外输入框（Agent 聊天框、弹窗等）的焦点还掉。
            // 浏览器默认不会做这件事：背景 pointerdown 走 preventDefault（防就地输入框被抢焦点），
            // 焦点会留在原输入框里，之后的 Ctrl+V 就贴不进画布（图会被聊天框吞掉）。
            const active = document.activeElement;
            if (active instanceof HTMLElement && active !== document.body && !containerRef.current?.contains(active)) active.blur();
            if (event.button !== 0) return;

            const world = screenToCanvas(event.clientX, event.clientY);
            const nextSelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                additive: event.shiftKey,
                initialSelectedNodeIds: event.shiftKey ? Array.from(selectedNodeIdsRef.current) : [],
            };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            if (!event.shiftKey) {
                setSelectedNodeIds(new Set());
            }

            setSelectedConnectionId(null);
        },
        [cancelPendingConnectionCreate, screenToCanvas],
    );

    // Selection-only logic shared by the bubbling drag entry point and outer capture handler.
    // Returns the single target ID after the click, or null for multi-selection or deselection, to sync the toolbar.
    const selectNodeByEvent = useCallback((event: Pick<ReactMouseEvent, "shiftKey" | "metaKey" | "ctrlKey">, nodeId: string) => {
        const nextSelected = new Set(selectedNodeIdsRef.current);
        if (event.shiftKey || event.metaKey || event.ctrlKey) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
        } else if (!nextSelected.has(nodeId)) {
            nextSelected.clear();
            nextSelected.add(nodeId);
        }
        setSelectedNodeIds(nextSelected);
        const soloId = nextSelected.size === 1 && nextSelected.has(nodeId) ? nodeId : null;
        setToolbarNodeId(soloId);
        return { nextSelected, soloId };
    }, []);

    // Capture-phase selection lets any inner element, including textarea or iframe, select the node and show its toolbar.
    // It only selects; body onMouseDown still starts dragging, so text selection inside editors does not drag the node.
    // Cache the capture result for the following bubbling drag handler to avoid applying shift-selection twice.
    const pendingSelectionRef = useRef<Set<string> | null>(null);
    const handleNodeSelectCapture = useCallback(
        (event: ReactMouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            setContextMenu(null);
            setHoveredNodeId(null);
            setSelectedConnectionId(null);
            const { nextSelected } = selectNodeByEvent(event, nodeId);
            pendingSelectionRef.current = nextSelected;
        },
        [selectNodeByEvent],
    );

    const handleNodeMouseDown = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.stopPropagation();
        // Capture already selected the node; this only starts dragging, with a fallback selection if capture did not run.
        const currentNodes = nodesRef.current;
        const nextSelected = pendingSelectionRef.current ?? selectNodeByEvent(event, nodeId).nextSelected;
        pendingSelectionRef.current = null;
        const dragIds = new Set(nextSelected);
        currentNodes.forEach((node) => {
            if (!nextSelected.has(node.id)) return;
            if (node.type === CanvasNodeType.Group) {
                currentNodes.forEach((child) => {
                    if (child.metadata?.groupId === node.id) dragIds.add(child.id);
                });
            }
        });
        const initialSelectedNodes = currentNodes.filter((node) => dragIds.has(node.id)).map((node) => ({ id: node.id, x: node.position.x, y: node.position.y }));
        dragRef.current = {
            isDraggingNode: true,
            hasMoved: false,
            startX: event.clientX,
            startY: event.clientY,
            initialSelectedNodes,
        };
        dragIdsRef.current = dragIds;
        dragPreviewRef.current = null;
        dragDropGroupIdRef.current = null;
        // 缓存当前已挂载的被拖拽 DOM 节点与关联 SVG 连线，拖拽期间 60fps 纯命令式改写，松手再一次性提交 setNodes。
        const domItems: Array<{ el: HTMLElement; x: number; y: number }> = [];
        const domRoot = domNodesLayerRef.current;
        if (domRoot) {
            const initialPosMap = new Map(initialSelectedNodes.map((item) => [item.id, item]));
            const mountedEls = domRoot.querySelectorAll<HTMLElement>("[data-node-id]");
            mountedEls.forEach((el) => {
                const id = el.getAttribute("data-node-id");
                const init = id ? initialPosMap.get(id) : undefined;
                if (init) domItems.push({ el, x: init.x, y: init.y });
            });
        }
        dragDomCacheRef.current = domItems;

        const svgItems: Array<{ paths: NodeListOf<SVGPathElement>; from: CanvasNodeData; to: CanvasNodeData; moveFrom: boolean; moveTo: boolean }> = [];
        const container = containerRef.current;
        if (container && !lodRenderConnectionsRef.current) {
            const connGroups = container.querySelectorAll<SVGGElement>("g[data-conn-from][data-conn-to]");
            connGroups.forEach((g) => {
                const fromId = g.getAttribute("data-conn-from");
                const toId = g.getAttribute("data-conn-to");
                if (!fromId || !toId) return;
                const moveFrom = dragIds.has(fromId);
                const moveTo = dragIds.has(toId);
                if (!moveFrom && !moveTo) return;
                const from = nodeByIdRef.current.get(fromId);
                const to = nodeByIdRef.current.get(toId);
                if (!from || !to) return;
                svgItems.push({ paths: g.querySelectorAll<SVGPathElement>("path"), from, to, moveFrom, moveTo });
            });
        }
        dragSvgCacheRef.current = svgItems;
        // 仅保留 Group 容器 + 被拖拽节点的轻量子集用于松手前实时判入组目标，避免每帧复制 1500 个节点。
        dragGroupSnapshotRef.current = currentNodes.filter((n) => n.type === CanvasNodeType.Group || dragIds.has(n.id));

        historyPausedRef.current = true;
        nodeDraggingRef.current = true;
        setIsNodeDragging(true);
    }, []);

    const finishNodeDrag = useCallback((clientX?: number, clientY?: number) => {
        if (rafRef.current) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        if (!dragRef.current.isDraggingNode) return;

        const wasClick = !dragRef.current.hasMoved && dragRef.current.initialSelectedNodes.length === 1;
        const clickedNodeId = dragRef.current.initialSelectedNodes[0]?.id;
        const currentViewport = viewportRef.current;
        const dx = clientX == null ? 0 : (clientX - dragRef.current.startX) / currentViewport.k;
        const dy = clientY == null ? 0 : (clientY - dragRef.current.startY) / currentViewport.k;
        const initialPositions = dragRef.current.initialSelectedNodes;

        dragPreviewRef.current = null;
        dragIdsRef.current = new Set();
        // 若未真正移动或取消拖拽，把命令式改过的 DOM transform 复位
        if (!dragRef.current.hasMoved || clientX == null || clientY == null) {
            for (const item of dragDomCacheRef.current) {
                item.el.style.transform = `translate(${item.x}px, ${item.y}px)`;
            }
            lodRedrawRef.current?.();
        }
        dragDomCacheRef.current = [];
        dragSvgCacheRef.current = [];
        dragGroupSnapshotRef.current = [];
        dragDropGroupIdRef.current = null;

        historyPausedRef.current = false;
        nodeDraggingRef.current = false;
        setIsNodeDragging(false);
        setDropTargetGroupId(null);
        if (dragRef.current.hasMoved && clientX != null && clientY != null) {
            const initialMap = new Map(initialPositions.map((item) => [item.id, item]));
            const movedIds = new Set(initialMap.keys());
            setNodes((prev) => {
                const moved = prev.map((node) => {
                    const initial = initialMap.get(node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                const targetGroup = findGroupDropTarget(movedIds, moved);
                if (targetGroup) return snapNodesIntoGroup(movedIds, moved, targetGroup);
                return moved.map((node) => {
                    if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
                    const groupId = findContainingGroupId(node, moved);
                    if (node.metadata?.groupId === groupId) return node;
                    return { ...node, metadata: { ...node.metadata, groupId } };
                });
            });
        }

        dragRef.current.isDraggingNode = false;
        dragRef.current.hasMoved = false;
        dragRef.current.initialSelectedNodes = [];
        if (wasClick && clickedNodeId) {
            const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
            const clickedDefinition = clickedNode ? getNodeDefinition(clickedNode.type) : undefined;
            if (lodRenderNodesRef.current && viewportRef.current.k < 0.24) {
                // 极远俯瞰 LOD 模式下点击节点仅选中与显示悬浮工具条，不弹缩到几十像素不可读的底部大面板。
                setDialogNodeId(null);
            } else if (clickedDefinition?.hidePanel) {
                // Clicking a display-only plugin node selects it without opening a lower panel.
                setDialogNodeId((current) => (current === clickedNodeId ? current : null));
            } else if (clickedNode?.type !== CanvasNodeType.Group) {
                setDialogNodeId(clickedNodeId);
            }
        }
    }, []);

    const handleGlobalMouseMove = useCallback(
        (event: MouseEvent) => {
            const currentViewport = viewportRef.current;

            if (dragRef.current.isDraggingNode) {
                const dx = (event.clientX - dragRef.current.startX) / currentViewport.k;
                const dy = (event.clientY - dragRef.current.startY) / currentViewport.k;
                if (Math.abs(event.clientX - dragRef.current.startX) > 3 || Math.abs(event.clientY - dragRef.current.startY) > 3) {
                    dragRef.current.hasMoved = true;
                }

                // 60fps 命令式拖拽：直接更新被拖拽 DOM transform / SVG 贝塞尔 / LOD 画布，0 次 setNodes，松手一次性提交。
                if (rafRef.current) cancelAnimationFrame(rafRef.current);
                rafRef.current = requestAnimationFrame(() => {
                    rafRef.current = null;
                    if (!dragRef.current.isDraggingNode) return;
                    const dragIds = dragIdsRef.current;
                    dragPreviewRef.current = { ids: dragIds, dx, dy };

                    const domItems = dragDomCacheRef.current;
                    for (let i = 0; i < domItems.length; i++) {
                        const item = domItems[i];
                        item.el.style.transform = `translate(${item.x + dx}px, ${item.y + dy}px)`;
                    }

                    const svgItems = dragSvgCacheRef.current;
                    for (let i = 0; i < svgItems.length; i++) {
                        const item = svgItems[i];
                        const startX = item.from.position.x + (item.moveFrom ? dx : 0) + item.from.width;
                        const startY = item.from.position.y + (item.moveFrom ? dy : 0) + item.from.height * 0.5;
                        const endX = item.to.position.x + (item.moveTo ? dx : 0);
                        const endY = item.to.position.y + (item.moveTo ? dy : 0) + item.to.height * 0.5;
                        const curve = Math.max(Math.abs(endX - startX) * 0.5, 50);
                        const d = `M ${startX} ${startY} C ${startX + curve} ${startY}, ${endX - curve} ${endY}, ${endX} ${endY}`;
                        for (let p = 0; p < item.paths.length; p++) {
                            item.paths[p].setAttribute("d", d);
                        }
                    }

                    if (lodRenderNodesRef.current || lodRenderConnectionsRef.current) {
                        lodRedrawRef.current?.();
                    }

                    // 仅对「组容器 + 被拖拽节点」小集合检测入组高亮，目标未变不触发 React 更新。
                    const snapshot = dragGroupSnapshotRef.current;
                    if (snapshot.length > dragIds.size) {
                        const movedSubset = snapshot.map((n) =>
                            dragIds.has(n.id) ? { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } } : n,
                        );
                        const nextDropId = findGroupDropTarget(dragIds, movedSubset)?.id || null;
                        if (nextDropId !== dragDropGroupIdRef.current) {
                            dragDropGroupIdRef.current = nextDropId;
                            setDropTargetGroupId(nextDropId);
                        }
                    }
                });
                return;
            }

            if (connectingParamsRef.current && !pendingConnectionCreateRef.current) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, connectingParamsRef.current);
                connectionTargetNodeIdRef.current = dropTarget.nodeId;
                setConnectionTargetNodeId(dropTarget.nodeId);
                setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            }
        },
        [finishNodeDrag, getConnectionDropTarget, screenToCanvas],
    );

    const handleGlobalPointerMove = useCallback(
        (event: PointerEvent) => {
            if (!selectionBoxRef.current) return;

            if (event.buttons === 0) {
                if (marqueeRafRef.current !== null) {
                    cancelAnimationFrame(marqueeRafRef.current);
                    marqueeRafRef.current = null;
                }
                pendingMarqueeEventRef.current = null;
                selectionBoxRef.current = null;
                setSelectionBox(null);
                return;
            }

            // 框选拖拽经 rAF 合并 + 空间哈希查询 + 集合比对：1500 节点下不再 120Hz 全表扫与无意义重建 selectedNodeIds。
            pendingMarqueeEventRef.current = { clientX: event.clientX, clientY: event.clientY, buttons: event.buttons };
            if (marqueeRafRef.current !== null) return;
            marqueeRafRef.current = requestAnimationFrame(() => {
                marqueeRafRef.current = null;
                const pending = pendingMarqueeEventRef.current;
                const currentSelection = selectionBoxRef.current;
                if (!pending || !currentSelection) return;

                const world = screenToCanvas(pending.clientX, pending.clientY);
                const rectX = Math.min(currentSelection.startWorldX, world.x);
                const rectY = Math.min(currentSelection.startWorldY, world.y);
                const rectW = Math.abs(world.x - currentSelection.startWorldX);
                const rectH = Math.abs(world.y - currentSelection.startWorldY);
                const nextSelected = new Set<string>(currentSelection.additive ? currentSelection.initialSelectedNodeIds : []);
                const hits = spatialIndexRef.current.queryRect(rectX, rectY, rectX + rectW, rectY + rectH);
                for (let i = 0; i < hits.length; i++) {
                    nextSelected.add(hits[i].id);
                }

                const nextSelectionBox = { ...currentSelection, currentWorldX: world.x, currentWorldY: world.y };
                selectionBoxRef.current = nextSelectionBox;
                setSelectionBox(nextSelectionBox);

                const prevSelected = selectedNodeIdsRef.current;
                let changed = prevSelected.size !== nextSelected.size;
                if (!changed) {
                    for (const id of nextSelected) {
                        if (!prevSelected.has(id)) {
                            changed = true;
                            break;
                        }
                    }
                }
                if (changed) {
                    setSelectedNodeIds(nextSelected);
                }
            });
        },
        [screenToCanvas],
    );

    const handleGlobalMouseUp = useCallback(
        (event: MouseEvent) => {
            finishNodeDrag(event.clientX, event.clientY);

            if (marqueeRafRef.current !== null) {
                cancelAnimationFrame(marqueeRafRef.current);
                marqueeRafRef.current = null;
            }
            pendingMarqueeEventRef.current = null;
            selectionBoxRef.current = null;
            setSelectionBox(null);

            if (pendingConnectionCreateRef.current) return;

            const currentConnection = connectingParamsRef.current;
            if (currentConnection) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, currentConnection);
                if (dropTarget.nodeId) {
                    connectNodes(currentConnection, dropTarget.nodeId);
                    setConnecting(null);
                } else if (dropTarget.isNearNode) {
                    setConnecting(null);
                } else {
                    setMouseWorld(screenToCanvas(event.clientX, event.clientY));
                    setPendingConnectionCreate({ connection: currentConnection, position: screenToCanvas(event.clientX, event.clientY) });
                }
            }
        },
        [connectNodes, finishNodeDrag, getConnectionDropTarget, screenToCanvas, setConnecting],
    );

    useEffect(() => {
        const handlePointerUp = (event: PointerEvent) => finishNodeDrag(event.clientX, event.clientY);
        const cancelNodeDrag = () => finishNodeDrag();
        window.addEventListener("mousemove", handleGlobalMouseMove);
        window.addEventListener("mouseup", handleGlobalMouseUp);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", cancelNodeDrag);
        window.addEventListener("blur", cancelNodeDrag);
        window.addEventListener("pointermove", handleGlobalPointerMove);
        return () => {
            window.removeEventListener("mousemove", handleGlobalMouseMove);
            window.removeEventListener("mouseup", handleGlobalMouseUp);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", cancelNodeDrag);
            window.removeEventListener("blur", cancelNodeDrag);
            window.removeEventListener("pointermove", handleGlobalPointerMove);
        };
    }, [finishNodeDrag, handleGlobalMouseMove, handleGlobalMouseUp, handleGlobalPointerMove]);

    /**
     * 本地文件 → 图片节点。**先落占位节点、再上传**。
     *
     * 以前是「等上传完再建节点」：外网走隧道时一张手机照片要几十秒，这段时间画布上什么都不出现，
     * 用户以为图丢了。现在先量本地尺寸、摆一张闪烁的占位图（本地预览地址在 `metadata.uploadPreview`，
     * 见 canvas-node 的 `UploadingImageContent`），上传完再落成正式节点。
     *
     * 上传失败时**移除占位节点**，回到改动前的行为 —— 不留下裂图。
     */
    const createImageFileNode = useCallback(async (file: File, position: Position) => {
        const preview = await readLocalImagePreview(file);
        const size = fitNodeSize(preview.width, preview.height);
        const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newNode: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: file.name,
            position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
            width: size.width,
            height: size.height,
            metadata: { uploading: true, uploadPreview: preview.url, naturalWidth: preview.width, naturalHeight: preview.height, mimeType: preview.mimeType },
        };

        setNodes((prev) => [...prev, newNode]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);

        try {
            const image = await uploadImage(file);
            setNodes((prev) => prev.map((node) => (node.id === id ? { ...node, metadata: { ...node.metadata, ...imageMetadata(image), uploading: undefined, uploadPreview: undefined } } : node)));
            // 生成面板照旧在上传成功后才打开：上传期间就弹出来，面板里那块「上传参考图」区域
            // 会对着一个还没有内容的节点，看着像坏了。
            setDialogNodeId(id);
        } catch {
            setNodes((prev) => prev.filter((node) => node.id !== id));
            setSelectedNodeIds((prev) => (prev.has(id) ? new Set<string>() : prev));
        } finally {
            releaseLocalImagePreview(preview.url);
        }
    }, []);

    /**
     * 绘画弹窗的产物落成一个普通图片节点。
     *
     * 不新增节点类型：画的草图就是一张图片，复用 Image 节点意味着节点注册表、
     * 渲染映射、后端存储全都不用动。位置取画布中心（与工具栏其它「新增节点」一致），
     * 且**不自动打开生成面板** —— 用户要的是「画完得到一张图」，多弹一层会打断。
     */
    const createDrawingNode = useCallback(
        async (payload: CanvasDrawPayload) => {
            setDrawDialogOpen(false);
            // compress: false 是硬要求：这是用户产出的原图，重编码成 WebP 属于毁坏交付物。
            const image = await uploadImage(payload.blob, { compress: false });
            const size = fitNodeSize(image.width, image.height);
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const center = getCanvasCenter();
            setNodes((prev) => [
                ...prev,
                {
                    id,
                    type: CanvasNodeType.Image,
                    title: t("canvas.draw.nodeTitle"),
                    position: { x: center.x - size.width / 2, y: center.y - size.height / 2 },
                    width: size.width,
                    height: size.height,
                    metadata: imageMetadata(image),
                },
            ]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
        },
        [getCanvasCenter, t],
    );

    const createVideoFileNode = useCallback(async (file: File, position: Position) => {
        const video = await uploadMediaFile(file, "video");
        const size = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
        const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Video,
                title: file.name,
                position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
                width: size.width,
                height: size.height,
                metadata: videoMetadata(video),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const createAudioFileNode = useCallback(async (file: File, position: Position) => {
        const audio = await uploadMediaFile(file, "audio");
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
        const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Audio,
                title: file.name,
                position: { x: position.x - spec.width / 2, y: position.y - spec.height / 2 },
                width: spec.width,
                height: spec.height,
                metadata: audioMetadata(audio),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
    }, []);

    const createTextNodeFromClipboard = useCallback(
        (text: string, position?: Position) => {
            const trimmed = text.trim();
            if (!trimmed) return false;

            const node = {
                ...createCanvasNode(CanvasNodeType.Text, position || getCanvasCenter(), { content: trimmed, status: NODE_STATUS_SUCCESS }),
                title: trimmed.slice(0, 32) || t("canvas.projectPage.clipboardText"),
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
            setContextMenu(null);
            setDialogNodeId(node.id);
            return true;
        },
        [getCanvasCenter, t],
    );

    /**
     * 粘贴入口（由原生 `paste` 事件驱动，见下方监听）。
     *
     * 分支顺序就是修掉「贴出旧节点」的关键 —— 以前是「内存快照优先，且快照永不失效」，
     * 于是用户在画布外交了别的东西回来，贴出来的还是那个旧节点。现在按**剪贴板里实际是什么**判断：
     *   ① 私有类型（本应用复制的节点）→ 贴节点
     *   ② 图片/视频/音频文件 → 建文件节点
     *   ③ 文本 → 建文本节点
     *   ④ 剪贴板里什么都没有（浏览器不给内容，如剪贴板清空）→ 才退回内存快照
     * 只要剪贴板里有别的内容，就绝不会贴出旧节点。
     *
     * 用 `clipboardData` 而不是 `navigator.clipboard`：前者不需要权限、不需要安全上下文，
     * 同事从局域网 http 地址进来时同样可用（原先那条路在那里是静默失效的）。
     */
    const handleCanvasPaste = useCallback(
        (dataTransfer: DataTransfer | null) => {
            if (!dataTransfer) return;
            const position = pointerWorldRef.current || getCanvasCenter();

            const payload = readCanvasClipboard(dataTransfer);
            if (payload) {
                pasteCanvasNodes(payload, position);
                message.success(t("canvas.projectPage.clipboardNodesPasted", { count: payload.nodes.length }));
                return;
            }

            const media = clipboardMediaFiles(dataTransfer);
            if (media.length) {
                const STAGGER = 40;
                media.forEach((file, index) => {
                    const pos = { x: position.x + index * STAGGER, y: position.y + index * STAGGER };
                    if (file.type.startsWith("video/")) void createVideoFileNode(file, pos);
                    else if (file.type.startsWith("audio/")) void createAudioFileNode(file, pos);
                    else void createImageFileNode(file, pos);
                });
                message.success(t("canvas.projectPage.clipboardImageAdded"));
                return;
            }

            const text = clipboardText(dataTransfer);
            if (createTextNodeFromClipboard(text, position)) {
                message.success(t("canvas.projectPage.clipboardTextAdded"));
                return;
            }

            // 剪贴板里既没有可识别的文件/文本，也没有本应用的私有类型。
            // 唯一还值得试的是内存快照（例如浏览器拒绝把私有类型交给页面，写入失败但本页仍可粘贴）。
            // ⚠️ 只有剪贴板**确实为空**才走这条 —— 有别的内容还贴旧节点就是这次的 bug。
            if (!hasForeignClipboardContent(dataTransfer) && clipboardRef.current?.nodes.length) {
                pasteCanvasNodes({ ...clipboardRef.current, version: 1, copiedAt: 0 }, position);
                message.success(t("canvas.projectPage.clipboardNodesPasted", { count: clipboardRef.current.nodes.length }));
                return;
            }

            message.warning(t("canvas.projectPage.clipboardNothing"));
        },
        [createAudioFileNode, createImageFileNode, createTextNodeFromClipboard, createVideoFileNode, getCanvasCenter, message, pasteCanvasNodes, t],
    );

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;
            const isEditableTarget = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || Boolean(target?.closest("[contenteditable='true']"));
            // 全局快捷键 Cmd/Ctrl + I：一键唤起/收起 Agent 侧边栏（编辑态内不抢键）。
            if (isModifierShortcut && !event.shiftKey && !event.altKey && key === "i" && !isEditableTarget) {
                event.preventDefault();
                toggleAgentPanel();
                return;
            }
            if (isEditableTarget || target?.closest("[data-canvas-no-zoom],[data-canvas-shortcuts-ignore]")) return;

            if (isModifierShortcut && key === "c" && window.getSelection()?.toString()) return;

            if (isModifierShortcut && !event.altKey && key === "z") {
                event.preventDefault();
                if (event.shiftKey) redoCanvas();
                else undoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "y") {
                event.preventDefault();
                redoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "a") {
                event.preventDefault();
                setSelectedNodeIds(new Set(nodesRef.current.map((node) => node.id)));
                setSelectedConnectionId(null);
                setContextMenu(null);
                setSelectionBox(null);
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "c") {
                // 这里**不** preventDefault：画布复制的落笔由原生 `copy` 事件完成（见下方监听），
                // 掐掉默认行为就等于掐掉了那个事件。选中有文字时上面已提前 return，走浏览器原生复制。
                copySelectedNodes();
                return;
            }

            // Ctrl/Cmd+V 不在这里处理：交给原生 `paste` 事件（见下方的 copy/paste 监听）。
            // 这里若 preventDefault 会把 paste 事件一起掐掉，反而拿不到剪贴板内容。

            // Shift + 1 适应全部节点；Shift + 2 聚焦选中节点
            if (!isModifierShortcut && !event.altKey && event.shiftKey && event.code === "Digit1") {
                event.preventDefault();
                fitAllNodes();
                return;
            }
            if (!isModifierShortcut && !event.altKey && event.shiftKey && event.code === "Digit2") {
                event.preventDefault();
                fitSelectedNodes();
                return;
            }

            // Ctrl/Cmd + =/+ / - / 0：平滑对数缩放与重置视图快捷键。
            if (isModifierShortcut && !event.altKey && (event.key === "=" || event.key === "+")) {
                event.preventDefault();
                canvasHandleRef.current?.zoomByFactor(1.25);
                return;
            }
            if (isModifierShortcut && !event.altKey && (event.key === "-" || event.key === "_")) {
                event.preventDefault();
                canvasHandleRef.current?.zoomByFactor(1 / 1.25);
                return;
            }
            if (isModifierShortcut && !event.altKey && event.key === "0") {
                event.preventDefault();
                resetViewport();
                return;
            }

            // Alt+L：多选节点一键聚合连线（直接接入现有目标节点或在右侧新建生成节点）
            if (!isModifierShortcut && event.altKey && !event.shiftKey && key === "l") {
                event.preventDefault();
                batchWireSelectedNodes();
                return;
            }

            // Ctrl/Cmd+G：编组当前多选（与右键「编组」同一路径）。
            if (isModifierShortcut && !event.altKey && !event.shiftKey && key === "g") {
                event.preventDefault();
                groupSelectedNodes();
                return;
            }

            if (event.key === "Delete" || event.key === "Backspace") {
                if (selectedNodeIdsRef.current.size) {
                    deleteNodes(new Set(selectedNodeIdsRef.current));
                } else if (selectedConnectionId) {
                    deleteConnection(selectedConnectionId);
                }
            }

            if (event.key === "Escape") {
                setSelectedNodeIds(new Set());
                setSelectedConnectionId(null);
                setContextMenu(null);
                setNodeCreatePosition(null);
                setSelectionBox(null);
                setConnecting(null);
                setHoveredNodeId(null);
                setToolbarNodeId(null);
                setDialogNodeId(null);
                setInfoNodeId(null);
                setCropNodeId(null);
                setMaskEditNodeId(null);
                setPendingConnectionCreate(null);
            }
        };

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [batchWireSelectedNodes, copySelectedNodes, deleteConnection, deleteNodes, fitAllNodes, fitSelectedNodes, groupSelectedNodes, redoCanvas, resetViewport, selectedConnectionId, setConnecting, toggleAgentPanel, undoCanvas]);

    /**
     * 剪贴板：`copy` 写私有类型、`paste` 读。
     *
     * 挂在 window 上而不是画布容器上 —— 焦点常常不在画布（比如刚点过侧边栏），
     * 挂在容器上会收不到事件。相应地**必须排除可编辑区域与弹窗**，否则往输入框粘贴
     * 会冒泡到这里、同时生成一个画布节点。
     *
     * 也不用「容器是否含焦点」判断：那样在刚打开画布、还没点过任何地方时会失效。
     */
    useEffect(() => {
        const handleCopy = (event: ClipboardEvent) => {
            // 只认「刚刚由 copySelectedNodes 发起的」那一次。窗口取 1 秒：execCommand 是同步派发的，
            // 实际间隔是 0ms；给一点余量是为了兼容个别浏览器的异步派发，同时避免把用户
            // 在别处（如节点标题输入框）发起的复制误当成画布复制。
            if (Date.now() - canvasCopyAtRef.current > 1000) return;
            const payload = clipboardRef.current;
            if (!payload?.nodes.length) return;
            // 阻止默认行为：否则浏览器会把「当前选区」一并写进剪贴板，和我们的私有类型混在一起
            //（`execCommand('copy')` 触发的这次复制尤其明显）。剪贴板里只留节点载荷，语义才唯一。
            event.preventDefault();
            writeCanvasClipboard(event.clipboardData, buildCanvasClipboardPayload(payload.nodes, payload.connections));
        };

        const handlePaste = (event: ClipboardEvent) => {
            // 可编辑区域的原生粘贴要放行，但**只放行真看得见的**：焦点会卡在留在 DOM 里的
            // 隐藏输入框（Agent 面板收起后不卸载、画布点击 preventDefault 不转移焦点），
            // 那时用户是对着画布粘贴，不能让看不见的输入框把内容吞掉。
            if (isClipboardEditableTarget(event.target) && isElementRendered(event.target)) return;
            // 顺手把卡在隐藏输入框里的焦点还掉：不还的话 keydown 快捷键也会跟着一起哑掉。
            if (document.activeElement instanceof HTMLElement && !isElementRendered(document.activeElement)) document.activeElement.blur();
            // 阻止浏览器默认粘贴，避免不可编辑区里出现「什么都不显示但已插入」的残留；
            // 拿到的 clipboardData 足够我们把内容建成节点。
            event.preventDefault();
            handleCanvasPaste(event.clipboardData);
        };

        window.addEventListener("copy", handleCopy);
        window.addEventListener("paste", handlePaste);
        return () => {
            window.removeEventListener("copy", handleCopy);
            window.removeEventListener("paste", handlePaste);
        };
    }, [handleCanvasPaste]);

    // 记录光标所在的画布坐标，粘贴时贴到那里（Figma 手感）。
    // 用 pointermove 而非 mousemove：触控板/触屏也能更新。
    useEffect(() => {
        const handlePointerMove = (event: PointerEvent) => {
            if (!containerRef.current) return;
            const rect = containerRef.current.getBoundingClientRect();
            if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return;
            pointerWorldRef.current = screenToCanvas(event.clientX, event.clientY);
        };
        window.addEventListener("pointermove", handlePointerMove, { passive: true });
        return () => window.removeEventListener("pointermove", handlePointerMove);
    }, [screenToCanvas]);

    const handleConnectStart = useCallback(
        (event: ReactMouseEvent, nodeId: string, handleType: "source" | "target") => {
            event.stopPropagation();
            setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            setConnecting({ nodeId, handleType });
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
            setSelectedConnectionId(null);
        },
        [screenToCanvas, setConnecting],
    );

    const handleNodeResize = useCallback((nodeId: string, width: number, height: number, position?: Position) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, width, height, position: position || node.position } : node)));
    }, []);

    const handleNodeResizeStart = useCallback(() => {
        setIsNodeResizing(true);
    }, []);
    const handleNodeResizeEnd = useCallback(() => setIsNodeResizing(false), []);

    const toggleNodeFreeResize = useCallback((nodeId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const freeResize = !node.metadata?.freeResize;
                if (freeResize || node.type !== CanvasNodeType.Image) return { ...node, metadata: { ...node.metadata, freeResize } };
                const ratio = (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1);
                const height = node.width / ratio;
                return { ...node, height, position: { x: node.position.x, y: node.position.y + node.height / 2 - height / 2 }, metadata: { ...node.metadata, freeResize } };
            }),
        );
    }, []);

    const handleNodeContentChange = useCallback((nodeId: string, content: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, content } } : node)));
    }, []);

    const handleNodeTitleChange = useCallback((nodeId: string, title: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, title } : node)));
    }, []);

    const handleNodePromptChange = useCallback((nodeId: string, prompt: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt } } : node)));
    }, []);

    const handleConfigNodeChange = useCallback((nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? applyNodeConfigPatch(node, patch) : node)));
    }, []);

    /**
     * 视频卡片自愈：storeGeneratedVideo 落库的宽高在后台标签页/慢隧道下可能是 readVideoMeta
     * 超时后的空值（卡片摆成默认横版，竖片 object-contain 出黑边，2026-10-27 用户实测）。
     * 卡片上的 <video> 真正加载后拿实际 videoWidth/Height 回写一次；卡长按创建同一套
     * fitNodeSize 重算（宽随档、高等比），已正确的节点因元数据相等不会重复触发。
     */
    const handleVideoNaturalSize = useCallback((nodeId: string, width: number, height: number) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const nextSize = fitNodeSize(width, height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                return { ...node, width: nextSize.width, height: nextSize.height, metadata: { ...node.metadata, naturalWidth: width, naturalHeight: height } };
            }),
        );
    }, []);

    /**
     * 兜底：老画布里的 loading 节点没有 `generationStartedAt`（本次改动之前落的库），
     * 组件挂载时补一个起点，否则那些节点会一直从 0 开始计时。
     * 只在该字段缺失时写，正常路径（生成时就写好）不会被这个覆盖。
     */
    const handleStartTiming = useCallback((nodeId: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId && node.metadata?.generationStartedAt == null ? { ...node, metadata: { ...node.metadata, generationStartedAt: Date.now() } } : node)));
    }, []);

    const downloadNodeImage = useCallback((node: CanvasNodeData) => {
        if ((node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) || !node.metadata?.content) return;
        const ext = node.type === CanvasNodeType.Video ? "mp4" : node.type === CanvasNodeType.Audio ? audioExtension(node.metadata.mimeType) : imageExtension(node.metadata.content, node.metadata.mimeType);
        void downloadCanvasMedia({
            storageKey: node.metadata.storageKey,
            url: node.metadata.content,
            filename: `canvas-${node.type}-${node.id}.${ext}`,
            isImage: node.type === CanvasNodeType.Image,
        });
    }, []);

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData) => {
            if (node.type === CanvasNodeType.Text) {
                const content = node.metadata?.content?.trim();
                if (!content) return message.error(t("canvas.projectPage.noTextToSave"));
                addAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasText"), coverUrl: "", tags: [], source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id } });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (node.type === CanvasNodeType.Video) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noVideoToSave"));
                addAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasVideo"),
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, width: node.width, height: node.height, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (!node.metadata?.content) return message.error(t("canvas.projectPage.noImageToSave"));
            // ⚠️ 这里**必须**存一个当场就能用的 URL。
            // 曾经写成 `node.metadata.storageKey ? "" : content`（想省掉"已在 blob 里存过"的重复 URL），
            // 但 storageKey 对应的 dataUrl 只在**下次打开页面**时才由 use-asset-store 的 rehydrate 还原 ——
            // 于是同一个会话里「加入资产 → 立刻插回画布」拿到的是空串，节点只剩提示词没有图。
            // 现在存 URL 只多几十字节（是 /api/fs/raw/xxx 之类的短地址，不是 data URL），换确定性。
            const dataUrl = node.metadata.content;
            addAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasImage"),
                coverUrl: node.metadata.content,
                tags: [],
                source: "Canvas",
                data: {
                    dataUrl,
                    storageKey: node.metadata.storageKey,
                    width: node.metadata.naturalWidth || node.width,
                    height: node.metadata.naturalHeight || node.height,
                    bytes: node.metadata.bytes || getDataUrlByteSize(dataUrl),
                    mimeType: node.metadata.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
            });
            message.success(t("common.addedToAssets"));
        },
        [addAsset, message, t],
    );

    /**
     * 反推提示词：**只建一张文本卡片**，把反推指令直接写在卡片上，只连一条线（参考图 → 卡片）。
     *
     * 为什么不再建「文本 + 配置」两个节点：Config 的 `@[node:id]` 组装机制只能引用**上游节点**，
     * 所以指令必须先变成一个节点才能被 Config 用上 —— 那是绕路。现在改成给文本卡片一个
     * `reverseSourceNodeId` 标记，生成时（见 handleGenerateNode 的 isReverseNode 分支）
     * 直接拿卡片 content 当指令、按该 id 取参考图，卡片本身不需要额外的配置节点。
     *
     * 卡片外观就是普通文本卡片（双击可改指令），模型选择与「反推」按钮在卡片下方的面板里。
     */
    const createImageReversePromptNodes = useCallback(
        (node: CanvasNodeData) => {
            if (node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                message.warning(t("canvas.projectPage.emptyReverse"));
                return;
            }

            const gap = 96;
            const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
            const centerY = node.position.y + node.height / 2;
            const preset = t("canvas.projectPage.reversePreset");
            const reverseNode = {
                ...createCanvasNode(
                    CanvasNodeType.Text,
                    { x: node.position.x + node.width + gap + textSpec.width / 2, y: centerY },
                    {
                        content: preset,
                        prompt: preset,
                        status: NODE_STATUS_SUCCESS,
                        fontSize: 14,
                        model: effectiveConfig.textModel || effectiveConfig.model || defaultConfig.textModel,
                        count: 1,
                        // 反推卡片的标记 + 参考图来源。两者都要，前者决定走反推分支，后者决定取哪张图。
                        reverseSourceNodeId: node.id,
                    },
                ),
                title: t("canvas.projectPage.reverseTitle"),
            };

            setNodes((prev) => [...prev, reverseNode]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: reverseNode.id }]);
            setSelectedNodeIds(new Set([reverseNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(reverseNode.id);
            setContextMenu(null);
        },
        [effectiveConfig.model, effectiveConfig.textModel, message, t],
    );

    /**
     * 裁剪（工具栏「裁剪」）：**先落占位节点再算**，与超分/抠图同一套非阻塞模式。
     *
     * 裁剪本身是本地 canvas 操作，通常 1s 内完成；但大图编码 + 经隧道上传要几秒，
     * 改造前是「等全部跑完才突然冒出节点」—— 用户点确认后没有任何反馈，以为按钮没反应。
     * 所以这里立刻连一根血统线、落一张 loading 卡（文案走 `cropping` 这个 loading kind），
     * 成功后就地补上 content/尺寸，失败标 error。
     *
     * 与超分/抠图的差异（有意）：裁剪产物是纯本地派生，没有可取消的上游请求，
     * 所以不登记 `startGenerationRequest` / `runningNodeId`（那张卡上不该出现「停止」）；
     * 中断的占位节点由 `resetInterruptedGeneration` 直接丢弃（没有产物、也续不回来）。
     */
    const cropImageNode = useCallback(
        async (node: CanvasNodeData, crop: CanvasImageCropRect) => {
            const source = node.metadata?.content;
            if (!source) return;
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const prompt = node.metadata?.prompt;
            // 裁剪框是 0–1 归一化坐标：先按「源图自然尺寸 × 框比例」估成品尺寸，出图后卡片不跳大小。
            const srcWidth = node.metadata?.naturalWidth || node.width || 1;
            const srcHeight = node.metadata?.naturalHeight || node.height || 1;
            const placeholder = fitNodeSize(Math.max(1, Math.round(srcWidth * crop.width)), Math.max(1, Math.round(srcHeight * crop.height)), imageConfig.width, imageConfig.height);

            // ① 先落节点 + 连线 + 关弹窗 —— 这一步之后用户就能自由操作了。
            setCropNodeId(null);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: t("canvas.imageTools.crop"),
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: placeholder.width,
                    height: placeholder.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), cropping: true },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(null);

            // ② 后台执行。
            const startedAt = Date.now();
            try {
                const cropped = await cropDataUrl(source, crop, { mimeType: node.metadata?.mimeType });
                // 派生图继承原图格式，且不再压缩：用户拿走的是"原图的裁切"，不该被重编码。
                const image = await uploadImage(cropped, { compress: false });
                const size = fitNodeSize(image.width, image.height, imageConfig.width, imageConfig.height);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === childId
                            ? {
                                  ...item,
                                  width: size.width,
                                  height: size.height,
                                  metadata: {
                                      ...item.metadata,
                                      ...imageMetadata(image),
                                      prompt,
                                      status: NODE_STATUS_IDLE,
                                      cropping: false,
                                      errorDetails: undefined,
                                      generationDurationMs: Date.now() - startedAt,
                                  },
                              }
                            : item,
                    ),
                );
                // 面板已被用户打开在别的节点上时不抢焦点，只有仍关着才替用户打开。
                setDialogNodeId((prev) => prev ?? childId);
            } catch (error) {
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, cropping: false, errorDetails } } : item)));
            }
        },
        [t],
    );

    /** 「编辑图片」保存：编辑器产物是派生图 —— 不压缩，落成新节点并连一根血统线（与裁剪/切分一致）。 */
    const applyEditedImage = useCallback(
        async (node: CanvasNodeData, dataUrl: string) => {
            setImageEditorNodeId(null);
            const image = await uploadImage(dataUrl, { compress: false });
            const width = Math.min(node.width, Math.max(220, image.width));
            const ratio = image.width ? image.height / image.width : 1;
            const childId = nanoid();
            const child: CanvasNodeData = {
                id: childId,
                type: CanvasNodeType.Image,
                title: t("canvas.imageEditor.resultTitle", { name: node.title || t("assets.kinds.image") }),
                position: { x: node.position.x + node.width + 96, y: node.position.y },
                width,
                height: width * ratio,
                metadata: {
                    ...imageMetadata(image),
                    prompt: node.metadata?.prompt,
                },
            };
            setNodes((prev) => [...prev, child]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            message.success(t("canvas.imageEditor.saved"));
        },
        [message, t],
    );

    const splitImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageSplitParams) => {
            if (!node.metadata?.content) return;
            setSplitNodeId(null);
            const pieces = await splitDataUrl(node.metadata.content, params, { mimeType: node.metadata.mimeType });
            const gap = 16;
            const cellWidth = node.width / params.columns;
            const cellHeight = node.height / params.rows;
            const startX = node.position.x + node.width + 96;
            const startY = node.position.y;
            const childNodes = await Promise.all(
                pieces.map(async (piece) => {
                    const image = await uploadImage(piece.dataUrl, { compress: false });
                    const id = nanoid();
                    return {
                        id,
                        type: CanvasNodeType.Image,
                        title: t("canvas.projectPage.splitTitle", { name: node.title || t("assets.kinds.image"), row: piece.row + 1, column: piece.column + 1 }),
                        position: { x: startX + piece.column * (cellWidth + gap), y: startY + piece.row * (cellHeight + gap) },
                        width: cellWidth,
                        height: cellHeight,
                        metadata: {
                            ...imageMetadata(image),
                            prompt: node.metadata?.prompt,
                        },
                    } satisfies CanvasNodeData;
                }),
            );
            setNodes((prev) => [...prev, ...childNodes]);
            setConnections((prev) => [...prev, ...childNodes.map((child) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: child.id }))]);
            setSelectedNodeIds(new Set(childNodes.map((child) => child.id)));
            setSelectedConnectionId(null);
            setDialogNodeId(null);
            message.success(t("canvas.projectPage.splitSuccess", { count: childNodes.length }));
        },
        [message, t],
    );

    const maskEditImageNode = useCallback(
        async (node: CanvasNodeData, payload: CanvasImageMaskEditPayload) => {
            if (!node.metadata?.content) return;
            const baseConfig = buildGenerationConfig(effectiveConfig, node, "image");
            // 弹窗里显式选过模型 → 覆盖本次请求的 generationConfig；节点元数据只记生成记录 model，不落 modelExplicit（语义见 docs/局部修改与抠图修复-2026-11-11.md 2.1）。
            const generationConfig = {
                ...baseConfig,
                ...(payload.model ? { model: payload.model } : {}),
                ...(payload.resolution ? { resolution: payload.resolution } : {}),
                count: "1",
                size: node.metadata?.size || "auto",
            };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const isBoxMode = payload.editKind === "box" && Boolean(payload.annotatedDataUrl);
            const userPrompt = payload.prompt.trim();
            const regionLines = isBoxMode && payload.boxRegions?.length
                ? `\n框选区域编号：${payload.boxRegions.map((r) => `#${r.index}[x=${r.x},y=${r.y},w=${r.w},h=${r.h}]`).join(" ")}`
                : "";
            const prompt = isBoxMode
                ? `按图中彩色编号框选区域进行修改，去掉辅助框与编号数字，保持其余区域光影和构图自然一致：${userPrompt}${regionLines}`
                : t("canvas.projectPage.maskPrompt", { prompt: userPrompt });
            const childId = nanoid();
            const source = {
                id: node.id,
                name: `${node.title || node.id}.png`,
                type: isBoxMode ? "image/png" : node.metadata.mimeType || "image/png",
                dataUrl: isBoxMode ? payload.annotatedDataUrl! : node.metadata.content,
                storageKey: isBoxMode ? undefined : node.metadata.storageKey,
            };
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [source]);
            setMaskEditNodeId(null);
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: userPrompt.slice(0, 32) || t("canvas.projectPage.maskResult"),
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: node.width,
                    height: node.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionId(null);
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            const maskStartTime = Date.now();
            try {
                const maskRef = isBoxMode ? undefined : { id: `${node.id}-mask`, name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl! };
                const image = await requestEdit(generationConfig, prompt, [source], maskRef, generationTaskOptions(controller, childId)).then((items) => items[0]);
                const uploaded = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
                const size = fitNodeSize(uploaded.width || node.width, uploaded.height || node.height, node.width, node.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata, generationDurationMs: Date.now() - maskStartTime } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.maskFailed");
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    /**
     * 分层 PNG（模式 C：一键直出 / 先识别微调后生成）：
     * - 立即在原图右侧自动避让创建一个编组（Group）与 N 个占位图片节点（全部由原图连线指向）；
     * - 模式 A（params.autoPlan=true）：后台先调视觉模型识别 N 个图层，识别完成后即时刷新节点标题与 Prompt；
     * - 模式 B（params.autoPlan=false）：直接用弹窗内用户微调好的图层清单；
     * - SR 等常规线路按 3 路并发，Flow 串行线路（banana-3）自动降为 1 路串行并使用纯色隔离底 + 服务端抠图兜底；
     * - 每个分层节点独立注册取消/重试，任意单层失败不影响其余层。
     */
    const layerSplitImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasLayerSplitParams) => {
            if (!node.metadata?.content) return;
            const count = clampLayerCount(params.count);
            const baseConfig = buildGenerationConfig(effectiveConfig, node, "image");
            const origW = Math.round(Number(node.metadata.naturalWidth || node.width) || 0);
            const origH = Math.round(Number(node.metadata.naturalHeight || node.height) || 0);
            const aspect = aspectRatioFromImageSize(origW, origH);
            const model = params.model || baseConfig.model;
            const resolution = params.resolution || "auto";
            // 「自动」= 原图是什么尺寸就按什么尺寸出（像素超下限或比例超 3:1 时回退比例串）。
            const useOriginalPixels =
                resolution === "auto" &&
                origW > 0 &&
                origH > 0 &&
                origW * origH >= 262144 &&
                Math.max(origW, origH) / Math.min(origW, origH) <= 3;
            const requestSize = useOriginalPixels ? `${origW}x${origH}` : aspect;
            const checkConfig = { ...baseConfig, ...(model ? { model } : {}), resolution, count: "1", size: requestSize };
            if (!isAiConfigReady(checkConfig, checkConfig.model)) {
                openConfigDialog(true);
                return;
            }

            const isSerialFlow = isSerialFlowNanoModel(effectiveConfig, checkConfig.model);
            const source = {
                id: node.id,
                name: `${node.title || node.id}.png`,
                type: node.metadata.mimeType || "image/png",
                dataUrl: node.metadata.content,
                storageKey: node.metadata.storageKey,
            };

            const initialLayers = params.autoPlan ? buildPlaceholderLayerPlan(count) : params.layers.slice(0, count);
            const cardWidth = Math.max(220, Math.min(340, Math.round(node.width || 280)));
            const cardHeight = Math.max(160, Math.round(cardWidth * ((node.metadata.naturalHeight || node.height || 1) / Math.max(1, node.metadata.naturalWidth || node.width || 1))));
            const cardGap = 28;
            const groupPadding = 32;
            const groupWidth = count * cardWidth + (count - 1) * cardGap + groupPadding * 2;
            const groupHeight = cardHeight + groupPadding * 2;
            const desiredTopLeft = { x: node.position.x + node.width + 96, y: node.position.y - groupPadding };
            const placedGroup = findNonOverlappingTopLeft(desiredTopLeft, { width: groupWidth, height: groupHeight }, nodesRef.current, { gap: 48 });

            const groupNode: CanvasNodeData = {
                ...createCanvasNode(CanvasNodeType.Group, { x: placedGroup.x + groupWidth / 2, y: placedGroup.y + groupHeight / 2 }),
                title: `${node.title || t("assets.kinds.image")} · ${t("canvas.editors.layerSplitTitle")} (${count}层)`,
                position: { x: placedGroup.x, y: placedGroup.y },
                width: groupWidth,
                height: groupHeight,
            };

            const startedAt = Date.now();
            const childEntries = initialLayers.map((layer, idx) => {
                const childId = nanoid();
                const layerConfig = {
                    ...checkConfig,
                    background: layer.isBackground ? "" : "transparent",
                };
                const layerMeta = buildImageGenerationMetadata("edit", layerConfig, 1, [source]);
                const childNode: CanvasNodeData = {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: `L${idx + 1} · ${layer.name}`,
                    position: {
                        x: placedGroup.x + groupPadding + idx * (cardWidth + cardGap),
                        y: placedGroup.y + groupPadding,
                    },
                    width: cardWidth,
                    height: cardHeight,
                    metadata: {
                        ...layerMeta,
                        groupId: groupNode.id,
                        prompt: params.autoPlan ? "" : buildLayerSplitPrompt(layer, initialLayers, { preferSolidBackdropForMatting: isSerialFlow }),
                        status: NODE_STATUS_LOADING,
                        generationStartedAt: startedAt,
                    },
                };
                return { childId, childNode, idx };
            });

            setLayerSplitNodeId(null);
            setNodes((prev) => [...prev, ...childEntries.map((e) => e.childNode), groupNode]);
            setConnections((prev) => [...prev, ...childEntries.map((e) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: e.childId }))]);
            setSelectedNodeIds(new Set([groupNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(null);

            // 整批取消：每个子节点的 runningId 都登记为源节点 id —— 源图节点面板上的停止
            // 走 stopGenerationByRunningId(node.id) 能一次掐掉全部逐层请求（与批量生成 4921 行同款写法）。
            setRunningNodeId(node.id);
            const controllers = childEntries.map((entry) => ({
                entry,
                controller: startGenerationRequest(entry.childId, node.id, node.id),
            }));

            // 模式 A：先在后台跑一次视觉规划，随后同步更新各占位节点标题与提示词。
            let resolvedLayers = params.layers.slice(0, count);
            if (params.autoPlan) {
                try {
                    const planResult = await planImageLayersWithVision(effectiveConfig, node.metadata.content, count, {
                        visionModel: params.visionModel,
                    });
                    resolvedLayers = planResult.layers;
                } catch {
                    resolvedLayers = params.layers.slice(0, count);
                }
                const byId = new Map(childEntries.map((entry, idx) => [entry.childId, resolvedLayers[idx]]));
                setNodes((prev) =>
                    prev.map((item) => {
                        const planned = byId.get(item.id);
                        if (!planned) return item;
                        const prompt = buildLayerSplitPrompt(planned, resolvedLayers, { preferSolidBackdropForMatting: isSerialFlow });
                        return {
                            ...item,
                            title: `L${planned.index} · ${planned.name}`,
                            metadata: {
                                ...item.metadata,
                                prompt,
                                background: planned.isBackground ? undefined : "transparent",
                            },
                        };
                    }),
                );
            }

            const pendingControllers = [...controllers];
            let succeeded = 0;
            let failed = 0;

            // 代码自动分流：原生 Gemini 协议 nano-banana-3 渠道（ikun / 官方）走「单次多图」快路径，
            // 一次请求整批返回全部层；其他渠道/模型（OpenAI 兼容、Flow 串行线路等）走下面的逐层并发 worker。
            // 快路径不静默回落逐层：取消/失败时直接结束并提示，已通过服务端全额退款。
            if (supportsNativeMultiLayerSplit(effectiveConfig, checkConfig.model || "")) {
                if (controllers.some(({ controller }) => controller.signal.aborted)) {
                    controllers.forEach(({ entry, controller }) => finishGenerationRequest(entry.childId, controller));
                    return;
                }
                const multiController = new AbortController();
                for (const entry of childEntries) {
                    startGenerationRequest(entry.childId, node.id, node.id, multiController);
                }
                const modelForMulti = modelOptionName(checkConfig.model || "");
                const childIdSet = new Set(childEntries.map((entry) => entry.childId));
                const markChildError = (entry: { childId: string }, errorDetails: string) => {
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === entry.childId
                                ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } }
                                : item,
                        ),
                    );
                };
                try {
                    let multiImageInput = node.metadata.content;
                    if (node.metadata.storageKey?.startsWith("image:")) {
                        multiImageInput = `/api/fs/raw/${encodeURIComponent(node.metadata.storageKey.slice("image:".length))}`;
                    } else if (!/^\/api\/fs\/raw\//i.test(multiImageInput) && !/^https?:\/\//i.test(multiImageInput)) {
                        const uploadedSource = await uploadImage(multiImageInput, { compress: false, signal: multiController.signal });
                        multiImageInput = uploadedSource.storageKey?.startsWith("image:")
                            ? `/api/fs/raw/${encodeURIComponent(uploadedSource.storageKey.slice("image:".length))}`
                            : uploadedSource.url;
                    }
                    const multiRes = await requestMultiLayerSplit(
                        {
                            image: multiImageInput,
                            count,
                            layers: resolvedLayers,
                            model: modelForMulti,
                            size: requestSize,
                            resolution: layerSplitMultiResolution(resolution, requestSize),
                            persist: true,
                        },
                        multiController.signal,
                    );
                    if (multiController.signal.aborted) throw new DOMException("Aborted", "AbortError");
                    if (!multiRes.ok || !Array.isArray(multiRes.data) || !multiRes.data.length) {
                        throw new Error(multiRes.error || "单次多图拆层失败");
                    }
                    const returnedItems = multiRes.data;
                    for (let i = 0; i < childEntries.length; i += 1) {
                        const entry = childEntries[i];
                        const layer = resolvedLayers[entry.idx];
                        const itemData = returnedItems[i];
                        if (!itemData) {
                            failed += 1;
                            markChildError(entry, "单次多图未返回该层");
                            continue;
                        }
                        try {
                            const uploaded = itemData.serverPersisted
                                ? await storeServerImage(itemData.serverPersisted)
                                : itemData.b64_json
                                  ? await uploadImage(`data:${itemData.mime || "image/png"};base64,${itemData.b64_json}`, {
                                        compress: false,
                                    })
                                  : null;
                            if (!uploaded) throw new Error("未返回图片数据");
                            prefetchOriginalImage(uploaded.url);
                            const layerConfig = {
                                ...checkConfig,
                                background: layer.isBackground ? "" : "transparent",
                            };
                            const layerMeta = buildImageGenerationMetadata("edit", layerConfig, 1, [source]);
                            succeeded += 1;
                            setNodes((prev) =>
                                prev.map((item) =>
                                    item.id === entry.childId
                                        ? {
                                              ...item,
                                              title: `L${layer.index} · ${layer.name}`,
                                              metadata: {
                                                  ...item.metadata,
                                                  ...imageMetadata(uploaded),
                                                  ...layerMeta,
                                                  groupId: item.metadata?.groupId,
                                                  prompt: buildLayerSplitPrompt(layer, resolvedLayers, {
                                                      preferSolidBackdropForMatting: isSerialFlow,
                                                  }),
                                                  generationDurationMs: Date.now() - startedAt,
                                              },
                                          }
                                        : item,
                                ),
                            );
                        } catch (err) {
                            if (multiController.signal.aborted) throw new DOMException("Aborted", "AbortError");
                            failed += 1;
                            markChildError(entry, err instanceof Error ? err.message : "保存失败");
                        }
                    }
                    if (succeeded === 0) throw new Error("单次多图拆层失败");
                    if (failed > 0) message.warning(`智能分层完成 ${succeeded} 层，${failed} 层未出，可在节点上单独重试`);
                    else message.success(`智能分层完成（共 ${succeeded} 层）`);
                } catch (error) {
                    if (multiController.signal.aborted || isGenerationCanceled(error)) {
                        setNodes((prev) =>
                            prev.map((item) =>
                                childIdSet.has(item.id) && item.metadata?.status === NODE_STATUS_LOADING
                                    ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } }
                                    : item,
                            ),
                        );
                        if (succeeded === 0) message.warning("已取消：本次未出图，积分已全额退回");
                    } else {
                        const errorDetails = error instanceof Error ? error.message : "智能分层生成失败";
                        for (const entry of childEntries) {
                            if (succeeded === 0) markChildError(entry, errorDetails);
                        }
                        message.error(errorDetails || "智能分层生成失败");
                    }
                } finally {
                    for (const entry of childEntries) finishGenerationRequest(entry.childId, multiController);
                    setRunningNodeId((current) => (current === node.id ? null : current));
                }
                return;
            }

            // 逐层并发路径（非原生 Gemini 渠道 / 非 nano-banana-3 / Flow 串行线路）：
            // 每层一个 requestEdit；完成一层立即回填节点；取消保留已出层，未出层标「已取消」。
            const concurrency = isSerialFlow ? 1 : 3;
            let cursor = 0;

            const runWorker = async () => {
                while (cursor < pendingControllers.length) {
                    const currentIndex = cursor++;
                    const { entry, controller } = pendingControllers[currentIndex];
                    const layer = resolvedLayers[entry.idx];
                    if (controller.signal.aborted) {
                        finishGenerationRequest(entry.childId, controller);
                        continue;
                    }
                    const layerPrompt = buildLayerSplitPrompt(layer, resolvedLayers, { preferSolidBackdropForMatting: isSerialFlow });
                    const layerConfig = {
                        ...checkConfig,
                        background: layer.isBackground ? "" : "transparent",
                    };
                    const layerMeta = buildImageGenerationMetadata("edit", layerConfig, 1, [source]);
                    const itemStartedAt = Date.now();
                    try {
                        const image = await requestEdit(layerConfig, layerPrompt, [source], undefined, generationTaskOptions(controller, entry.childId)).then((items) => items[0]);
                        const uploaded = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
                        prefetchOriginalImage(uploaded.url);
                        succeeded++;
                        setNodes((prev) =>
                            prev.map((item) =>
                                item.id === entry.childId
                                    ? {
                                          ...item,
                                          title: `L${layer.index} · ${layer.name}`,
                                          metadata: {
                                              ...item.metadata,
                                              ...imageMetadata(uploaded),
                                              ...layerMeta,
                                              groupId: item.metadata?.groupId,
                                              prompt: layerPrompt,
                                              generationDurationMs: Date.now() - itemStartedAt,
                                          },
                                      }
                                    : item,
                            ),
                        );
                    } catch (error) {
                        if (isGenerationCanceled(error)) continue;
                        failed++;
                        const errorDetails = error instanceof Error ? error.message : "分层生成失败";
                        setNodes((prev) =>
                            prev.map((item) =>
                                item.id === entry.childId
                                    ? {
                                          ...item,
                                          metadata: {
                                              ...item.metadata,
                                              status: NODE_STATUS_ERROR,
                                              errorDetails,
                                          },
                                      }
                                    : item,
                            ),
                        );
                    } finally {
                        finishGenerationRequest(entry.childId, controller);
                    }
                }
            };

            await Promise.all(Array.from({ length: Math.min(concurrency, pendingControllers.length) }, () => runWorker()));
            const wasCancelled = controllers.some(({ controller }) => controller.signal.aborted);
            setRunningNodeId((current) => (current === node.id ? null : current));
            if (wasCancelled) {
                if (succeeded > 0) message.warning(`已取消：已出 ${succeeded} 层，未出层积分已退回`);
            } else if (succeeded > 0 && failed === 0) {
                message.success(`智能分层完成（共 ${succeeded} 层）`);
            } else if (succeeded > 0 && failed > 0) {
                message.warning(`智能分层完成 ${succeeded} 层，${failed} 层失败，可在节点上单独重试`);
            } else if (failed > 0) {
                message.error("智能分层生成失败");
            }
        },
        [effectiveConfig, finishGenerationRequest, generationTaskOptions, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    // 扩图（2026-11-19）：弹窗已把原图贴到白底大画布（前端合成），这里当普通参考图走 i2i，落新节点。
    const outpaintImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasOutpaintParams) => {
            const baseConfig = buildGenerationConfig(effectiveConfig, node, "image");
            // 输出比例跟随合成后的参考图（扩图后的宽高比），这样分辨率档位才能真正按该比例出对应像素；
            // 合成尺寸异常时回退节点尺寸/auto。
            const aspect = (() => {
                const w = params.outputWidth;
                const h = params.outputHeight;
                if (!(w > 0 && h > 0)) return node.metadata?.size || "auto";
                const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
                const g = gcd(w, h) || 1;
                return `${Math.round(w / g)}:${Math.round(h / g)}`;
            })();
            // 弹窗里显式选过模型/质量/分辨率 → 覆盖本次请求（与局部修改同语义：只覆盖请求，不落 modelExplicit）。
            const generationConfig = { ...baseConfig, ...(params.model ? { model: params.model } : {}), ...(params.quality ? { quality: params.quality } : {}), ...(params.resolution ? { resolution: params.resolution } : {}), count: "1", size: aspect };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const prompt = params.prompt.trim() || "向画面外围自然延续背景与内容，保持原有风格、光线与透视一致。";
            const childId = nanoid();
            const source = { id: `${node.id}-outpaint`, name: `${node.title || node.id}-outpaint.jpg`, type: "image/jpeg", dataUrl: params.referenceDataUrl };
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [source]);
            const placeholder = fitNodeSize(params.outputWidth, params.outputHeight, node.width, node.height);
            setOutpaintNodeId(null);
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: "扩图",
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: placeholder.width,
                    height: placeholder.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionId(null);
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            const startedAt = Date.now();
            try {
                const image = await requestEdit(generationConfig, prompt, [source], undefined, generationTaskOptions(controller, childId)).then((items) => items[0]);
                const uploaded = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
                const size = fitNodeSize(uploaded.width || placeholder.width, uploaded.height || placeholder.height, placeholder.width, placeholder.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata, generationDurationMs: Date.now() - startedAt } } : item)));
                message.success("扩图完成");
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : "扩图失败";
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, generationTaskOptions, isAiConfigReady, message, openConfigDialog, startGenerationRequest],
    );

    const upscaleImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageUpscaleParams) => {
        if (!node.metadata?.content) return;
        setUpscaleNodeId(null);
        const upscaled = await upscaleDataUrl(node.metadata.content, params, { mimeType: node.metadata.mimeType });
        // 超分是把细节放大出来的功能，落库再压一遍等于把刚补上的细节抹掉。
        const image = await uploadImage(upscaled, { compress: false });
        const size = fitNodeSize(image.width, image.height);
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Upscaled Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width: size.width,
            height: size.height,
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
    }, []);

    // AI 超分：走本机 Real-ESRGAN（server/upscale.js），与上面的「放大」不同 ——
    // 放大是 Canvas 插值，这里是真实模型重建细节。耗时几秒到几十秒，弹窗内显示进度。
    /**
     * AI 超分（非阻塞）。
     * 点击后立刻落一个 loading 态的新节点（并连线到源节点）、马上关掉弹窗，用户可以继续操作画布；
     * 超分在后台跑：成功原地替换成图片，失败把节点标成 error（节点上可重试），取消则静默收尾。
     * 与 generateAngleNode 同一套模式（startGenerationRequest / finishGenerationRequest / isGenerationCanceled）。
     */
    const superResolveImageNode = useCallback((node: CanvasNodeData, params: CanvasImageSuperResolveParams) => {
        const source = node.metadata?.content;
        if (!source) return;
        const childId = nanoid();
        const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
        const prompt = node.metadata?.prompt;
        // 先用「源图自然尺寸 × 目标倍率」预估占位尺寸，避免出图后节点突然跳大小。
        const srcWidth = node.metadata?.naturalWidth || node.width || 1;
        const srcHeight = node.metadata?.naturalHeight || node.height || 1;
        const ratio = params.targetLongEdge / Math.max(1, srcWidth, srcHeight);
        const placeholder = fitNodeSize(Math.round(srcWidth * ratio), Math.round(srcHeight * ratio), imageConfig.width, imageConfig.height);

        // ① 先落节点 + 连线 + 关弹窗 —— 这一步之后用户就能自由操作了。
        setSuperResolveNodeId(null);
        setRunningNodeId(childId);
        setNodes((prev) => [
            ...prev,
            {
                id: childId,
                type: CanvasNodeType.Image,
                title: t("canvas.projectPage.superResolve"),
                position: { x: node.position.x + node.width + 96, y: node.position.y },
                width: placeholder.width,
                height: placeholder.height,
                metadata: { prompt, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), superResolving: true, model: params.model },
            },
        ]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);

        // ② 后台执行，不阻塞 UI。
        const controller = startGenerationRequest(childId, node.id, childId);
        const startedAt = Date.now();
        void (async () => {
            try {
                const upscaled = await requestUpscale(source, params, { signal: controller.signal, persistCanvasId: projectId, prompt });
                // 服务端已代存就只登记引用 —— 超分产物 10–20MB，让浏览器再 PUT 回来是这条链的主要失败点
                // （隧道上行实测 25–37KB/s），而且失败会被静默吞掉、把节点写成服务端根本没有的空引用。
                const image = upscaled.serverPersisted ? await storeServerImage(upscaled.serverPersisted) : await uploadImage(upscaled.dataUrl, { compress: false, signal: controller.signal });
                const size = fitNodeSize(image.width, image.height, imageConfig.width, imageConfig.height);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === childId
                            ? {
                                  ...item,
                                  width: size.width,
                                  height: size.height,
                                  metadata: {
                                      ...item.metadata,
                                      ...imageMetadata(image),
                                      prompt,
                                      status: NODE_STATUS_IDLE,
                                      superResolving: false,
                                      errorDetails: undefined,
                                      generationDurationMs: Date.now() - startedAt,
                                  },
                              }
                            : item,
                    ),
                );
                message.success(t("canvas.projectPage.superResolveDone"));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === childId
                            ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, superResolving: false, errorDetails } }
                            : item,
                    ),
                );
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        })();
    }, [finishGenerationRequest, message, startGenerationRequest, t]);

    /**
     * 抠图（去背景）：**生成新节点**，不改动源图 —— 与超分的「原地替换」不同。
     * 理由是抠图可反复试不同模型，保留原图才敢试；且用户明确要求生成新节点。
     * 其余流程与 superResolveImageNode 同构（后台跑、可取消、失败标 error）。
     *
     * 产物是带 alpha 的 PNG，**尺寸与源图一致**（服务端大图走分块推理，不缩放）。
     */
    const mattingImageNode = useCallback((node: CanvasNodeData, params: CanvasImageMattingParams) => {
        const source = node.metadata?.content;
        if (!source) return;
        const childId = nanoid();
        const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
        const prompt = node.metadata?.prompt;
        // 抠图不改变尺寸，占位直接按源图自然尺寸算，出图后节点不会跳大小。
        const placeholder = fitNodeSize(node.metadata?.naturalWidth || node.width || 1, node.metadata?.naturalHeight || node.height || 1, imageConfig.width, imageConfig.height);

        // ① 先落节点 + 连线 + 关弹窗 —— 这一步之后用户就能自由操作了。
        setMattingNodeId(null);
        setRunningNodeId(childId);
        setNodes((prev) => [
            ...prev,
            {
                id: childId,
                type: CanvasNodeType.Image,
                title: t("canvas.projectPage.matting"),
                position: { x: node.position.x + node.width + 96, y: node.position.y },
                width: placeholder.width,
                height: placeholder.height,
                metadata: { prompt, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), matting: true, model: params.model },
            },
        ]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);

        // ② 后台执行，不阻塞 UI。
        const controller = startGenerationRequest(childId, node.id, childId);
        const startedAt = Date.now();
        void (async () => {
            try {
                const cutout = await requestMatting(source, params, { signal: controller.signal });
                // compress: false —— 抠图是交付物，重编码成 WebP 会毁掉 alpha 与画质。
                const image = await uploadImage(cutout, { compress: false });
                const size = fitNodeSize(image.width, image.height, imageConfig.width, imageConfig.height);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === childId
                            ? {
                                  ...item,
                                  width: size.width,
                                  height: size.height,
                                  metadata: {
                                      ...item.metadata,
                                      ...imageMetadata(image),
                                      prompt,
                                      status: NODE_STATUS_IDLE,
                                      errorDetails: undefined,
                                      generationDurationMs: Date.now() - startedAt,
                                  },
                              }
                            : item,
                    ),
                );
                message.success(t("canvas.projectPage.mattingDone"));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === childId
                            ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } }
                            : item,
                    ),
                );
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        })();
    }, [finishGenerationRequest, message, startGenerationRequest, t]);

    /**
     * 「拿源图走一次图生图、落一个派生图片节点」的共享执行器（AI 转面 / 打光 / 全景图共用）。
     * 与 superResolveImageNode 同一三段式：先落 loading 节点 + 连线 → 后台执行 → 原地替换/标错。
     * prompt 由各功能的构造器给（lib/canvas/canvas-image-edit-prompts.ts）。
     */
    const deriveImageViaEdit = useCallback(
        async (
            node: CanvasNodeData,
            params: {
                title: string;
                prompt: string;
                model?: string;
                resolution?: string;
                background?: string;
                extraReferences?: Array<{ id: string; name: string; type: string; dataUrl: string; storageKey?: string }>;
                mask?: { id: string; name: string; type: string; dataUrl: string };
            },
        ) => {
            if (!node.metadata?.content) return;
            const baseConfig = buildGenerationConfig(effectiveConfig, node, "image");
            const generationConfig = {
                ...baseConfig,
                ...(params.model ? { model: params.model } : {}),
                ...(params.resolution ? { resolution: params.resolution } : {}),
                ...(params.background !== undefined ? { background: params.background } : {}),
                count: "1",
            };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const reference = { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey };
            const allReferences = [reference, ...(params.extraReferences || [])];
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, allReferences);
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: params.title,
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: { prompt: params.prompt, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            const startedAt = Date.now();
            try {
                const image = await requestEdit(generationConfig, params.prompt, allReferences, params.mask, generationTaskOptions(controller, childId)).then((items) => items[0]);
                const uploaded = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
                const size = fitNodeSize(uploaded.width || imageConfig.width, uploaded.height || imageConfig.height, imageConfig.width, imageConfig.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt: params.prompt, ...generationMetadata, generationDurationMs: Date.now() - startedAt } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, openConfigDialog, startGenerationRequest, t],
    );

    const generateAngleNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageAngleParams) => {
            setAngleNodeId(null);
            // 提示词用结构化转面模板（坐标系 + 背面语义 + 反镜像），方向号换算在构造器内部完成。
            await deriveImageViaEdit(node, { title: buildAngleLabel(params), prompt: buildAiAnglePrompt(params), model: params.model, resolution: params.resolution });
        },
        [deriveImageViaEdit],
    );

    const relightImageNode = useCallback(
        async (node: CanvasNodeData, params: AiLightingParams & { model?: string; resolution?: string }) => {
            setLightingNodeId(null);
            await deriveImageViaEdit(node, { title: t("canvas.generation.relightLabel"), prompt: buildAiLightingPrompt(params), model: params.model, resolution: params.resolution });
        },
        [deriveImageViaEdit, t],
    );

    const materialImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageMaterialParams) => {
            setMaterialNodeId(null);
            const wantTransparent = params.scope === "subject" && params.background === "transparent";
            const targetModel = params.model || effectiveConfig.imageModel || effectiveConfig.model;
            const isSerialFlow = isSerialFlowNanoModel(effectiveConfig, targetModel);
            const extraReferences = params.referenceImage?.url
                ? [
                      {
                          id: params.referenceImage.storageKey || nanoid(),
                          name: params.referenceImage.name || "material-ref.png",
                          type: params.referenceImage.mimeType || "image/png",
                          dataUrl: params.referenceImage.url,
                          storageKey: params.referenceImage.storageKey,
                      },
                  ]
                : undefined;
            const mask =
                params.scope === "mask" && params.maskDataUrl
                    ? { id: nanoid(), name: "mask.png", type: "image/png", dataUrl: params.maskDataUrl }
                    : undefined;
            const presetMeta = materialPresets.find((item) => item.id === params.preset);
            const presetLabel = presetMeta ? (i18n.language === "en-US" ? presetMeta.label.en : presetMeta.label.zh) : "";
            const baseTitle = t("canvas.generation.materialLabel", { defaultValue: "材质替换" });
            await deriveImageViaEdit(node, {
                title: presetLabel ? `${baseTitle} · ${presetLabel}` : baseTitle,
                prompt: buildAiMaterialPrompt(
                    { ...params, hasReferenceImage: Boolean(extraReferences?.length) },
                    { preferSolidBackdropForMatting: wantTransparent && isSerialFlow },
                ),
                model: params.model,
                resolution: params.resolution,
                background: wantTransparent ? "transparent" : "",
                extraReferences,
                mask,
            });
        },
        [deriveImageViaEdit, effectiveConfig, i18n.language, t],
    );

    const panoramaImageNode = useCallback(
        async (node: CanvasNodeData, mode: AiPanoramaMode) => {
            setPanoramaNodeId(null);
            await deriveImageViaEdit(node, { title: t(mode === "sphere" ? "canvas.generation.panoramaSphereLabel" : "canvas.generation.panoramaCylinderLabel"), prompt: buildAiPanoramaPrompt(mode) });
        },
        [deriveImageViaEdit, t],
    );

    /** 视频截帧 → 图片节点（功能 2）。PNG 直传不压缩：截帧产物与视频帧同画质。 */
    const captureVideoFrameNode = useCallback(
        async (node: CanvasNodeData, blob: Blob, label: string) => {
            setCaptureFrameNodeId(null);
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: `${node.title || t("canvas.projectPage.frameFallbackTitle")} · ${label}`,
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: { status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), createdAt: new Date().toISOString(), frameCaptureSourceNodeId: node.id },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                const uploaded = await uploadImage(blob, { compress: false, signal: controller.signal });
                const size = fitNodeSize(uploaded.width || imageConfig.width, uploaded.height || imageConfig.height, imageConfig.width, imageConfig.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), frameCaptureSourceNodeId: node.id } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [finishGenerationRequest, startGenerationRequest, t],
    );

    /**
     * 画布节点的媒体内容在 fs 层的节点 id（storageKey 剥 image:/video:/audio: 前缀）。
     * ⚠️ 媒体任务路由服务端按 fs_nodes 查字节——传画布节点 id 会「媒体节点不存在」：
     * 上传媒体时 fs 层另起了自己的 nanoid（storageKey = 前缀:该 id），与画布节点 id 是两个 id。
     * localOnly（字节只在本机）时返回空串，调用方提前拦下并说明。
     */
    const mediaFsNodeId = useCallback((node: CanvasNodeData | null | undefined) => {
        const storageKey = node?.metadata?.storageKey || "";
        return storageKey.replace(/^(video|audio|image):/, "") || "";
    }, []);

    // 最小视频闭环：当前选中的图片节点（≥2 且全为图片时开放「合成短片」）。
    const selectedImageNodes = useMemo(() => {
        const list: CanvasNodeData[] = [];
        for (const id of selectedNodeIds) {
            const node = nodeById.get(id);
            if (node && node.type === CanvasNodeType.Image && node.metadata?.content) list.push(node);
        }
        return list;
    }, [selectedNodeIds, nodeById]);
    const currentUser = useUserStore((state) => state.user);
    const projectUserFeatures = useMemo(
        () => parseUserFeatures(currentUser?.features, currentUser?.serverRole),
        [currentUser?.features, currentUser?.serverRole],
    );
    const canShortFilm = projectUserFeatures.shortFilm && selectedImageNodes.length >= 2 && selectedImageNodes.length === selectedNodeIds.size;
    const shortFilmImages = useMemo<ShortFilmItem[]>(
        () => selectedImageNodes.map((node) => ({ id: mediaFsNodeId(node), title: String(node.title || ""), content: String(node.metadata?.content || "") })).filter((item) => item.id && item.content),
        [selectedImageNodes, mediaFsNodeId],
    );
    const shortFilmAudioNodes = useMemo<ShortFilmAudioItem[]>(
        () => nodes.filter((node) => node.type === CanvasNodeType.Audio && node.metadata?.content).map((node) => ({ id: mediaFsNodeId(node), title: String(node.title || ""), url: String(node.metadata?.content || "") })).filter((item) => item.id),
        [nodes, mediaFsNodeId],
    );

    /** 服务端媒体文件 → 派生节点的 metadata（storageKey 前缀约定：image:/video:/audio:，dehydrate 靠它剥前缀）。 */
    const mediaTaskMetadata = useCallback((media: ServerPersistedMedia, kind: "image" | "video" | "audio"): CanvasNodeData["metadata"] => {
        const base: NonNullable<CanvasNodeData["metadata"]> = {
            content: media.url,
            storageKey: `${kind}:${media.nodeId}`,
            status: NODE_STATUS_SUCCESS,
            bytes: media.bytes,
            mimeType: media.mime,
            durationMs: media.durationMs,
            createdAt: new Date().toISOString(),
        };
        if (kind !== "audio") {
            base.naturalWidth = media.width;
            base.naturalHeight = media.height;
        }
        return base;
    }, []);

    /**
     * 媒体任务（裁剪 / 提音轨 / 拉片）共用骨架：落 loading 子节点 + 连线 → 提交 → 轮询 → 原地替换。
     * 任务走 /api/canvas/query-generation（与生图任务化同一张表），停止按钮经 startGenerationRequest 生效。
     * 有意不做刷新续跑：这些都是分钟级以内的本地任务，刷新后如实标中断比留一张白转圈更诚实。
     */
    const runMediaTaskNode = useCallback(
        async (source: CanvasNodeData, child: { id: string; type: CanvasNodeType; title: string; width: number; height: number; position: { x: number; y: number } }, submit: (signal: AbortSignal) => Promise<{ taskId: string }>, onDone: (payload: Record<string, unknown>) => CanvasNodeData["metadata"]) => {
            setRunningNodeId(child.id);
            setNodes((prev) => [
                ...prev,
                { id: child.id, type: child.type, title: child.title, position: child.position, width: child.width, height: child.height, metadata: { status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), createdAt: new Date().toISOString() } },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: source.id, toNodeId: child.id }]);
            setSelectedNodeIds(new Set([child.id]));
            const controller = startGenerationRequest(child.id, source.id, child.id);
            try {
                const { taskId } = await submit(controller.signal);
                const payload = await awaitMediaTask<Record<string, unknown>>(taskId, { signal: controller.signal });
                const media = payload.serverMedia as ServerPersistedMedia | undefined;
                if (!media?.nodeId) throw new Error(t("canvas.projectPage.mediaTaskNoResult"));
                setNodes((prev) => prev.map((item) => (item.id === child.id ? { ...item, metadata: { ...item.metadata, ...mediaTaskMetadata(media, child.type === CanvasNodeType.Video ? "video" : "audio"), errorDetails: undefined } } : item)));
                message.success(t("canvas.projectPage.mediaTaskDone", { title: child.title }));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === child.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(child.id, controller);
                setRunningNodeId(null);
            }
        },
        [finishGenerationRequest, mediaTaskMetadata, message, startGenerationRequest, t],
    );

    // 最小视频闭环：提交多图合成短片任务，产物回填成一个视频节点（复用 runMediaTaskNode 的落节点/轮询/取消骨架）。
    // v2：幻灯片模式直接复用 runMediaTaskNode；AI 模式走多步编排（串行 i2v/占位段 → 合成成片）。
    const runShortFilm = useCallback(
        (opts: ShortFilmOptions) => {
            setShortFilmOpen(false);
            if (opts.orderedIds.length < 2) return;
            const sourceNode = selectedImageNodes[0];
            if (!sourceNode) return;
            if (opts.mode === "slideshow") {
                const childId = nanoid();
                const childWidth = 960;
                const childHeight = 540;
                const position = { x: sourceNode.position.x + (sourceNode.width || childWidth) + 96, y: sourceNode.position.y };
                void runMediaTaskNode(
                    sourceNode,
                    { id: childId, type: CanvasNodeType.Video, title: opts.title || t("canvas.shortFilm.title"), width: childWidth, height: childHeight, position },
                    (signal) => submitShortFilmTask({
                        images: opts.orderedIds.map((id, i) => ({ nodeId: id, seconds: opts.durations?.[i] ?? opts.seconds })),
                        canvasProjectId: projectId || "",
                        seconds: opts.durations?.[0] ?? opts.seconds,
                        transition: opts.transition,
                        motion: opts.motion,
                        ratio: opts.ratio,
                        title: opts.title,
                        subtitle: opts.subtitle,
                        subtitleStyle: opts.subtitleStyle,
                        musicNodeId: opts.musicNodeId,
                    }, signal),
                    () => ({}),
                );
                return;
            }
            void runShortFilmAI(sourceNode, opts);
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [selectedImageNodes, runMediaTaskNode, projectId, t],
    );

    // AI 动态模式：逐张串行产出 3s 段（dryrun=本地占位段、否则 h3_video i2v）→ compose 拼成片。
    const runShortFilmAI = useCallback(
        async (sourceNode: CanvasNodeData, opts: ShortFilmOptions) => {
            const childId = nanoid();
            const childWidth = 960;
            const childHeight = 540;
            const child = { id: childId, type: CanvasNodeType.Video, title: opts.title || t("canvas.shortFilm.title"), width: childWidth, height: childHeight, position: { x: sourceNode.position.x + (sourceNode.width || childWidth) + 96, y: sourceNode.position.y } };
            setNodes((prev) => [...prev, { ...child, metadata: { status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), createdAt: new Date().toISOString() } }]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setShortFilmBusy(true);
            const controller = startGenerationRequest(childId, sourceNode.id, childId);
            try {
                const segIds: string[] = [];
                for (let k = 0; k < opts.orderedIds.length; k += 1) {
                    setShortFilmProgress(t("canvas.shortFilm.aiProgress", { current: k + 1, total: opts.orderedIds.length }));
                    if (opts.dryrun) {
                        const media = await generateShortFilmSegment({ nodeId: opts.orderedIds[k], seconds: 3, ratio: opts.ratio, motion: opts.motion, canvasProjectId: projectId || "", prompt: "占位段" }, controller.signal);
                        segIds.push(media.nodeId);
                    } else {
                        const base = useConfigStore.getState().config;
                        const h3 = canvasModelsByCapability(base, "video").find((v) => /h3/i.test(v)) || base.videoModel;
                        const cfg = { ...base, model: h3, videoModel: h3, videoSeconds: "3" };
                        const refs = [{ storageKey: `image:${opts.orderedIds[k]}`, url: `/api/fs/raw/${opts.orderedIds[k]}` }] as unknown as Parameters<typeof requestVideoGeneration>[2];
                        const result = await requestVideoGeneration(cfg, "自然轻微运动，保持主体与细节不变", refs, [], [], { signal: controller.signal, persistCanvasId: projectId || "" });
                        const persisted = result.serverPersisted;
                        if (!persisted?.serverNodeId) throw new Error(t("canvas.shortFilm.aiNoSegment"));
                        segIds.push(persisted.serverNodeId);
                    }
                }
                setShortFilmProgress(t("canvas.shortFilm.composing"));
                const { taskId } = await submitShortFilmComposeTask({
                    clips: segIds,
                    canvasProjectId: projectId || "",
                    transition: opts.transition,
                    ratio: opts.ratio,
                    title: opts.title,
                    subtitle: opts.subtitle,
                    subtitleStyle: opts.subtitleStyle,
                    musicNodeId: opts.musicNodeId,
                }, controller.signal);
                const payload = await awaitMediaTask<Record<string, unknown>>(taskId, { signal: controller.signal });
                const media = payload.serverMedia as ServerPersistedMedia | undefined;
                if (!media?.nodeId) throw new Error(t("canvas.projectPage.mediaTaskNoResult"));
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, ...mediaTaskMetadata(media, "video"), errorDetails: undefined } } : item)));
                message.success(t("canvas.projectPage.mediaTaskDone", { title: child.title }));
            } catch (error) {
                if (!isGenerationCanceled(error)) {
                    const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                    setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
                }
            } finally {
                setShortFilmBusy(false);
                setShortFilmProgress("");
                finishGenerationRequest(childId, controller);
            }
        },
        [projectId, mediaTaskMetadata, message, startGenerationRequest, finishGenerationRequest, t],
    );

    // M2：成片工作台 —— 剧本拆镜（复用文本模型链路，产出结构化镜头表）
    const filmStoryboard = useCallback(async (script: string) => {
        const cfg = { ...effectiveConfig, model: effectiveConfig.textModel || effectiveConfig.model };
        if (!isAiConfigReady(cfg, cfg.model)) throw new Error("未配置文本模型，请到“配置 → 偏好设置”选择默认文本模型");
        const sys = "你是短剧分镜师。把用户给的剧本/大纲拆成镜头表，只输出严格的 JSON 数组，不要解释、不要代码块标记。每个元素字段：description（该镜画面描述，包含角色与场景）、duration（数字秒，1-8）、motion（只能是 in|out|left|right）、transition（只能是 fade|slide|wipe|none）、dialogue（该镜台词，没有就空字符串）。最多 12 个镜头。";
        const text = await requestImageQuestion(cfg, [{ role: "user", content: `${sys}\n\n剧本：\n${script}` }], () => {}, {});
        const a = text.indexOf("[");
        const b = text.lastIndexOf("]");
        if (a < 0 || b < a) throw new Error("模型未按镜头表返回，请重试");
        let arr: unknown;
        try { arr = JSON.parse(text.slice(a, b + 1)); } catch { throw new Error("镜头表解析失败，请重试"); }
        if (!Array.isArray(arr)) throw new Error("镜头表格式不正确");
        return (arr as Array<Record<string, unknown>>).slice(0, 12).map((r) => ({
            description: String(r.description || "").slice(0, 300),
            duration: Math.min(8, Math.max(1, Number(r.duration) || 3)),
            motion: (["in", "out", "left", "right"].includes(String(r.motion)) ? String(r.motion) : "in") as "in" | "out" | "left" | "right",
            transition: (["fade", "slide", "wipe", "none"].includes(String(r.transition)) ? String(r.transition) : "fade") as "fade" | "slide" | "wipe" | "none",
            subtitle: String(r.dialogue || "").slice(0, 300),
        }));
    }, [effectiveConfig, isAiConfigReady]);

    // M2：成片工作台 —— 单镜关键帧生图（有参考图走 edit、否则 generation；复用现有落盘）
    const filmGenerateKeyframe = useCallback(async ({ prompt, refs, signal }: { prompt: string; refs: Array<{ id: string; name: string; dataUrl: string }>; signal?: AbortSignal }) => {
        const genCfg = { ...effectiveConfig, count: "1", model: effectiveConfig.imageModel || effectiveConfig.model };
        if (!isAiConfigReady(genCfg, genCfg.model)) throw new Error("未配置生图模型，请到“配置 → 偏好设置”选择默认生图模型");
        const referenceImages = refs.map((r, i) => ({ id: r.id || `ref${i}`, name: r.name || `ref${i}.png`, type: "image/png", dataUrl: r.dataUrl }));
        const image = referenceImages.length
            ? await requestEdit(genCfg, prompt, referenceImages, undefined, { persistCanvasId: projectId || undefined, signal }).then((items) => items[0])
            : await requestGeneration(genCfg, prompt, { persistCanvasId: projectId || undefined, signal }).then((items) => items[0]);
        if (!image) throw new Error("生成结果为空");
        const uploaded = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
        return { url: uploaded.url };
    }, [effectiveConfig, isAiConfigReady, projectId]);

    // M3a：成片工作台 —— 导出 MP4（纯本地 composeClips；逐镜图+字幕+运镜+转场），落画布视频节点
    const filmExport = useCallback(async ({ shots, ratio, subtitleStyle }: { shots: Array<{ thumb: string; videoUrl?: string; seconds: number; motion: "in" | "out" | "left" | "right"; transition: "fade" | "slide" | "wipe" | "none"; subtitle: string }>; ratio: "16:9" | "9:16" | "1:1"; subtitleStyle?: { size?: number; stroke?: number; color?: string; position?: "top" | "center" | "bottom" } }) => {
        const resolveNodeId = async (url: string, kind: "image" | "video"): Promise<string> => {
            const m = /\/api\/fs\/raw\/([^?\s]+)/.exec(url);
            if (m) return decodeURIComponent(m[1]);
            if (kind !== "image") return ""; // 视频若不是 fs 直链则不支持（应已是服务端素材）
            const dataUrl = url.startsWith("data:") ? url : await imageToDataUrl({ url });
            const up = await uploadImage(dataUrl, { compress: false });
            return String(up.storageKey || "").replace(/^image:/, "");
        };
        const items: Array<{ nodeId: string; kind: "image" | "video"; seconds: number; motion: "in" | "out" | "left" | "right"; transition: "fade" | "slide" | "wipe" | "none"; subtitle: string }> = [];
        for (const s of shots) {
            if (s.videoUrl) {
                const vId = await resolveNodeId(s.videoUrl, "video");
                if (!vId) throw new Error("有镜头视频无法解析为素材");
                items.push({ nodeId: vId, kind: "video", seconds: s.seconds, motion: s.motion, transition: s.transition, subtitle: s.subtitle });
            } else {
                const nodeId = await resolveNodeId(s.thumb, "image");
                if (!nodeId) throw new Error("有镜头画面无法解析为图片，请重新绑定");
                items.push({ nodeId, kind: "image", seconds: s.seconds, motion: s.motion, transition: s.transition, subtitle: s.subtitle });
            }
        }
        const { taskId } = await submitFilmExportTask({ images: items, canvasProjectId: projectId || "", ratio, transition: "fade", subtitleStyle: subtitleStyle || { size: 34, stroke: 5, color: "#ffffff", position: "bottom" }, title: "" });
        const payload = await awaitMediaTask<Record<string, unknown>>(taskId, {});
        const media = payload.serverMedia as ServerPersistedMedia | undefined;
        if (!media?.nodeId) throw new Error("导出失败：无产物");
        const childId = nanoid();
        setNodes((prev) => [...prev, { id: childId, type: CanvasNodeType.Video, title: "成片导出", width: 480, height: 270, position: { x: 120, y: 120 }, metadata: mediaTaskMetadata(media, "video") } as CanvasNodeData]);
        return { url: media.url, nodeId: media.nodeId };
    }, [projectId, mediaTaskMetadata]);

    // M3①：成片工作台 —— 逐镜配音（本地 TTS：dub 克隆音色/chat 多说话人），落盘 + 探测时长
    const filmGenerateVoice = useCallback(async ({ text, refs, signal }: { text: string; refs: Array<{ id: string; name: string; url: string; storageKey?: string }>; signal?: AbortSignal }) => {
        const referenceAudios = refs.map((r, i) => ({ id: r.id || `ref${i}`, name: r.name || `ref${i}.wav`, type: "audio/wav", url: r.url, storageKey: r.storageKey }));
        const engine: "dub" | "chat" = referenceAudios.length > 1 ? "chat" : "dub";
        const blob = await requestLocalTts(engine, text, { referenceAudios, persistCanvasId: projectId || undefined, signal });
        const uploaded = await storeGeneratedAudio(blob, "wav");
        const nodeId = String(uploaded.storageKey || "").replace(/^audio:/, "") || String(uploaded.url || "").replace(/^.*\/api\/fs\/raw\//, "").split("?")[0];
        let durationMs = 0;
        try { const p = await probeNodeMedia(nodeId); durationMs = p.durationMs || 0; } catch { /* 时长探测失败忽略 */ }
        return { url: uploaded.url, nodeId, durationMs };
    }, [projectId]);

    // M-i2v：成片工作台 —— 逐镜真视频（requestVideoGeneration，首帧=shot.thumb；模型由用户选）
    const filmGenerateVideo = useCallback(async ({ prompt, thumb, model, signal }: { prompt: string; thumb: string; model: string; signal?: AbortSignal }) => {
        if (!model) throw new Error("未选择视频模型");
        const cfg = { ...effectiveConfig, model };
        const m = /\/api\/fs\/raw\/([^?\s]+)/.exec(thumb);
        const refs = (m ? [{ storageKey: `image:${decodeURIComponent(m[1])}`, url: thumb }] : [{ url: thumb }]) as unknown as Parameters<typeof requestVideoGeneration>[2];
        const result = await requestVideoGeneration(cfg, prompt, refs, [], [], { signal, persistCanvasId: projectId || "" });
        const uploaded = await storeGeneratedVideo(result);
        const nodeId = String(uploaded.storageKey || "").replace(/^[a-z]+:/, "") || String(uploaded.url || "").replace(/^.*\/api\/fs\/raw\//, "").split("?")[0];
        let durationMs = 0;
        try { const p = await probeNodeMedia(nodeId); durationMs = p.durationMs || 0; } catch { /* 时长探测失败忽略 */ }
        return { url: uploaded.url, nodeId, durationMs, model };
    }, [effectiveConfig, projectId]);

    const trimVideoNode = useCallback(
        (node: CanvasNodeData, range: { startMs: number; endMs: number }) => {
            setTrimVideoNodeId(null);

            const childId = nanoid();
            void runMediaTaskNode(node, { id: childId, type: CanvasNodeType.Video, title: `${node.title || "视频"} · ${t("canvas.projectPage.trimmedSuffix")}`, width: node.width, height: node.height, position: { x: node.position.x + node.width + 96, y: node.position.y } }, (signal) => submitTrimVideoTask({ nodeId: mediaFsNodeId(node), startMs: range.startMs, endMs: range.endMs, canvasProjectId: projectId || "" }, signal), () => ({}));
        },
        [projectId, runMediaTaskNode, t],
    );

    const trimAudioNode = useCallback(
        (node: CanvasNodeData, range: { startMs: number; endMs: number }) => {
            setTrimAudioNodeId(null);

            const childId = nanoid();
            const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
            void runMediaTaskNode(node, { id: childId, type: CanvasNodeType.Audio, title: `${node.title || "音频"} · ${t("canvas.projectPage.trimmedSuffix")}`, width: spec.width, height: spec.height, position: { x: node.position.x + node.width + 96, y: node.position.y } }, (signal) => submitTrimAudioTask({ nodeId: mediaFsNodeId(node), startMs: range.startMs, endMs: range.endMs, canvasProjectId: projectId || "" }, signal), () => ({}));
        },
        [projectId, runMediaTaskNode, t],
    );

    const extractAudioFromVideoNode = useCallback(
        (node: CanvasNodeData, format: ExtractAudioFormat = "original") => {
            if (!mediaFsNodeId(node)) {
                message.warning(t("canvas.projectPage.localOnlyMediaHint"));
                return;
            }
            const childId = nanoid();
            const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
            void runMediaTaskNode(node, { id: childId, type: CanvasNodeType.Audio, title: `${node.title || "视频"} · ${t("canvas.projectPage.soundtrackSuffix")}`, width: spec.width, height: spec.height, position: { x: node.position.x + node.width + 96, y: node.position.y + (node.height - spec.height) / 2 } }, (signal) => submitExtractAudioTask({ nodeId: mediaFsNodeId(node), canvasProjectId: projectId || "", format }, signal), () => ({}));
        },
        [mediaFsNodeId, projectId, runMediaTaskNode, t],
    );

    const extractAudioNode = extractAudioNodeId ? nodeById.get(extractAudioNodeId) || null : null;

    const formatShotTime = useCallback((ms: number) => {
        const total = Math.round(ms / 1000);
        return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
    }, []);

    /**
     * 逐帧拉片（功能 4）：服务端切镜 + 切片后，按「每镜一列（代表帧在上、片段在下）」落成
     * 一个 Group + 2N 个子节点；勾了 AI 标注再逐镜头调视觉模型改标题。
     */
    const analyzeShotsFromVideoNode = useCallback(
        async (node: CanvasNodeData, options: ShotAnalysisOptions) => {
            setAnalyzeShotsNodeId(null);
            if (!mediaFsNodeId(node)) {
                message.warning(t("canvas.projectPage.localOnlyMediaHint"));
                return;
            }
            const requestId = `shots-${nanoid()}`;
            const controller = startGenerationRequest(requestId, node.id, node.id);
            message.loading({ content: t("canvas.projectPage.shotAnalysisRunning"), key: requestId, duration: 0 });
            try {
                const manifest = await (async () => {
                    const { taskId } = await submitAnalyzeShotsTask({ nodeId: mediaFsNodeId(node), canvasProjectId: projectId || "", sensitivity: options.sensitivity, minShotSeconds: options.minShotSeconds }, controller.signal);
                    return await awaitMediaTask<ShotAnalysisManifest>(taskId, { signal: controller.signal });
                })();
                const shots = manifest.shots || [];
                if (!shots.length) throw new Error(t("canvas.projectPage.shotAnalysisEmpty"));

                // 网格：≤4 列；每格宽 340，帧在上、片段在下（片段高约 190 + 间距 18）。
                const cellWidth = 340;
                const frameHeight = 192;
                const clipHeight = 192;
                const gap = BATCH_GRID_GAP;
                const columns = Math.min(BATCH_MAX_COLUMNS, shots.length);
                const basePosition = { x: node.position.x + node.width + 96, y: node.position.y };
                const groupId = `${node.id}:shots-${batchGroupIdRef.current++}`;
                const created: CanvasNodeData[] = [];
                shots.forEach((shot, index) => {
                    const column = index % columns;
                    const row = Math.floor(index / columns);
                    const x = basePosition.x + column * (cellWidth + gap);
                    const y = basePosition.y + row * (frameHeight + clipHeight + gap * 2);
                    const frameSize = fitNodeSize(shot.frame.width || 320, shot.frame.height || 180, cellWidth, frameHeight);
                    const clipSize = fitNodeSize(shot.clip.width || manifest.videoWidth, shot.clip.height || manifest.videoHeight, cellWidth, clipHeight);
                    created.push({
                        id: `${groupId}:frame:${shot.index}`,
                        type: CanvasNodeType.Image,
                        title: `S${String(shot.index).padStart(2, "0")} · ${formatShotTime(shot.startMs)}–${formatShotTime(shot.endMs)}`,
                        position: { x, y },
                        width: frameSize.width,
                        height: frameSize.height,
                        metadata: { ...mediaTaskMetadata(shot.frame, "image"), shotAnalysisGroupId: groupId, shotIndex: shot.index, shotStartMs: shot.startMs, shotEndMs: shot.endMs },
                    });
                    created.push({
                        id: `${groupId}:clip:${shot.index}`,
                        type: CanvasNodeType.Video,
                        title: `S${String(shot.index).padStart(2, "0")} · ${formatShotTime(shot.startMs)}–${formatShotTime(shot.endMs)}`,
                        position: { x, y: y + frameHeight + gap },
                        width: clipSize.width,
                        height: clipSize.height,
                        metadata: { ...mediaTaskMetadata(shot.clip, "video"), shotAnalysisGroupId: groupId, shotIndex: shot.index, shotStartMs: shot.startMs, shotEndMs: shot.endMs },
                    });
                });
                const gridWidth = columns * (cellWidth + gap) - gap;
                const rows = Math.ceil(shots.length / columns);
                const gridHeight = rows * (frameHeight + clipHeight + gap * 2) - gap;
                const group = groupNode(groupId, `${node.title || t("canvas.projectPage.shotGroupFallback")} · ${t("canvas.projectPage.shotGroupSuffix", { count: shots.length })}`, { x: basePosition.x, y: basePosition.y, width: gridWidth, height: gridHeight });
                if (manifest.audioNode?.nodeId) {
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    created.push({
                        id: `${groupId}:audio`,
                        type: CanvasNodeType.Audio,
                        title: `${node.title || "视频"} · ${t("canvas.projectPage.soundtrackSuffix")}`,
                        position: { x: basePosition.x, y: basePosition.y + gridHeight + 24 },
                        width: spec.width,
                        height: spec.height,
                        metadata: mediaTaskMetadata(manifest.audioNode, "audio"),
                    });
                }
                setNodes((prev) => [...prev, group, ...created]);
                setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: groupId }]);
                message.success({ content: t("canvas.projectPage.shotAnalysisDone", { count: shots.length }), key: requestId });
                finishGenerationRequest(requestId, controller);

                // AI 标注：逐镜头调视觉模型（用户配置的 text 模型），单帧只描述不动运镜断言。
                if (options.annotate) {
                    const annotateConfig = { ...effectiveConfig, model: effectiveConfig.textModel || effectiveConfig.model };
                    if (!isAiConfigReady(annotateConfig, annotateConfig.model)) return;
                    for (const shot of shots) {
                        if (controller.signal.aborted) return;
                        try {
                            const dataUrl = await imageToDataUrl({ url: shot.frame.url, storageKey: `image:${shot.frame.nodeId}` });
                            if (!dataUrl.startsWith("data:image/")) continue;
                            const text = await requestImageQuestion(
                                annotateConfig,
                                [
                                    {
                                        role: "user",
                                        content: [
                                            { type: "text", text: t("canvas.projectPage.shotAnnotatePrompt", { index: shot.index, start: formatShotTime(shot.startMs), end: formatShotTime(shot.endMs) }) },
                                            { type: "image_url", image_url: { url: dataUrl } },
                                        ],
                                    },
                                ],
                                () => {},
                                { signal: controller.signal },
                            );
                            const jsonText = text.slice(Math.max(0, text.indexOf("{")), text.lastIndexOf("}") + 1);
                            const parsed = JSON.parse(jsonText) as { shotSize?: string; cameraAngle?: string; movement?: string; description?: string };
                            const parts = [`S${String(shot.index).padStart(2, "0")}`, parsed.shotSize, parsed.cameraAngle, parsed.movement && parsed.movement !== "无法确认" ? parsed.movement : "", (parsed.description || "").slice(0, 24)].filter(Boolean);
                            const title = parts.join(" · ");
                            setNodes((prev) => prev.map((item) => (item.id === `${groupId}:frame:${shot.index}` || item.id === `${groupId}:clip:${shot.index}` ? { ...item, title } : item)));
                        } catch {
                            // 单镜头标注失败不影响其余镜头，标题保持时间戳。
                        }
                    }
                }
            } catch (error) {
                if (isGenerationCanceled(error)) {
                    message.destroy(requestId);
                    return;
                }
                message.error({ content: error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"), key: requestId });
                finishGenerationRequest(requestId, controller);
            } finally {
                message.destroy(requestId);
            }
        },
        [effectiveConfig, finishGenerationRequest, formatShotTime, isAiConfigReady, mediaFsNodeId, mediaTaskMetadata, message, projectId, startGenerationRequest, t],
    );

    const handleFontSizeChange = useCallback((nodeId: string, fontSize: number) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, fontSize } } : node)));
    }, []);

    /**
     * 节点「标记」：持久高亮（metadata.marked），样式与选中态同一套蓝边；再点一次即取消。
     * 走 setNodes 即可 —— 画布文档的防抖保存与历史快照都在监听 nodes，撤销/重做自动带上。
     */
    const toggleNodeMark = useCallback((nodeId: string) => {
        setNodes((prev) =>
            prev.map((node) =>
                node.id === nodeId ? { ...node, metadata: { ...node.metadata, marked: !node.metadata?.marked, markedAt: node.metadata?.marked ? undefined : new Date().toISOString() } } : node,
            ),
        );
    }, []);

    const handleUploadRequest = useCallback((nodeId?: string, position?: Position) => {
        uploadTargetRef.current = { nodeId, position };
        imageInputRef.current?.click();
    }, []);

    const handleImageInputChange = useCallback(
        async (event: ReactChangeEvent<HTMLInputElement>) => {
            const files = Array.from(event.target.files || []).filter(
                (f) => f.type.startsWith("image/") || f.type.startsWith("video/") || isAudioFile(f),
            );
            if (!files.length) {
                uploadTargetRef.current = null;
                event.target.value = "";
                return;
            }

            const target = uploadTargetRef.current;
            const basePosition =
                target?.position ||
                screenToCanvas(
                    (containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2,
                    (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2,
                );
            const STAGGER = 40; // Offset between multiple imported files.

            // When replacing a target node, use the first file as the replacement and create the rest nearby.
            if (target?.nodeId) {
                const [first, ...rest] = files;

                // Replace the target node with the first file.
                if (isAudioFile(first)) {
                    const audio = await uploadMediaFile(first, "audio");
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Audio,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - spec.width / 2, y: node.position.y + node.height / 2 - spec.height / 2 },
                                      width: spec.width,
                                      height: spec.height,
                                      metadata: { ...node.metadata, ...audioMetadata(audio), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else if (first.type.startsWith("video/")) {
                    const video = await uploadMediaFile(first, "video");
                    const nextSize = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Video,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - nextSize.width / 2, y: node.position.y + node.height / 2 - nextSize.height / 2 },
                                      width: nextSize.width,
                                      height: nextSize.height,
                                      metadata: { ...node.metadata, ...videoMetadata(video), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else {
                    // 替换成图片：同样是「先摆本地预览占位、再上传」。这里刻意**不动 `content`** ——
                    // 它还是替换前那张图，占位蒙层铺在 `uploadPreview` 上，于是上传期间显示的是新图。
                    // 失败时把节点**整体还原成替换前的样子**（标题/尺寸/元数据都被这一轮改过了），
                    // 它是用户本来就有的节点，不能只清标记了事。
                    const previousNode = nodesRef.current.find((node) => node.id === target.nodeId);
                    const preview = await readLocalImagePreview(first);
                    const s = fitNodeSize(preview.width, preview.height);
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Image,
                                      title: first.name,
                                      width: s.width,
                                      height: s.height,
                                      metadata: {
                                          ...node.metadata,
                                          uploading: true,
                                          uploadPreview: preview.url,
                                          naturalWidth: preview.width,
                                          naturalHeight: preview.height,
                                          mimeType: preview.mimeType,
                                          errorDetails: undefined,
                                          freeResize: false,
                                          generationType: undefined,
                                          model: undefined,
                                          size: undefined,
                                          quality: undefined,
                                          count: undefined,
                                          references: undefined,
                                      },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                    try {
                        const image = await uploadImage(first);
                        setNodes((prev) => prev.map((node) => (node.id === target.nodeId ? { ...node, metadata: { ...node.metadata, ...imageMetadata(image), uploading: undefined, uploadPreview: undefined } } : node)));
                    } catch {
                        if (previousNode) setNodes((prev) => prev.map((node) => (node.id === target.nodeId ? previousNode : node)));
                    } finally {
                        releaseLocalImagePreview(preview.url);
                    }
                }

                // Create the remaining files near the target node.
                for (let i = 0; i < rest.length; i++) {
                    const offsetPos = { x: basePosition.x + (i + 1) * STAGGER, y: basePosition.y + (i + 1) * STAGGER };
                    const f = rest[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
            } else {
                // Without a replacement target, create all files near the canvas center.
                for (let i = 0; i < files.length; i++) {
                    const offsetPos = { x: basePosition.x + i * STAGGER, y: basePosition.y + i * STAGGER };
                    const f = files[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
            }

            uploadTargetRef.current = null;
            event.target.value = "";
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas, size.height, size.width],
    );

    const handleDrop = useCallback(
        (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            const files = Array.from(event.dataTransfer.files).filter(
                (item) => item.type.startsWith("image/") || item.type.startsWith("video/") || isAudioFile(item),
            );
            if (!files.length) return;

            const basePos = screenToCanvas(event.clientX, event.clientY);
            const STAGGER = 40;
            for (let i = 0; i < files.length; i++) {
                const pos = { x: basePos.x + i * STAGGER, y: basePos.y + i * STAGGER };
                const f = files[i];
                if (isAudioFile(f)) {
                    void createAudioFileNode(f, pos);
                } else if (f.type.startsWith("video/")) {
                    void createVideoFileNode(f, pos);
                } else {
                    void createImageFileNode(f, pos);
                }
            }
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas],
    );

    const startTitleEditing = useCallback(() => {
        setTitleDraft(currentProject?.title || t("canvas.projectPage.untitledCanvas"));
        setTitleEditing(true);
    }, [currentProject?.title, t]);

    const finishTitleEditing = useCallback(() => {
        const nextTitle = titleDraft.trim();
        if (nextTitle) renameProject(projectId, nextTitle);
        setTitleEditing(false);
    }, [projectId, renameProject, titleDraft]);

    // 面板上传图（图片1..N）已在 generationContext.referenceImages 最前；图片节点自身内容图若被
    // 生成上下文遗漏，则追加到上传图之后（编号接着顺延），保证"把图1改成X"这类编辑仍能命中原图。
    const mergeSelfReferenceAfterUploads = useCallback((sourceNode: CanvasNodeData | undefined, references: ReferenceImage[]) => {
        if (!sourceNode || sourceNode.type !== CanvasNodeType.Image || !sourceNode.metadata?.content) return references;
        if (references.some((image) => image.id === sourceNode.id)) return references;
        const uploads = sourceNode.metadata?.uploadedImages || [];
        const selfRef: ReferenceImage = {
            id: sourceNode.id,
            name: `${sourceNode.title || sourceNode.id}.png`,
            type: sourceNode.metadata.mimeType || "image/png",
            dataUrl: sourceNode.metadata.content,
            storageKey: sourceNode.metadata.storageKey,
        };
        return [...references.slice(0, uploads.length), selfRef, ...references.slice(uploads.length)];
    }, []);

    /**
     * 把某个图片节点的图取成 ReferenceImage，并**把字节解成真正的 data URL**。
     *
     * ⚠️ 必须显式解，不能像以前那样只传 `dataUrl: node.metadata.content`：节点 content 是
     * `/api/fs/raw/<id>` 或 `blob:` 这类 URL，而 hydrateNodeGenerationContext 只会去 hydrate
     * **它自己列表里**的参考图。手工拼进去的这张不会被 hydrate，到请求体里就成了
     * `image_url.url = "blob:https://…"`，上游直接报 `Non-base64 digit found`。
     * 这条错在反推链路（本地 blob 预览）上是必现的。
     */
    const buildResolvedImageReference = useCallback(async (node: CanvasNodeData | undefined | null): Promise<ReferenceImage | null> => {
        if (!node || node.type !== CanvasNodeType.Image || !node.metadata?.content) return null;
        const dataUrl = await imageToDataUrl({ url: node.metadata.content, storageKey: node.metadata.storageKey });
        if (!dataUrl.startsWith("data:image/")) return null;
        return {
            id: node.id,
            name: `${node.title || node.id}.png`,
            type: node.metadata.mimeType || dataUrl.match(/^data:([^;]+)/)?.[1] || "image/png",
            dataUrl,
            storageKey: node.metadata.storageKey,
        };
    }, []);

    /** 把一张已解好的参考图插到列表最前（同一张图不重复），与「上传图占 图片1..N」的既有编号约定一致。 */
    const prependReferenceImage = useCallback((references: ReferenceImage[], image: ReferenceImage) => [image, ...references.filter((item) => item.id !== image.id)], []);

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => {
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) return;
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId);
                setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), errorDetails: undefined } } : node)));
                const builtinStartTime = Date.now();
                try {
                    const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                    // Upstream image nodes become references; without them this is text-to-image.
                    const upstreamNodes = connectionsRef.current
                        .filter((conn) => conn.toNodeId === nodeId)
                        .map((conn) => nodesRef.current.find((node) => node.id === conn.fromNodeId))
                        .filter((node): node is CanvasNodeData => Boolean(node));
                    const refs = upstreamNodes.flatMap((up) =>
                        typeof up.metadata?.content === "string" && up.metadata.content && up.type !== sourceNode.type
                            ? [{ id: up.id, name: `${up.title || up.id}.png`, type: up.metadata.mimeType || "image/png", dataUrl: up.metadata.content, storageKey: up.metadata.storageKey }]
                            : [],
                    );
                    const image = refs.length
                        ? await requestEdit({ ...generationConfig, count: "1" }, fullPrompt, refs, undefined, generationTaskOptions(controller, nodeId)).then((items) => items[0])
                        : await requestGeneration({ ...generationConfig, count: "1" }, fullPrompt, generationTaskOptions(controller, nodeId)).then((items) => items[0]);
                    const uploaded = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
                    prefetchOriginalImage(uploaded.url);
                    setNodes((prev) =>
                        prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined, generationDurationMs: Date.now() - builtinStartTime } } : node)),
                );
                emitCanvasEvent("agent:node-image-ready", { nodeId, url: uploaded.url, width: uploaded.width, height: uploaded.height, mimeType: uploaded.mimeType, title: sourceNode?.title });
                    setDialogNodeId(null);
                } catch (error) {
                    if (!isGenerationCanceled(error)) {
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller);
                }
                return;
            }

            setRunningNodeId(nodeId);
            const runController = startGenerationRequest(nodeId, nodeId, nodeId);
            const sourceTextContent = sourceNode?.type === CanvasNodeType.Text ? sourceNode.metadata?.content?.trim() || "" : "";
            // 反推卡片：content 就是「反推指令」本身，不是待改写的文本。若不当成特例，
            // 下面的 editingTextNode 会把它包进 editTextPrompt 模板（「请根据要求修改以下文本…」），
            // 指令会被曲解。所以反推节点必须排除在「编辑已有文本」之外。
            const isReverseNode = sourceNode?.type === CanvasNodeType.Text && Boolean(sourceNode.metadata?.reverseSourceNodeId);
            // 反推产出的提示词卡片：内容就是提示词，点「生图」直接拿它去生图（纯文生图，不带原参考图）。
            const isReverseResultNode = sourceNode?.type === CanvasNodeType.Text && Boolean(sourceNode.metadata?.reverseResult);
            const editingTextNode = mode === "text" && Boolean(sourceTextContent) && !isReverseNode;
            // 反推用卡片 content（用户可能双击改过指令）当提示词，而不是面板传进来的参数 ——
            // 参数取自 metadata.prompt，卡片被改过之后它就过期了。
            const reversePrompt = isReverseNode ? sourceTextContent || prompt : prompt;
            const generationContext = await hydrateNodeGenerationContext(
                buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, editingTextNode ? t("canvas.projectPage.editTextPrompt", { source: sourceTextContent, prompt }) : reversePrompt),
            );
            // 反推的参考图按 reverseSourceNodeId 显式取，不依赖连线 —— 用户后来改了连线也不会静默失效。
            // 取到的字节必须在这里就解成 data URL（见 buildResolvedImageReference 的注释）。
            if (isReverseNode) {
                const reverseSource = nodesRef.current.find((item) => item.id === sourceNode?.metadata?.reverseSourceNodeId);
                const explicit = await buildResolvedImageReference(reverseSource);
                if (explicit) generationContext.referenceImages = prependReferenceImage(generationContext.referenceImages, explicit);
            }
            // 反推产出的提示词卡片点「生图」：**纯文生图，不带原参考图**（用户明确要求）。
            // 连线本身可能把反推卡片的上游（原图）带进 referenceImages，所以这里清空 ——
            // 不清的话会静默变成图生图，与「按这段提示词重新画一张」的预期不符。
            if (isReverseResultNode) generationContext.referenceImages = [];
            const effectivePrompt = generationContext.prompt.trim();
            if (runController.signal.aborted) {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId(null);
                return;
            }
            const markSourceStatus = sourceNode?.type !== CanvasNodeType.Image && !editingTextNode;
            // 空 prompt 兜底对全部模式生效：面板允许「连线文字充当提示词」（见 CanvasNodePromptPanel），
            // 若点击瞬间连线/上游文字已不在，这里宁可不发，也不能拿空 prompt 去打上游。
            if (!effectivePrompt) {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId(null);
                return;
            }
            let pendingChildIds: string[] = [];
            if (markSourceStatus) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...(node.type === CanvasNodeType.Config ? {} : { prompt }), status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), errorDetails: undefined } } : node)));

            try {
                if (mode === "image") {
                    // 批量生成（2026-09-20 起）：count 张 = N 个独立图片节点 + Group 包裹，生成中就是平铺的 loading 槽位。
                    // 每个子节点有自己的 generationStartedAt（loading 胶囊各自计时），成功回调各写各的节点。
                    const count = getGenerationCount(generationConfig.count);
                    const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                    const isImageNode = sourceNode?.type === CanvasNodeType.Image;
                    const isEmptyImageNode = isImageNode && !sourceNode?.metadata?.content;
                    const sourceReference =
                        isImageNode && sourceNode?.metadata?.content
                            ? [{ id: sourceNode.id, name: `${sourceNode.title || sourceNode.id}.png`, type: sourceNode.metadata.mimeType || "image/png", dataUrl: sourceNode.metadata.content, storageKey: sourceNode.metadata.storageKey }]
                            : [];
                    // 有面板上传图时上传图（图片1..N）优先，节点自身图排在它们之后；无上传图维持原逻辑。
                    const referenceImages = generationContext.referenceImages.length
                        ? mergeSelfReferenceAfterUploads(sourceNode, generationContext.referenceImages)
                        : sourceReference;
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    // 全局 @图N 兜底重写（instruction 之外的代码层保险）：模型把画布全局编号
                    // （composer @ 菜单的 图24 这类）写进提示词时，请求与 metadata.prompt 落库前
                    // 统一重写成节点自身参考编号（图1..K，按 referenceImages 顺序）——落库干净，
                    // 之后重试/迭代不会再把全局编号带上游。
                    const dispatchPrompt = remapPromptWithCurrentCanvas(effectivePrompt, referenceImages);
                    const generationMetadata = buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages);
                    const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : isImageNode ? CanvasNodeType.Image : CanvasNodeType.Text];
                    // 格子尺寸跟生成比例走（"1:1"/"16:9"/"3:4"…），避免固定 340×240 时竖图/宽图两边留白。
                    const cell = batchCellSize(generationConfig.size);
                    const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                    const isSingle = count === 1;
                    const gridOrigin = {
                        x: isEmptyImageNode ? parentPosition.x : parentPosition.x + parentConfig.width + 96,
                        y: isEmptyImageNode ? parentPosition.y : parentPosition.y + parentConfig.height / 2 - cell.height / 2,
                    };
                    // 单张保持旧行为（无组、按图适配尺寸）；多张（含空图片节点上的单张，为与网格一致）用统一格子居中留白。
                    const grid = count > 1 ? batchGridLayout(count, gridOrigin, cell) : null;
                    const batchGroupId = grid ? `${nodeId}:batch-group:${batchGroupIdRef.current++}` : null;
                    const childIds = Array.from({ length: count }, () => nanoid());
                    const firstChildId = childIds[0];
                    // 空图片节点上生成：count>1 时它自己当第一格（id 不变、位置=网格第 0 格），
                    // 其余 count-1 张建新子节点 —— 不能整个忽略 count 只发一张（用户实测踩过：选 3 张只出 1 张）。
                    const extraChildIds = grid ? (isEmptyImageNode ? childIds.slice(1) : childIds) : [];
                    pendingChildIds = isEmptyImageNode ? [nodeId] : childIds;
                    const title = effectivePrompt.slice(0, 32) || "Generated Image";

                    const childMetadata: CanvasNodeData["metadata"] = {
                        prompt: dispatchPrompt,
                        status: NODE_STATUS_LOADING,
                        generationStartedAt: Date.now(),
                        ...generationMetadata,
                    };
                    const childNode = (id: string, index: number): CanvasNodeData => ({
                        id,
                        type: CanvasNodeType.Image,
                        title,
                        position: grid ? grid.positions[index] : gridOrigin,
                        width: cell.width,
                        height: cell.height,
                        metadata: { ...childMetadata, ...(grid ? { groupId: batchGroupId! } : {}) },
                    });

                    setNodes((prev) => [
                        ...prev.map((node) =>
                            node.id === nodeId
                                ? isConfigNode
                                    ? {
                                          ...node,
                                          metadata: { ...node.metadata, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), errorDetails: undefined },
                                      }
                                    : isEmptyImageNode
                                      ? {
                                            ...node,
                                            position: grid ? grid.positions[0] : gridOrigin,
                                            width: cell.width,
                                            height: cell.height,
                                            title,
                                            // 自身是组内第 0 格：必须带上 groupId（漏了它用户实测「第一张不在组里」）。
                                            metadata: { ...node.metadata, ...childMetadata, ...(grid ? { groupId: batchGroupId! } : {}), errorDetails: undefined },
                                        }
                                      : isImageNode
                                        ? {
                                              ...node,
                                              metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined },
                                          }
                                        : isReverseResultNode
                                          ? {
                                                // 反推结果卡片：只改状态，内容（提示词）原样保留 ——
                                                // 它是「拿这段提示词去生图」的源，不能被改写。
                                                ...node,
                                                metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined },
                                            }
                                          : {
                                                // 其它节点被就地改写成提示词卡片（点「生图」的那张）。
                                                ...node,
                                                type: CanvasNodeType.Text,
                                                title: prompt.slice(0, 32) || "Prompt",
                                                width: parentConfig.width,
                                                height: parentConfig.height,
                                                metadata: { ...node.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS, fontSize: 14, errorDetails: undefined },
                                            }
                                : node,
                        ),
                        // 空图片节点自身永远是「第 0 格」（id 不变、就地改写成 loading）—— 单张时它就是唯一的卡，
                        // 多张时补建的是 index>=1 的其余格；任何分支都不要再 append 第 0 格的子节点（双卡 bug）。
                        ...(isEmptyImageNode
                            ? grid
                                ? [...extraChildIds.map((id, index) => childNode(id, index + 1)), groupNode(batchGroupId!, title, grid.bounds)]
                                : []
                            : grid
                              ? [...childIds.map((id, index) => childNode(id, index)), groupNode(batchGroupId!, title, grid.bounds)]
                              : [childNode(firstChildId, 0)]),
                    ]);
                    if (!isEmptyImageNode) {
                        // 源 → 组一根连线（连到组内的子节点各拉一根会画成扇形扇出去，视觉噪音大）。
                        setConnections((prev) => [...prev, ...(batchGroupId ? [{ id: nanoid(), fromNodeId: nodeId, toNodeId: batchGroupId }] : [{ id: nanoid(), fromNodeId: nodeId, toNodeId: firstChildId }])]);
                    } else if (batchGroupId) {
                        // 空图片节点多张：它自己是组内第 0 格，补一根「自环到组」没有意义（from=组员），
                        // 但为了让重试能溯源（findRetrySourceNode 向上找源），把源登记为它自己 —— 不建线。
                        // （源节点本身就是第 0 格，重试它的入边查找自然为空，走 savedImageMetadata 重试。）
                    }
                    setSelectedNodeIds(new Set([nodeId]));
                    setSelectedConnectionId(null);
                    setDialogNodeId(nodeId);

                    // 每个子节点独立登记生成请求：单独 stop 一个子节点 / 整批 stop（runningId=源节点）都走既有 stopGenerationByRunningId。
                    // 空图片节点多张时：自身（第 0 格）+ 额外子节点都要登记；单张时只登记自身。
                    const controller = runController;
                    const requestTargets = isEmptyImageNode ? [nodeId, ...extraChildIds] : childIds;
                    if (batchGroupId) startGenerationRequest(batchGroupId, nodeId, nodeId, controller);
                    requestTargets.forEach((targetNodeId) => startGenerationRequest(targetNodeId, nodeId, nodeId, controller));
                    let hasSuccess = false;
                    let hasFailure = false;
                    let firstError = "";
                    await Promise.all(
                        requestTargets.map(async (targetNodeId, index) => {
                            try {
                                const image = referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, dispatchPrompt, referenceImages, undefined, generationTaskOptions(controller, targetNodeId)).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, dispatchPrompt, generationTaskOptions(controller, targetNodeId)).then((items) => items[0]);
                                const uploaded = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
                                prefetchOriginalImage(uploaded.url);
                                setNodes((prev) =>
                                    prev.map((node) => {
                                        if (node.id !== targetNodeId) return node;
                                        // 多张：格子统一尺寸（格子本身已按生成比例算好），按图适配只在比例偏离时留极小空边；
                                        // 单张：完全按图适配（旧行为）。
                                        const imageSize = isSingle
                                            ? fitNodeSize(uploaded.width || cell.width, uploaded.height || cell.height, cell.width, cell.height)
                                            : node.metadata?.freeResize
                                              ? { width: node.width, height: node.height }
                                              : { width: cell.width, height: cell.height };
                                        const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                                        return {
                                            ...node,
                                            position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                            ...imageSize,
                                            metadata: {
                                                ...node.metadata,
                                                content: uploaded.url,
                                                storageKey: uploaded.storageKey,
                                                naturalWidth: uploaded.width,
                                                naturalHeight: uploaded.height,
                                                bytes: uploaded.bytes,
                                                mimeType: uploaded.mimeType,
                                                status: NODE_STATUS_SUCCESS,
                                                errorDetails: undefined,
                                                pendingImageUrl: undefined,
                                                generationDurationMs: Date.now() - (node.metadata?.generationStartedAt || Date.now()),
                                            },
                                        };
                                    }),
                                );
                                hasSuccess = true;
                                // 生图成功即广播：agent IM 区据此把（轮次结束后手动重试等）补产的图补回消息卡片。
                                emitCanvasEvent("agent:node-image-ready", { nodeId: targetNodeId, url: uploaded.url, width: uploaded.width, height: uploaded.height, mimeType: uploaded.mimeType, title: nodesRef.current.find((item) => item.id === targetNodeId)?.title });
                                if (isConfigNode && index === 0) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)));
                                return true;
                            } catch (error) {
                                if (isGenerationCanceled(error)) return false;
                                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                                if (!firstError) firstError = errorDetails;
                                hasFailure = true;
                                // 「图已生成、字节没取回」时把上游直链留在节点上，重试先按原链再取一次，别重复出图。
                                const pendingImageUrl = error instanceof ImageDownloadError ? error.imageUrl : undefined;
                                // 空图片节点自身失败且没有 content：整格标 error（可重试）；
                                // 其余子节点同样标 error。
                                setNodes((prev) => prev.map((node) => (node.id === targetNodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails, pendingImageUrl } } : node)));
                            }
                            return false;
                        }),
                    );
                    if (batchGroupId) finishGenerationRequest(batchGroupId, controller);
                    requestTargets.forEach((targetNodeId) => finishGenerationRequest(targetNodeId, controller));
                    if (controller.signal.aborted) {
                        setNodes((prev) => prev.map((node) => (node.id === nodeId && isConfigNode && node.metadata?.status === NODE_STATUS_LOADING ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined } } : node)));
                        return;
                    }
                    if (hasFailure) {
                        message.error(hasSuccess ? t("canvas.projectPage.partialFailed") : firstError || t("canvas.projectPage.generationFailed"));
                    }
                    if (isConfigNode) {
                        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : t("canvas.projectPage.generationFailed") } } : node)));
                    }
                    return;
                }

                if (mode === "video") {
                    const spec = nodeSizeFromRatio(generationConfig.size, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                    // 视频/文本链路无 requestEdit 内置编号前缀，注入「参考图片编号：图1、图2…」让模型理解「图N」引用。
                    // 本地 MiniMax-H3 **不加**这个前缀：它的引用语法是 `<Picture N>`，而且标签与图像 token
                    // 由 tokenizer 自己按槽序插入（comfy/text_encoders/minimax.py:169-176）—— 中文「图1」
                    // 对它是纯噪声，再叠一层标签反而会重复。云端各家仍按原样注入。
                    const videoPrompt = isLocalComfyVideo(generationConfig) ? effectivePrompt : withImageReferenceLabels(effectivePrompt, generationContext.referenceImages);
                    const isEmptyVideoNode = sourceNode?.type === CanvasNodeType.Video && !sourceNode.metadata?.content;
                    const videoId = isEmptyVideoNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const videoNode: CanvasNodeData = {
                        id: videoId,
                        type: CanvasNodeType.Video,
                        title: effectivePrompt.slice(0, 32) || "Generated Video",
                        position: isEmptyVideoNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y },
                        width: isEmptyVideoNode ? sourceNode.width : spec.width,
                        height: isEmptyVideoNode ? sourceNode.height : spec.height,
                        metadata: {
                            prompt: videoPrompt,
                            status: NODE_STATUS_LOADING,
                            generationStartedAt: Date.now(),
                            // 与图片节点同一语义：生成日期 = 本次生成的**开始**时刻，成功后不再刷。
                            // 漏写会让「生成中」和「失败」的视频节点整行不显示时间（信息面板按
                            // metadata.createdAt 有无来决定渲染这一行）。
                            createdAt: new Date().toISOString(),
                            model: generationConfig.model,
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            vquality: generationConfig.vquality,
                            generateAudio: generationConfig.videoGenerateAudio,
                            watermark: generationConfig.videoWatermark,
                            references: generationReferenceUrls(generationContext),
                        },
                    };
                    pendingChildIds = [videoId];
                    setNodes((prev) =>
                        isEmptyVideoNode
                            ? prev.map((node) => (node.id === nodeId ? { ...node, ...videoNode } : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), videoNode],
                    );
                    if (!isEmptyVideoNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: videoId }]);
                    const controller = startGenerationRequest(videoId, nodeId, nodeId, runController);
                    try {
                        const videoResult = await requestVideoGeneration(generationConfig, videoPrompt, generationContext.referenceImages, generationContext.referenceVideos, generationContext.referenceAudios, videoGenerationOptions(controller, videoId));
                        const video = await storeGeneratedVideo(videoResult);
                        const videoSize = fitNodeSize(video.width || spec.width, video.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                        setNodes((prev) =>
                            prev.map((node) =>
                                node.id === videoId
                                    ? {
                                          ...node,
                                          width: videoSize.width,
                                          height: videoSize.height,
                                          position: { x: node.position.x + node.width / 2 - videoSize.width / 2, y: node.position.y + node.height / 2 - videoSize.height / 2 },
                                          metadata: {
                                              ...node.metadata,
                                              ...videoMetadata(video),
                                              // videoMetadata() 会带一个"现在"的 createdAt（那是给**导入**用的）；
                                              // 生成链路要保住建节点时写下的开始时刻，否则每次出图成功
                                              // 都把生成日期刷成完成时间，与图片节点不一致。
                                              createdAt: node.metadata?.createdAt || new Date().toISOString(),
                                              // 生成耗时：与图片节点同一口径 —— 从落 loading 节点那一刻算到
                                              // 产物到位（含排队、GPU 渲染、回源下载），不是纯采样时间。
                                              generationDurationMs: Date.now() - (node.metadata?.generationStartedAt || Date.now()),
                                              prompt: videoPrompt,
                                              model: generationConfig.model,
                                              size: generationConfig.size,
                                              seconds: generationConfig.videoSeconds,
                                              vquality: generationConfig.vquality,
                                              generateAudio: generationConfig.videoGenerateAudio,
                                              watermark: generationConfig.videoWatermark,
                                              references: generationReferenceUrls(generationContext),
                                              // 引擎自报的诊断行（本地 MiniMax-H3 才有：Veda 这一条实算了多少注意力）。
                                              // 只在有值时写，且写死本次的 —— 没值就清掉，避免换引擎后还挂着上一条的账。
                                              engineNote: videoResult.engineNote || "",
                                          },
                                      }
                                    : node,
                            ),
                        );
                        emitCanvasEvent("agent:node-image-ready", {
                            nodeId: videoId,
                            url: video.url,
                            width: video.width || videoSize.width,
                            height: video.height || videoSize.height,
                            mimeType: video.mimeType || "video/mp4",
                            title: videoNode.title,
                        });
                    } finally {
                        finishGenerationRequest(videoId, controller);
                    }
                    return;
                }

                if (mode === "audio") {
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    const isEmptyAudioNode = sourceNode?.type === CanvasNodeType.Audio && !sourceNode.metadata?.content;
                    const audioId = isEmptyAudioNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const audioNode: CanvasNodeData = {
                        id: audioId,
                        type: CanvasNodeType.Audio,
                        title: effectivePrompt.slice(0, 32) || "Generated Audio",
                        position: isEmptyAudioNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y + ((sourceNode?.height || spec.height) - spec.height) / 2 },
                        width: isEmptyAudioNode ? sourceNode.width : spec.width,
                        height: isEmptyAudioNode ? sourceNode.height : spec.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), ...buildAudioGenerationMetadata(generationConfig) },
                    };
                    pendingChildIds = [audioId];
                    setNodes((prev) =>
                        isEmptyAudioNode
                            ? prev.map((node) => (node.id === nodeId ? { ...node, ...audioNode } : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), audioNode],
                    );
                    if (!isEmptyAudioNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: audioId }]);
                    const controller = startGenerationRequest(audioId, nodeId, nodeId, runController);
                    try {
                        // referenceAudios 只在本地 TTS（配音/对话）渠道被消费：上游音频节点=克隆音色。
                        // persistCanvasId 让服务端代存产物（省一次浏览器回传，与视频轨同款）。
                        const audio = await storeGeneratedAudio(
                            await requestAudioGeneration(generationConfig, effectivePrompt, {
                                signal: controller.signal,
                                ...(generationContext.referenceAudios?.length ? { referenceAudios: generationContext.referenceAudios } : {}),
                                persistCanvasId: projectId,
                            }),
                            generationConfig.audioFormat,
                        );
                        setNodes((prev) => prev.map((node) => (node.id === audioId ? { ...node, metadata: { ...node.metadata, ...audioMetadata(audio), prompt: effectivePrompt, ...buildAudioGenerationMetadata(generationConfig) } } : node)));
                    } finally {
                        finishGenerationRequest(audioId, controller);
                    }
                    return;
                }

                let streamed = "";
                const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                // 文本链路无 requestEdit 内置编号前缀，注入「参考图片编号：图1、图2…」让模型理解「图N」引用。
                const textPrompt = withImageReferenceLabels(effectivePrompt, generationContext.referenceImages);
                const textCount = getGenerationCount(String(sourceNode?.metadata?.textCount || 1));
                const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : CanvasNodeType.Text];
                const textConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
                const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                const childIds = isConfigNode || editingTextNode || isReverseNode || textCount > 1 ? Array.from({ length: textCount }, () => nanoid()) : [];
                pendingChildIds = childIds;
                if (childIds.length) {
                    const childNodes: CanvasNodeData[] = childIds.map((id, index) => ({
                        id,
                        type: CanvasNodeType.Text,
                        title: effectivePrompt.slice(0, 32) || "Generated Text",
                        position: {
                            x: parentPosition.x + parentConfig.width + 96,
                            y: parentPosition.y + parentConfig.height / 2 - textConfig.height / 2 + (index - (textCount - 1) / 2) * (textConfig.height + 36),
                        },
                        width: textConfig.width,
                        height: textConfig.height,
                        metadata: {
                            prompt: effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            generationStartedAt: Date.now(),
                            fontSize: 14,
                            model: generationConfig.model,
                            reasoningEffort: generationConfig.reasoningEffort,
                            createdAt: new Date().toISOString(),
                            // 反推产出的这张卡片可以直接拿去生图（面板换成生图模型 + 尺寸 + 生图按钮）。
                            // 只标反推产物 —— 手建的文本卡片不受影响。
                            ...(isReverseNode ? { reverseResult: true } : {}),
                        },
                    }));
                    setNodes((prev) => [...prev.map((node) => (node.id === nodeId && (isConfigNode || isReverseNode) ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), errorDetails: undefined } } : node)), ...childNodes]);
                    setConnections((prev) => [...prev, ...childIds.map((childId) => ({ id: nanoid(), fromNodeId: nodeId, toNodeId: childId }))]);
                }

                const controller = runController;
                const textTargetIds = childIds.length ? childIds : [nodeId];
                textTargetIds.forEach((targetNodeId) => startGenerationRequest(targetNodeId, nodeId, nodeId, controller));
                const answers = await Promise.all(
                    textTargetIds.map((targetNodeId) => {
                        let localStreamed = "";
                        return requestImageQuestion(
                            generationConfig,
                            buildNodeResponseMessages({ ...generationContext, prompt: textPrompt }),
                            (text) => {
                                localStreamed = text;
                                streamed = text;
                                if (isConfigNode) return;
                                setNodes((prev) => prev.map((node) => (node.id === targetNodeId ? { ...node, type: CanvasNodeType.Text, metadata: { ...node.metadata, content: text, status: NODE_STATUS_LOADING, generationStartedAt: Date.now() } } : node)));
                            },
                            { signal: controller.signal },
                        )
                            .then((answer) => ({ nodeId: targetNodeId, content: answer || localStreamed }))
                            .finally(() => finishGenerationRequest(targetNodeId, controller));
                    }),
                );
                if (controller.signal.aborted) return;
                const answerByNodeId = new Map(answers.map((item) => [item.nodeId, item.content]));
                setNodes((prev) =>
                    prev.map((node) => {
                        if (childIds.includes(node.id)) return { ...node, metadata: { ...node.metadata, content: answerByNodeId.get(node.id) || streamed, status: NODE_STATUS_SUCCESS } };
                        // Config 与反推卡片都不承载结果（结果是下游子节点），只改状态。
                        if (node.id === nodeId && (isConfigNode || isReverseNode)) return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } };
                        if (node.id === nodeId && !editingTextNode)
                            return {
                                ...node,
                                type: CanvasNodeType.Text,
                                title: prompt.slice(0, 32) || "Generated Text",
                                metadata: { ...node.metadata, content: answerByNodeId.get(node.id) || streamed, model: generationConfig.model, reasoningEffort: generationConfig.reasoningEffort, status: NODE_STATUS_SUCCESS, createdAt: node.metadata?.createdAt || new Date().toISOString() },
                            };
                        return node;
                    }),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((node) => (node.id === nodeId || pendingChildIds.includes(node.id) ? (node.id === nodeId && !markSourceStatus ? node : { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } }) : node)),
                );
            } finally {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId(null);
            }
        },
        [buildResolvedImageReference, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, prependReferenceImage, startGenerationRequest, t],
    );
    useEffect(() => {
        generateNodeRef.current = handleGenerateNode;
    }, [handleGenerateNode]);

    /**
     * 创作页（Dashboard）「图片 / 视频」模式交接：建一个对应类型的空节点并立即开始生成。
     *
     * 负载由 Dashboard 在 navigate 前写进 sessionStorage（lib/canvas/pending-node-gen.ts），
     * 这里读走即清 —— StrictMode 双挂载、刷新 URL 都不会重复建节点/重复生成。
     * 放在 generateNodeRef 挂载之后：effect 顺序保证 `handleGenerateNode` 已挂上 ref
     * （它在 :3364 才定义，不能被更早的 effect 引用）；`?mode=nodegen` 不在上方 mode effect
     * 的列表里，Agent 面板不会因此打开。metadata 全部是画布节点键，
     * buildGenerationConfig 原样消费（模型走 modelExplicit 优先级）。
     */
    useEffect(() => {
        if (!projectLoaded || searchParams.get("mode") !== "nodegen") return;
        const payload = consumePendingNodeGen();
        if (!payload) return;
        const nodeType = payload.kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Image;
        const newNode = createCanvasNode(nodeType, getCanvasCenter(), {
            prompt: payload.prompt,
            ...(payload.model ? { model: payload.model, modelExplicit: true } : {}),
            ...payload.metadata,
        });
        setNodes((prev) => [...prev, newNode]);
        setSelectedNodeIds(new Set([newNode.id]));
        // 延一拍再触发生成：等本轮 setNodes 落进 nodesRef（useLayoutEffect 同步）后再调管线。
        const timer = window.setTimeout(() => {
            void generateNodeRef.current?.(newNode.id, payload.kind, payload.prompt);
        }, 0);
        return () => window.clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectLoaded, searchParams]);

    // 首页「智能工具」→「在画布中打开」：自动落原图 + 结果图（智能分层则自动建 Group 编组 + N 个连线图层节点）。
    useEffect(() => {
        if (!projectLoaded || searchParams.get("mode") !== "tools") return;
        const payload = consumePendingToolsToCanvas();
        if (!payload) return;
        const center = getCanvasCenter();
        const srcW = payload.source.width || 320;
        const srcH = payload.source.height || 320;
        const srcSize = fitNodeSize(srcW, srcH, 300, 300);
        const nowIso = new Date().toISOString();
        const sourceNode: CanvasNodeData = {
            ...createCanvasNode(CanvasNodeType.Image, { x: center.x - 240, y: center.y }),
            title: payload.source.name || "原图",
            width: srcSize.width,
            height: srcSize.height,
            metadata: {
                content: payload.source.url,
                storageKey: payload.source.storageKey,
                naturalWidth: payload.source.width,
                naturalHeight: payload.source.height,
                mimeType: payload.source.mimeType || "image/png",
                status: NODE_STATUS_SUCCESS,
                createdAt: nowIso,
            },
        };

        const addedNodes: CanvasNodeData[] = [sourceNode];
        const addedConnections: CanvasConnection[] = [];

        if (payload.toolId === "layerSplit" && payload.outputs.length > 1) {
            const count = payload.outputs.length;
            const cardWidth = Math.max(220, Math.min(300, Math.round(srcSize.width)));
            const cardHeight = Math.max(160, Math.round(cardWidth * (srcSize.height / Math.max(1, srcSize.width))));
            const cardGap = 24;
            const groupPadding = 28;
            const groupWidth = count * cardWidth + (count - 1) * cardGap + groupPadding * 2;
            const groupHeight = cardHeight + groupPadding * 2;
            const groupX = sourceNode.position.x + sourceNode.width + 96;
            const groupY = sourceNode.position.y - groupPadding;
            const groupNode: CanvasNodeData = {
                ...createCanvasNode(CanvasNodeType.Group, { x: groupX + groupWidth / 2, y: groupY + groupHeight / 2 }),
                title: `${payload.title} (${count}层)`,
                position: { x: groupX, y: groupY },
                width: groupWidth,
                height: groupHeight,
            };
            payload.outputs.forEach((out, idx) => {
                const childId = nanoid();
                addedNodes.push({
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: out.label || `L${idx + 1}`,
                    position: { x: groupX + groupPadding + idx * (cardWidth + cardGap), y: groupY + groupPadding },
                    width: cardWidth,
                    height: cardHeight,
                    metadata: {
                        content: out.url,
                        storageKey: out.storageKey,
                        naturalWidth: out.width,
                        naturalHeight: out.height,
                        mimeType: out.mimeType || "image/png",
                        model: payload.model,
                        groupId: groupNode.id,
                        status: NODE_STATUS_SUCCESS,
                        createdAt: nowIso,
                    },
                });
                addedConnections.push({ id: nanoid(), fromNodeId: sourceNode.id, toNodeId: childId });
            });
            addedNodes.push(groupNode);
            setNodes((prev) => [...prev, ...addedNodes]);
            setConnections((prev) => [...prev, ...addedConnections]);
            setSelectedNodeIds(new Set([groupNode.id]));
        } else {
            const out = payload.outputs[0];
            const outSize = fitNodeSize(out.width || srcSize.width, out.height || srcSize.height, 320, 320);
            const resultNode: CanvasNodeData = {
                id: nanoid(),
                type: CanvasNodeType.Image,
                title: out.label || payload.title,
                position: { x: sourceNode.position.x + sourceNode.width + 96, y: sourceNode.position.y },
                width: outSize.width,
                height: outSize.height,
                metadata: {
                    content: out.url,
                    storageKey: out.storageKey,
                    naturalWidth: out.width,
                    naturalHeight: out.height,
                    mimeType: out.mimeType || "image/png",
                    model: payload.model,
                    status: NODE_STATUS_SUCCESS,
                    createdAt: nowIso,
                },
            };
            addedNodes.push(resultNode);
            addedConnections.push({ id: nanoid(), fromNodeId: sourceNode.id, toNodeId: resultNode.id });
            setNodes((prev) => [...prev, ...addedNodes]);
            setConnections((prev) => [...prev, ...addedConnections]);
            setSelectedNodeIds(new Set([resultNode.id]));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectLoaded, searchParams]);

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData, imageId?: string) => {
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            const savedImageMetadata = node.type === CanvasNodeType.Image ? node.metadata : undefined;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const generationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : { ...buildGenerationConfig(effectiveConfig, sourceNode, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            const context = hasSavedImageMetadata ? null : await hydrateNodeGenerationContext(buildNodeGenerationContext(sourceNode.id, nodesRef.current, connectionsRef.current, sourceNode.metadata?.prompt || node.metadata?.prompt || ""));
            // 重试反推结果时，参考图在「反推卡片」的 reverseSourceNodeId 上（结果节点自己没有），
            // 所以得从卡片再取一次，否则重试会变成「没有参考图、只拿一段文字问模型」。
            const reverseCard = node.type === CanvasNodeType.Text ? nodesRef.current.find((item) => item.metadata?.reverseSourceNodeId && item.id !== node.id && (item.metadata.reverseSourceNodeId === sourceNode.id || connectionsRef.current.some((connection) => connection.fromNodeId === item.id && connection.toNodeId === node.id))) : undefined;
            if (context && reverseCard) {
                const explicit = await buildResolvedImageReference(nodesRef.current.find((item) => item.id === reverseCard.metadata?.reverseSourceNodeId));
                if (explicit) context.referenceImages = prependReferenceImage(context.referenceImages, explicit);
            }
            const prompt = (savedImageMetadata?.prompt || context?.prompt || "").trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.retryPromptMissing"));
                return;
            }
            const generationType = savedImageMetadata?.generationType;
            const useReferenceImages = generationType ? generationType === "edit" : Boolean(context?.referenceImages.length);
            const retryReferenceImages =
                hasSavedImageMetadata && savedImageMetadata ? await resolveMetadataReferences(savedImageMetadata) : useReferenceImages ? (context?.referenceImages.length ? context.referenceImages : sourceNodeReferenceImages(sourceNode)) : [];
            if (useReferenceImages && !retryReferenceImages) {
                message.error(t("canvas.projectPage.referenceMissing"));
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: item.metadata?.content ? undefined : t("canvas.projectPage.referenceMissing") } } : item)));
                return;
            }
            const rawRetryImages = retryReferenceImages || [];
            // 重试参考图认回画布节点 id（storageKey 相同即同一张图）：saved 参考图原本只有合成序号
            // id（resolveMetadataReferences 的 `${index}`），全局 @图N 兜底重写无从映射——
            // 认回后 requestEdit 内的重写才能把存量提示词里的旧全局编号改对；画布上找不到就维持原样。
            const nodeIdByStorageKey = new Map(
                (useAgentStore.getState().canvasContext?.snapshot.nodes || [])
                    .filter((item) => item.metadata?.storageKey)
                    .map((item) => [item.metadata!.storageKey as string, item.id]),
            );
            const retryImages = rawRetryImages.map((image) => (image.storageKey && nodeIdByStorageKey.has(image.storageKey) ? { ...image, id: nodeIdByStorageKey.get(image.storageKey)! } : image));

            setRunningNodeId(node.id);
            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, generationStartedAt: Date.now(), errorDetails: undefined } } : item)));
            const controller = startGenerationRequest(node.id, sourceNode.id, node.id);

            try {
                if (node.type === CanvasNodeType.Text) {
                    if (!context) return;
                    let streamed = "";
                    const answer = await requestImageQuestion(
                        generationConfig,
                        buildNodeResponseMessages({ ...context, prompt: withImageReferenceLabels(prompt, retryImages) }),
                        (text) => {
                            streamed = text;
                            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: text, status: NODE_STATUS_LOADING, generationStartedAt: Date.now() } } : item)));
                        },
                        { signal: controller.signal },
                    );
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: answer || streamed, prompt, status: NODE_STATUS_SUCCESS } } : item)));
                    return;
                }
                if (node.type === CanvasNodeType.Video) {
                    const retryVideoResult = await requestVideoGeneration(generationConfig, isLocalComfyVideo(generationConfig) ? prompt : withImageReferenceLabels(prompt, retryImages), retryImages, context?.referenceVideos || [], context?.referenceAudios || [], videoGenerationOptions(controller, node.id));
                    const video = await storeGeneratedVideo(retryVideoResult);
                    const videoSize = fitNodeSize(video.width || node.width, video.height || node.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === node.id
                                ? {
                                      ...item,
                                      width: videoSize.width,
                                      height: videoSize.height,
                                      position: { x: item.position.x + item.width / 2 - videoSize.width / 2, y: item.position.y + item.height / 2 - videoSize.height / 2 },
                                      metadata: {
                                          ...item.metadata,
                                          ...videoMetadata(video),
                                          // 重试出的是一条新片子：生成日期按本次刷新（与图片重试一致），
                                          // 耗时从重试落 loading 那刻算起（上面刚写过 generationStartedAt）。
                                          generationDurationMs: Date.now() - (item.metadata?.generationStartedAt || Date.now()),
                                          prompt,
                                          model: generationConfig.model,
                                          size: generationConfig.size,
                                          seconds: generationConfig.videoSeconds,
                                          vquality: generationConfig.vquality,
                                          generateAudio: generationConfig.videoGenerateAudio,
                                          watermark: generationConfig.videoWatermark,
                                          // 重试出的是新片子：诊断按本次的重算结果覆盖（换引擎时这会清空）
                                          engineNote: retryVideoResult.engineNote || "",
                                      },
                                  }
                                : item,
                        ),
                    );
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, prompt, { signal: controller.signal }), generationConfig.audioFormat);
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, ...audioMetadata(audio), prompt, ...buildAudioGenerationMetadata(generationConfig) } } : item)));
                    return;
                }

                // 「图已生成、字节没取回」的失败节点存着上游直链：先按原链再取一次 —— 出图那笔账已经结了，
                // 而这一跳失败多半是瞬时的，不该为此再花一次出图费。取不到（直链已过期）才重新生成。
                const savedPendingImageUrl = savedImageMetadata?.pendingImageUrl?.trim();
                // 重新生成必须包成闭包**惰性**调用；先 await 再取值的话，原链已经取到也会再出一次图。
                const requestOnce = () =>
                    useReferenceImages
                        ? requestEdit(generationConfig, prompt, retryImages, undefined, generationTaskOptions(controller, node.id)).then((items) => items[0])
                        : requestGeneration(generationConfig, prompt, generationTaskOptions(controller, node.id)).then((items) => items[0]);
                const recovered = savedPendingImageUrl ? await recoverGeneratedImage(savedPendingImageUrl, { signal: controller.signal, persistCanvasId: projectId }) : null;
                const image = recovered ?? (await requestOnce());
                const uploadedImage = await (image.serverPersisted ? storeServerImage(image.serverPersisted) : uploadImage(image.dataUrl, { compress: false }));
                prefetchOriginalImage(uploadedImage.url);
                const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                const generationMetadata = savedImageMetadata?.generationType
                    ? {
                          generationType: savedImageMetadata.generationType,
                          model: generationConfig.model,
                          size: generationConfig.size,
                          quality: generationConfig.quality,
                          ...(generationConfig.background ? { background: generationConfig.background } : {}),
                          count: savedImageMetadata.count || 1,
                          references: savedImageMetadata.references,
                          // 重试出的是一张新图，生成日期按本次刷新（与 buildImageGenerationMetadata 的行为一致）。
                          createdAt: new Date().toISOString(),
                      }
                    : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                setNodes((prev) =>
                    prev.map((item) => {
                        if (item.id !== node.id) return item;
                        // 重试永远只写这一张节点自己的 content（批量已拆成真节点，没有 images[] 概念）。
                        // error 节点重试：内容落上后尺寸按图适配（保持居中）；已有内容的节点替换时尺寸不动，除非它被自由缩放过。
                        const hasContent = Boolean(item.metadata?.content);
                        const imageSize = hasContent && !item.metadata?.freeResize
                            ? { width: item.width, height: item.height }
                            : fitNodeSize(uploadedImage.width || imageConfig.width, uploadedImage.height || imageConfig.height, imageConfig.width, imageConfig.height);
                        const center = { x: item.position.x + item.width / 2, y: item.position.y + item.height / 2 };
                        return {
                            ...item,
                            type: CanvasNodeType.Image,
                            ...(!hasContent ? { width: imageSize.width, height: imageSize.height, position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 } } : {}),
                            metadata: {
                                ...item.metadata,
                                ...imageMetadata(uploadedImage),
                                prompt,
                                ...generationMetadata,
                                pendingImageUrl: undefined,
                            },
                        };
                    }),
                );
                emitCanvasEvent("agent:node-image-ready", { nodeId: node.id, url: uploadedImage.url, width: uploadedImage.width, height: uploadedImage.height, mimeType: uploadedImage.mimeType, title: node.title });
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                const pendingImageUrl = error instanceof ImageDownloadError ? error.imageUrl : undefined;
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: item.metadata?.content ? undefined : errorDetails, pendingImageUrl: item.metadata?.content ? undefined : pendingImageUrl } } : item)));
            } finally {
                finishGenerationRequest(node.id, controller);
                setRunningNodeId(null);
            }
        },
        [buildResolvedImageReference, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, prependReferenceImage, startGenerationRequest, t],
    );

    const generateImageFromTextNode = useCallback(
        (node: CanvasNodeData) => {
            const prompt = (node.metadata?.content || node.metadata?.prompt || "").trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.emptyTextImage"));
                return;
            }
            const sourceNode = nodesRef.current.find((item) => item.id === node.id);
            if (!sourceNode) return;
            const nodeSize = getNodeSpec(CanvasNodeType.Config);
            const configNode = createCanvasNode(
                CanvasNodeType.Config,
                {
                    x: sourceNode.position.x + sourceNode.width + 96 + nodeSize.width / 2,
                    y: sourceNode.position.y + sourceNode.height / 2,
                },
                {
                    prompt: "",
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    size: effectiveConfig.size,
                    count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                },
            );
            const connection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: configNode.id };
            const nextNodes = nodesRef.current.map((item) => (item.id === sourceNode.id ? { ...item, metadata: { ...item.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS } } : item)).concat(configNode);
            const nextConnections = [...connectionsRef.current, connection];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, t],
    );

    const insertAssistantImage = useCallback(
        async (image: CanvasAssistantImage) => {
            // ⚠️ storageKey 才是权威来源：历史资产可能只留了 storageKey、dataUrl 是空串
            //（见 saveNodeAsset 里那段注释）。此时必须现从 storageKey 解出可用 URL，
            // 否则 url 为空串 → 节点渲染成"只有提示词没有图"。
            const storedImage = image.storageKey
                ? { url: image.dataUrl || (await resolveImageUrl(image.storageKey)), storageKey: image.storageKey, width: 1, height: 1, bytes: 0, mimeType: "image/png" }
                : await uploadImage(image.dataUrl, { compress: false });
            const meta = storedImage.width === 1 && storedImage.height === 1 ? await readImageMeta(storedImage.url) : storedImage;
            const config = fitNodeSize(meta.width, meta.height);
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const node: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: image.prompt.slice(0, 32) || "Generated Image",
                position: { x: center.x - config.width / 2, y: center.y - config.height / 2 },
                width: config.width,
                height: config.height,
                metadata: { ...imageMetadata({ ...storedImage, width: meta.width, height: meta.height }), prompt: image.prompt },
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setDialogNodeId(id);
        },
        [screenToCanvas, size.height, size.width],
    );

    const insertAssistantText = useCallback(
        (text: string, title?: string) => {
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const node = {
                ...createCanvasNode(CanvasNodeType.Text, center, { content: text, status: NODE_STATUS_SUCCESS }),
                title: title || text.slice(0, 32) || "Assistant Text",
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
        },
        [screenToCanvas, size.height, size.width],
    );

    const handleAssetInsert = useCallback(
        (payload: InsertAssetPayload) => {
            const target = assetPickerTargetRef.current;
            assetPickerTargetRef.current = null;
            if (target?.kind === "batchRow") {
                const imgUrl = payload.kind === "image" || payload.kind === "character" ? payload.dataUrl : undefined;
                const imgStorageKey = payload.kind === "image" || payload.kind === "character" ? payload.storageKey : undefined;
                if (imgUrl) {
                    setNodes((prev) =>
                        prev.map((n) => {
                            if (n.id !== target.nodeId) return n;
                            const rows = (n.metadata?.batchRows || []).map((r) =>
                                r.id === target.rowId
                                    ? { ...r, referenceImageUrl: imgUrl, referenceStorageKey: imgStorageKey }
                                    : r,
                            );
                            return { ...n, metadata: { ...n.metadata, batchRows: rows } };
                        }),
                    );
                }
                setAssetPickerOpen(false);
                return;
            }
            if (target?.kind === "characterSlot") {
                const imgUrl = payload.kind === "image" || payload.kind === "character" ? payload.dataUrl : undefined;
                const imgStorageKey = payload.kind === "image" || payload.kind === "character" ? payload.storageKey : undefined;
                if (imgUrl) {
                    setNodes((prev) =>
                        prev.map((n) => {
                            if (n.id !== target.nodeId) return n;
                            const prof = n.metadata?.characterProfile || { roleType: "character" as const, name: n.title || "主体角色", appearance: "", images: [] };
                            const nextImgs = [...(prof.images || [])];
                            nextImgs[target.slotIdx] = {
                                id: `char-img-${nanoid(6)}`,
                                label: payload.title || `定妆 ${target.slotIdx + 1}`,
                                url: imgUrl,
                                storageKey: imgStorageKey,
                            };
                            const compactImgs = nextImgs.filter(Boolean);
                            return {
                                ...n,
                                metadata: {
                                    ...n.metadata,
                                    characterProfile: { ...prof, images: compactImgs },
                                    content: compactImgs[0]?.url || imgUrl,
                                    storageKey: compactImgs[0]?.storageKey,
                                },
                            };
                        }),
                    );
                }
                setAssetPickerOpen(false);
                return;
            }

            if (payload.kind === "character") {
                const center = screenToCanvas(
                    (containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2,
                    (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2,
                );
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.CharacterCard];
                const pos = findNonOverlappingCenter(center, spec, nodesRef.current);
                const charNode = createCanvasNode(CanvasNodeType.CharacterCard, pos, {
                    characterProfile: payload.profile,
                    content: payload.dataUrl || "",
                    storageKey: payload.storageKey,
                });
                charNode.title = payload.title || payload.profile.name || spec.title;
                setNodes((prev) => [...prev, charNode]);
                setSelectedNodeIds(new Set([charNode.id]));
                setAssetPickerOpen(false);
                return;
            }
            if (payload.kind === "text") {
                insertAssistantText(payload.content, payload.title);
            } else if (payload.kind === "video") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const nextSize = fitNodeSize(payload.width || spec.width, payload.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                setNodes((prev) => [
                    ...prev,
                    {
                        id,
                        type: CanvasNodeType.Video,
                        title: payload.title,
                        position: { x: center.x - nextSize.width / 2, y: center.y - nextSize.height / 2 },
                        width: nextSize.width,
                        height: nextSize.height,
                        metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: payload.width, naturalHeight: payload.height },
                    },
                ]);
                setSelectedNodeIds(new Set([id]));
            } else {
                insertAssistantImage({ id: `asset-${Date.now()}`, prompt: payload.title, dataUrl: payload.dataUrl, storageKey: payload.storageKey });
            }
            setAssetPickerOpen(false);
        },
        [insertAssistantImage, insertAssistantText, screenToCanvas, size.height, size.width],
    );

    // Memoize every callback and render function passed to CanvasNode.
    // CanvasNode uses React.memo, but new prop references would invalidate it on every render and rerender every node
    // during click, hover, or viewport changes, which is especially expensive for Markdown. These useCallback values
    // and their memoized map/handler dependencies remain stable during interaction, so unchanged nodes do not rerender.
    const handleNodeHoverStart = useCallback((nodeId: string) => {
        if (nodeDraggingRef.current) return;
        setHoveredNodeId(nodeId);
    }, []);
    const handleNodeHoverEnd = useCallback((nodeId: string) => {
        setHoveredNodeId((current) => (current === nodeId ? null : current));
    }, []);
    const handleNodeViewImage = useCallback((node: CanvasNodeData, imageId?: string) => {
        setPreviewNodeId(node.id);
        setPreviewImageId(imageId || null);
    }, []);
    // 侧栏只给节点 id：必须一并清掉 imageId，否则会残留上一个批次图的 id，
    // 与该节点对不上（findGalleryIndex 返回 -1）导致预览打不开。
    const handlePreviewNode = useCallback((nodeId: string) => {
        setPreviewNodeId(nodeId);
        setPreviewImageId(null);
    }, []);
    const handleNodeRetry = useCallback((node: CanvasNodeData) => void handleRetryNode(node), [handleRetryNode]);
    const handleNodeContextMenu = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.preventDefault();
        event.stopPropagation();
        setContextMenu({ type: "node", x: event.clientX, y: event.clientY, nodeId });
    }, []);

    const isLodInteractiveHit = useCallback(
        (clientX: number, clientY: number) => {
            if (!lodRenderNodesRef.current && !lodRenderConnectionsRef.current) return false;
            const world = screenToCanvas(clientX, clientY);
            if (lodRenderNodesRef.current && spatialIndexRef.current.hitTestPoint(world.x, world.y, selectedNodeIdsRef.current)) {
                return true;
            }
            if (lodRenderConnectionsRef.current) {
                const hitRadius = 10 / Math.max(viewportRef.current.k, 0.05);
                if (hitTestConnectionAt(world.x, world.y, connectionsRef.current, nodeByIdRef.current, hitRadius)) {
                    return true;
                }
            }
            return false;
        },
        [screenToCanvas],
    );

    const handleLodPointerDown = useCallback(
        (event: React.PointerEvent<HTMLDivElement>) => {
            const world = screenToCanvas(event.clientX, event.clientY);
            if (lodRenderNodesRef.current) {
                const hitNode = spatialIndexRef.current.hitTestPoint(world.x, world.y, selectedNodeIdsRef.current);
                if (hitNode) {
                    handleNodeSelectCapture(event as unknown as ReactMouseEvent, hitNode.id);
                    handleNodeMouseDown(event as unknown as ReactMouseEvent, hitNode.id);
                    return true;
                }
            }
            if (lodRenderConnectionsRef.current) {
                const hitRadius = 10 / Math.max(viewportRef.current.k, 0.05);
                const hitConn = hitTestConnectionAt(world.x, world.y, connectionsRef.current, nodeByIdRef.current, hitRadius);
                if (hitConn) {
                    handleConnectionSelect(hitConn.id);
                    return true;
                }
            }
            return false;
        },
        [handleConnectionSelect, handleNodeMouseDown, handleNodeSelectCapture, screenToCanvas],
    );

    const handleLodDoubleClick = useCallback(
        (event: ReactMouseEvent<HTMLDivElement>) => {
            if (!lodRenderNodesRef.current) return;
            const world = screenToCanvas(event.clientX, event.clientY);
            const hitNode = spatialIndexRef.current.hitTestPoint(world.x, world.y, selectedNodeIdsRef.current);
            if (!hitNode) return;
            if (hitNode.type === CanvasNodeType.Image && hitNode.metadata?.content && !hitNode.metadata?.uploading) {
                handleNodeViewImage(hitNode);
                return;
            }
            focusNode(hitNode.id);
        },
        [focusNode, handleNodeViewImage, screenToCanvas],
    );

    const handleCanvasContextMenu = useCallback(
        (event: ReactMouseEvent<HTMLDivElement>) => {
            if (lodRenderNodesRef.current || lodRenderConnectionsRef.current) {
                const world = screenToCanvas(event.clientX, event.clientY);
                if (lodRenderNodesRef.current) {
                    const hitNode = spatialIndexRef.current.hitTestPoint(world.x, world.y, selectedNodeIdsRef.current);
                    if (hitNode) {
                        setContextMenu({ type: "node", x: event.clientX, y: event.clientY, nodeId: hitNode.id });
                        return;
                    }
                }
                if (lodRenderConnectionsRef.current) {
                    const hitRadius = 10 / Math.max(viewportRef.current.k, 0.05);
                    const hitConn = hitTestConnectionAt(world.x, world.y, connectionsRef.current, nodeByIdRef.current, hitRadius);
                    if (hitConn) {
                        setSelectedConnectionId(hitConn.id);
                        setSelectedNodeIds(new Set());
                        setContextMenu({ type: "connection", x: event.clientX, y: event.clientY, connectionId: hitConn.id });
                        return;
                    }
                }
            }
            setContextMenu(null);
            setNodeCreatePosition(screenToCanvas(event.clientX, event.clientY));
        },
        [screenToCanvas],
    );

    const renderNodePanel = useCallback(
        (panelNode: CanvasNodeData) =>
            getNodeDefinition(panelNode.type)?.Panel ? (
                renderPluginPanel(panelNode)
            ) : panelNode.type === CanvasNodeType.Config ? (
                <CanvasConfigComposer
                    value={panelNode.metadata?.composerContent ?? panelNode.metadata?.prompt ?? ""}
                    inputs={configInputsById.get(panelNode.id) || []}
                    onChange={(composerContent) => handleConfigNodeChange(panelNode.id, { composerContent })}
                    onClose={() => setDialogNodeId(null)}
                />
            ) : (
                <CanvasNodePromptPanel
                    node={panelNode}
                    isRunning={runningNodeId === panelNode.id}
                    mentionReferences={mentionReferencesByNodeId.get(panelNode.id) || EMPTY_REFERENCES}
                    referenceVideoSeconds={panelNode.id === dialogNodeId ? panelReferenceVideoSeconds : 0}
                    onPromptChange={handleNodePromptChange}
                    onConfigChange={handleConfigNodeChange}
                    onGenerate={handleGenerateNode}
                    onStop={confirmStopGeneration}
                    modeOverride={panelNode.metadata?.reverseSourceNodeId ? "reverse" : panelNode.metadata?.reverseResult ? "reverseResult" : getNodeDefinition(panelNode.type)?.useBuiltinPanel?.mode}
                    onImageSettingsOpenChange={(open) => {
                        setNodeImageSettingsOpen(open);
                        if (open) setToolbarNodeId(null);
                    }}
                />
            ),
        [configInputsById, confirmStopGeneration, dialogNodeId, handleConfigNodeChange, handleGenerateNode, handleNodePromptChange, mentionReferencesByNodeId, panelReferenceVideoSeconds, renderPluginPanel, runningNodeId],
    );

    const saveCharacterNodeToAssets = useCallback(
        (node: CanvasNodeData) => {
            const prof = node.metadata?.characterProfile;
            if (!prof) return;
            const cover = prof.images?.[0]?.url || "";
            const storageKey = prof.images?.[0]?.storageKey;
            if (cover) {
                addAsset({
                    kind: "image",
                    title: prof.name || node.title || "主体角色",
                    coverUrl: cover,
                    tags: ["character-card", prof.roleType],
                    source: "Canvas",
                    data: {
                        dataUrl: cover,
                        storageKey,
                        width: 512,
                        height: 512,
                        bytes: 0,
                        mimeType: "image/png",
                    },
                    metadata: { source: "canvas", nodeId: node.id, characterProfile: prof },
                });
            } else {
                addAsset({
                    kind: "text",
                    title: prof.name || node.title || "主体角色",
                    coverUrl: "",
                    tags: ["character-card", prof.roleType],
                    source: "Canvas",
                    data: { content: prof.appearance || prof.name || "主体角色设定" },
                    metadata: { source: "canvas", nodeId: node.id, characterProfile: prof },
                });
            }
            message.success("已保存到「我的资产 · 角色主体」");
        },
        [addAsset, message],
    );

    const renderNodeContentPanel = useCallback(
        (contentNode: CanvasNodeData) => {
            if (contentNode.type === CanvasNodeType.BatchTable) {
                return (
                    <BatchTableNodeContent
                        node={contentNode}
                        config={effectiveConfig}
                        onMissingConfig={() => openConfigDialog(true)}
                        onConfigChange={handleConfigNodeChange}
                        onPickRowImage={(nodeId, rowId) => {
                            assetPickerTargetRef.current = { kind: "batchRow", nodeId, rowId };
                            setAssetPickerOpen(true);
                        }}
                        onPreviewImages={(items, current) => {
                            if (items.length) setCustomPreview({ items, current });
                        }}
                        onRunRows={(nodeId, rowIds, overrides, signal) => {
                            const baseCfg = buildGenerationConfig(effectiveConfig, contentNode, "image");
                            const cfg = {
                                ...baseCfg,
                                ...(overrides?.model ? { model: overrides.model, imageModel: overrides.model } : {}),
                                ...(overrides?.resolution ? { resolution: overrides.resolution } : {}),
                                ...(overrides?.size ? { size: overrides.size } : {}),
                            };
                            if (!isAiConfigReady(cfg, cfg.model)) {
                                openConfigDialog(true);
                                return;
                            }
                            void runBatchTableGeneration({
                                batchNodeId: nodeId,
                                rowIds,
                                nodesSnapshot: nodesRef.current,
                                connectionsSnapshot: connectionsRef.current,
                                generationConfig: cfg,
                                signal,
                                setNodes,
                                setConnections,
                            });
                        }}
                        onFocusNode={(targetId) => focusNode(targetId)}
                    />
                );
            }
            if (contentNode.type === CanvasNodeType.CharacterCard) {
                return (
                    <CharacterCardNodeContent
                        node={contentNode}
                        config={effectiveConfig}
                        onMissingConfig={() => openConfigDialog(true)}
                        onConfigChange={handleConfigNodeChange}
                        onTitleChange={handleNodeTitleChange}
                        onPickImageSlot={(nodeId, slotIdx) => {
                            assetPickerTargetRef.current = { kind: "characterSlot", nodeId, slotIdx };
                            setAssetPickerOpen(true);
                        }}
                        onPreviewImages={(items, current) => {
                            if (items.length) setCustomPreview({ items, current });
                        }}
                    />
                );
            }
            if (contentNode.type === CanvasNodeType.Storyboard) {
                const characterNodes = nodes.filter((item) => item.type === CanvasNodeType.CharacterCard);
                return (
                    <StoryboardNodeContent
                        node={contentNode}
                        config={effectiveConfig}
                        characterNodes={characterNodes}
                        onMissingConfig={() => openConfigDialog(true)}
                        onConfigChange={handleConfigNodeChange}
                        onPreviewImages={(items, current) => {
                            if (items.length) setCustomPreview({ items, current });
                        }}
                        onRunFrames={(nodeId, rowIds, overrides, signal) => {
                            const baseCfg = buildGenerationConfig(effectiveConfig, contentNode, "image");
                            const cfg = {
                                ...baseCfg,
                                ...(overrides?.model ? { model: overrides.model, imageModel: overrides.model } : {}),
                                ...(overrides?.resolution ? { resolution: overrides.resolution } : {}),
                                ...(overrides?.size ? { size: overrides.size } : {}),
                            };
                            if (!isAiConfigReady(cfg, cfg.model)) {
                                openConfigDialog(true);
                                return;
                            }
                            void runStoryboardFrameGeneration({
                                storyboardNodeId: nodeId,
                                rowIds,
                                nodesSnapshot: nodesRef.current,
                                connectionsSnapshot: connectionsRef.current,
                                generationConfig: cfg,
                                signal,
                                setNodes,
                                setConnections,
                            });
                        }}
                        onRunVideos={(nodeId, rowIds, overrides, signal) => {
                            const baseCfg = buildGenerationConfig(effectiveConfig, contentNode, "video");
                            const cfg = {
                                ...baseCfg,
                                ...(overrides?.model ? { model: overrides.model, videoModel: overrides.model } : {}),
                                ...(overrides?.vquality ? { vquality: overrides.vquality } : {}),
                                ...(overrides?.size ? { size: overrides.size } : {}),
                                videoRefMode: overrides?.videoRefMode || "fl",
                                ...(overrides?.videoSeed != null ? { videoSeed: overrides.videoSeed } : {}),
                                ...(typeof overrides?.videoMartialArts === "boolean" ? { videoMartialArts: String(overrides.videoMartialArts) } : {}),
                                ...(overrides?.videoMotionSpeed != null ? { videoMotionSpeed: overrides.videoMotionSpeed } : {}),
                            };
                            if (!isAiConfigReady(cfg, cfg.videoModel || cfg.model)) {
                                openConfigDialog(true);
                                return;
                            }
                            void runStoryboardVideoGeneration({
                                storyboardNodeId: nodeId,
                                rowIds,
                                nodesSnapshot: nodesRef.current,
                                generationConfig: cfg,
                                signal,
                                setNodes,
                                setConnections,
                            });
                        }}
                        onOpenShortFilm={(sbNodeId) => {
                            setComposeStoryboardNodeId(sbNodeId);
                        }}
                        onFocusNode={(targetId) => focusNode(targetId)}
                    />
                );
            }
            return (
                <CanvasConfigNodePanel
                    node={contentNode}
                    isRunning={runningNodeId === contentNode.id}
                    inputSummary={getInputSummary(configInputsById.get(contentNode.id) || [])}
                    onConfigChange={handleConfigNodeChange}
                    onComposerToggle={() => setDialogNodeId((current) => (current === contentNode.id ? null : contentNode.id))}
                    onStop={confirmStopGeneration}
                    onGenerate={(nodeId) => {
                        const target = nodesRef.current.find((item) => item.id === nodeId);
                        void handleGenerateNode(nodeId, target?.metadata?.generationMode || "image", target?.metadata?.composerContent ?? target?.metadata?.prompt ?? "");
                    }}
                />
            );
        },
        [configInputsById, confirmStopGeneration, effectiveConfig, focusNode, handleConfigNodeChange, handleGenerateNode, handleNodeTitleChange, isAiConfigReady, nodes, openConfigDialog, runningNodeId, saveCharacterNodeToAssets],
    );

    if (!projectLoaded) return <CanvasRefreshShell />;

    return (
        <main className="flex h-full min-h-0 overflow-hidden" style={{ background: theme.canvas.background, color: theme.node.text }}>
            {sidePanelMounted ? (
                <Suspense fallback={null}>
                    <CanvasSidePanel nodes={nodes} selectedNodeIds={selectedNodeIds} onFocusNode={focusNode} onPreviewNode={handlePreviewNode} onInsertAsset={handleAssetInsert} onShortFilmSelect={(ids) => { setSelectedNodeIds(new Set(ids)); setShortFilmOpen(true); }} />
                </Suspense>
            ) : null}
            <section className="relative min-w-0 flex-1 overflow-hidden">
                <CanvasTopBar
                    title={currentProject?.title || t("canvas.projectPage.untitledCanvas")}
                    titleDraft={titleDraft}
                    isTitleEditing={titleEditing}
                    onTitleDraftChange={setTitleDraft}
                    onStartTitleEditing={startTitleEditing}
                    onFinishTitleEditing={finishTitleEditing}
                    onCancelTitleEditing={() => setTitleEditing(false)}
                    onHome={() => navigate(/(^|\.)rasgoai\.top$/i.test(window.location.hostname) ? "/create" : "/")}
                    onOpenPlugins={() => setPluginManagerOpen(true)}
                    agentOpen={agentPanelOpen}
                    compactAgentStatus={{ connected: localAgentConnected, enabled: localAgentEnabled, activity: localAgentActivity }}
                    onToggleAgent={toggleAgentPanel}
                    onOpenTemplates={() => {
                        setTemplateChainDraft(null);
                        setTemplateModalOpen(true);
                    }}
                    saveStatus={projectSaveStatus}
                />

                <InfiniteCanvas
                    ref={canvasHandleRef}
                    containerRef={containerRef}
                    viewport={viewport}
                    viewportChannel={viewportChannel}
                    viewportSize={size}
                    tool={canvasTool}
                    backgroundMode={backgroundMode}
                    onViewportFrame={handleViewportFrame}
                    onViewportChange={handleViewportChange}
                    isLodInteractiveHit={isLodInteractiveHit}
                    onLodPointerDown={handleLodPointerDown}
                    onLodDoubleClick={handleLodDoubleClick}
                    onCanvasMouseDown={handleCanvasMouseDown}
                    onCanvasDeselect={deselectCanvas}
                    onCanvasContextMenu={handleCanvasContextMenu}
                    onDrop={handleDrop}
                    lodLayer={
                        <CanvasLodLayer
                            channel={viewportChannel}
                            viewportSize={size}
                            nodes={nodes}
                            connections={connections}
                            nodeById={nodeById}
                            spatialIndex={spatialIndex}
                            selectedNodeIds={selectedNodeIds}
                            relatedNodeIds={relatedHighlight.nodeIds}
                            relatedConnectionIds={relatedHighlight.connectionIds}
                            selectedConnectionId={selectedConnectionId}
                            activeNodeId={activeNodeId}
                            dragPreviewRef={dragPreviewRef}
                            renderNodesRef={lodRenderNodesRef}
                            renderConnectionsRef={lodRenderConnectionsRef}
                            redrawFnRef={lodRedrawRef}
                        />
                    }
                >
                    <svg className="absolute left-0 top-0 h-px w-px overflow-visible" style={{ pointerEvents: "none", zIndex: 0 }}>
                        {!useCanvasConnections
                            ? visibleConnections.map(({ connection, from, to }) => (
                                  <ConnectionPath
                                      key={connection.id}
                                      connection={connection}
                                      from={from}
                                      to={to}
                                      active={selectedConnectionId === connection.id || relatedHighlight.connectionIds.has(connection.id)}
                                      onSelect={handleConnectionSelect}
                                      onContextMenu={handleConnectionContextMenu}
                                  />
                              ))
                            : null}
                        {connectingParams ? <ActiveConnectionPath node={nodeById.get(connectingParams.nodeId)} handle={connectingParams} mouseWorld={mouseWorld} target={connectionTargetNodeId ? nodeById.get(connectionTargetNodeId) : undefined} /> : null}
                    </svg>

                    <div ref={domNodesLayerRef}>
                    {visibleNodes.map((node) => {
                        const needsLiveScale = Boolean(node.metadata?.marked) || !isBuiltinType(node.type);
                        return (
                        <CanvasNode
                            key={node.id}
                            data={node}
                            scale={needsLiveScale ? viewport.k : 1}
                            scaleRef={viewportScaleRef}
                            isSelected={selectedNodeIds.has(node.id)}
                            isRelated={relatedHighlight.nodeIds.has(node.id)}
                            isFocusRelated={activeNodeId === node.id}
                            isConnectionTarget={connectionTargetNodeId === node.id}
                            isConnecting={Boolean(connectingParams)}
                            showPanel={false}
                            groupChildCount={groupChildCountById.get(node.id) || 0}
                            isGroupDropTarget={dropTargetGroupId === node.id}
                            showImageInfo={showImageInfo}
                            mentionReferences={mentionReferencesByNodeId.get(node.id) || EMPTY_REFERENCES}
                            pluginHost={pluginHost}
                            registryVersion={nodeRegistryVersion}
                            renderPanel={undefined}
                            renderNodeContent={
                                node.type === CanvasNodeType.Config ||
                                node.type === CanvasNodeType.BatchTable ||
                                node.type === CanvasNodeType.CharacterCard ||
                                node.type === CanvasNodeType.Storyboard
                                    ? renderNodeContentPanel
                                    : undefined
                            }
                            onMouseDown={handleNodeMouseDown}
                            onSelectCapture={handleNodeSelectCapture}
                            onHoverStart={handleNodeHoverStart}
                            onHoverEnd={handleNodeHoverEnd}
                            onConnectStart={handleConnectStart}
                            onResizeStart={handleNodeResizeStart}
                            onResize={handleNodeResize}
                            onResizeEnd={handleNodeResizeEnd}
                            onContentChange={handleNodeContentChange}
                            onTitleChange={handleNodeTitleChange}
                            onRetry={handleNodeRetry}
                            onGenerateImage={generateImageFromTextNode}
                            onViewImage={handleNodeViewImage}
                            onEditSvg={handleNodeEditSvg}
                            onContextMenu={handleNodeContextMenu}
                            onStartTiming={handleStartTiming}
                            onVideoNaturalSize={handleVideoNaturalSize}
                        />
                        );
                    })}
                    </div>

                    {selectionBox ? (
                        <svg
                            className="pointer-events-none absolute z-[100] overflow-visible"
                            style={{
                                left: Math.min(selectionBox.startWorldX, selectionBox.currentWorldX),
                                top: Math.min(selectionBox.startWorldY, selectionBox.currentWorldY),
                                width: Math.abs(selectionBox.currentWorldX - selectionBox.startWorldX),
                                height: Math.abs(selectionBox.currentWorldY - selectionBox.startWorldY),
                            }}
                        >
                            <rect width="100%" height="100%" fill={theme.canvas.selectionFill} stroke={theme.canvas.selectionStroke} strokeOpacity={0.55} strokeWidth={1 / viewport.k} strokeDasharray={`${6 / viewport.k} ${4 / viewport.k}`} />
                        </svg>
                    ) : null}
                </InfiniteCanvas>

                <CanvasNodePanelOverlay
                    node={(() => {
                        if (!dialogNodeId || isNodeDragging || isNodeResizing || selectionBox) return null;
                        const target = nodeById.get(dialogNodeId);
                        if (!target || target.type === CanvasNodeType.Group || getNodeDefinition(target.type)?.hidePanel) return null;
                        return target;
                    })()}
                    viewport={viewport}
                    viewportChannel={viewportChannel}
                    viewportSize={size}
                    renderPanel={renderNodePanel}
                />

                {pendingConnectionCreate ? (
                    <ConnectionCreateMenu
                        pending={pendingConnectionCreate}
                        viewport={viewport}
                        viewportChannel={viewportChannel}
                        viewportSize={size}
                        onCreate={(type) => createConnectedNode(type, pendingConnectionCreate)}
                        onClose={cancelPendingConnectionCreate}
                    />
                ) : null}
                {nodeCreatePosition ? (
                    <NodeCreateMenu
                        position={nodeCreatePosition}
                        viewport={viewport}
                        viewportChannel={viewportChannel}
                        viewportSize={size}
                        onCreate={(type) => {
                            createNode(type, nodeCreatePosition);
                            setNodeCreatePosition(null);
                        }}
                        onClose={() => setNodeCreatePosition(null)}
                    />
                ) : null}

                <CanvasNodeHoverToolbar
                    node={isNodeDragging || isNodeResizing || nodeImageSettingsOpen ? null : toolbarNode}
                    viewport={viewport}
                    viewportChannel={viewportChannel}
                    extraTools={toolbarNode ? buildNodeToolbarItems(toolbarNode) : undefined}
                    hasParentImage={Boolean(
                        toolbarNode &&
                            toolbarNode.type === CanvasNodeType.Image &&
                            connections.some((c) => c.toNodeId === toolbarNode.id && nodeById.get(c.fromNodeId)?.type === CanvasNodeType.Image),
                    )}
                    onKeep={keepNodeToolbar}
                    onLeave={hideNodeToolbar}
                    onInfo={(node) => setInfoNodeId(node.id)}
                    onToggleMark={(node) => toggleNodeMark(node.id)}
                    onDecreaseFont={(node) => handleFontSizeChange(node.id, Math.max(10, (node.metadata?.fontSize || 14) - 2))}
                    onIncreaseFont={(node) => handleFontSizeChange(node.id, Math.min(32, (node.metadata?.fontSize || 14) + 2))}
                    onToggleDialog={(node) => setDialogNodeId((current) => (current === node.id ? null : node.id))}
                    onGenerateImage={generateImageFromTextNode}
                    onUpload={(node) => handleUploadRequest(node.id)}
                    onDownload={downloadNodeImage}
                    onSaveAsset={(node) => {
                        if (node.type === CanvasNodeType.CharacterCard) {
                            void saveCharacterNodeToAssets(node);
                            return;
                        }
                        void saveNodeAsset(node);
                    }}
                    onMaskEdit={(node) => {
                        // 打开弹窗时把「当前生效模型」作为下拉初始值回显（节点记录 → 全局默认），
                        // 用户不改就用它；改了走 onModelChange 覆盖。
                        setMaskEditDialogModel(buildGenerationConfig(effectiveConfig, node, "image").model || "");
                        setMaskEditNodeId(node.id);
                    }}
                    onImageEdit={(node) => setImageEditorNodeId(node.id)}
                    onCrop={(node) => setCropNodeId(node.id)}
                    onSplit={(node) => setSplitNodeId(node.id)}
                    onUpscale={(node) => setUpscaleNodeId(node.id)}
                    onSuperResolve={(node) => setSuperResolveNodeId(node.id)}
                    onMatting={(node) => setMattingNodeId(node.id)}
                    onLayerSplit={(node) => setLayerSplitNodeId(node.id)}
                    onSvgLayering={(node) => setSvgEditorNodeId(node.id)}
                    onOutpaint={(node) => {
                        // 与遮罩编辑一致：打开弹窗时把「当前生效模型/质量/分辨率」作为初始值回显（节点记录 → 全局默认）。
                        const nodeConfig = buildGenerationConfig(effectiveConfig, node, "image");
                        setOutpaintDialogModel(nodeConfig.model || "");
                        setOutpaintDialogQuality(nodeConfig.quality || "auto");
                        setOutpaintDialogResolution(nodeConfig.resolution || "auto");
                        setOutpaintNodeId(node.id);
                    }}
                    onAngle={(node) => setAngleNodeId(node.id)}
                    onLighting={(node) => setLightingNodeId(node.id)}
                    onMaterial={(node) => setMaterialNodeId(node.id)}
                    onPanorama={(node) => setPanoramaNodeId(node.id)}
                    onPanoramaView={(node) => {
                        setPanoramaViewMode("sphere");
                        setPanoramaViewNodeId(node.id);
                    }}
                    onCaptureFrame={(node) => setCaptureFrameNodeId(node.id)}
                    onTrimVideo={(node) => setTrimVideoNodeId(node.id)}
                    onExtractAudio={(node) => setExtractAudioNodeId(node.id)}
                    onTrimAudio={(node) => setTrimAudioNodeId(node.id)}
                    onAnalyzeShots={(node) => setAnalyzeShotsNodeId(node.id)}
                    onCompare={(node) => setCompareNodeId(node.id)}
                    onCharacterWorkshop={(node) => setCharacterWorkshopNodeId(node.id)}
                    onViewImage={handleNodeViewImage}
                    onReversePrompt={createImageReversePromptNodes}
                    onRetry={(node) => void handleRetryNode(node)}
                    onToggleFreeResize={(node) => toggleNodeFreeResize(node.id)}
                    onDelete={(node) => deleteNodes(new Set([node.id]))}
                    onUngroup={(node) => ungroupNode(node.id)}
                />

                {/* 图片编辑器（Filerobot）：只在点「编辑图片」时动态加载编辑器本身。 */}
                {imageEditorNode ? (
                    <Suspense fallback={null}>
                        <CanvasImageEditorDialog
                            open
                            imageUrl={imageEditorNode.metadata?.content || ""}
                            imageName={imageEditorNode.title || t("assets.kinds.image")}
                            savedImageType={
                                imageEditorNode.metadata?.mimeType?.includes("jpeg") || imageEditorNode.metadata?.mimeType?.includes("jpg")
                                    ? "jpeg"
                                    : imageEditorNode.metadata?.mimeType?.includes("webp")
                                      ? "webp"
                                      : "png"
                            }
                            onClose={() => setImageEditorNodeId(null)}
                            onSaved={(dataUrl) => void applyEditedImage(imageEditorNode, dataUrl)}
                        />
                    </Suspense>
                ) : null}

                <CanvasMultiSelectBar
                    selectedCount={isNodeDragging || isNodeResizing ? 0 : selectedNodeIds.size}
                    canBatchWire={selectedNodeIds.size >= 2}
                    onAlign={(axis: CanvasAlignAxis) => {
                        const targetIds = new Set(selectedNodeIdsRef.current);
                        setNodes((prev) => alignNodes(prev, targetIds, axis));
                    }}
                    onDistribute={(axis: CanvasDistributeAxis) => {
                        const targetIds = new Set(selectedNodeIdsRef.current);
                        setNodes((prev) => distributeNodes(prev, targetIds, axis));
                    }}
                    onGroup={groupSelectedNodes}
                    onBatchWire={batchWireSelectedNodes}
                />

                <CanvasEmptyState
                    visible={nodes.length === 0}
                    onAddText={() => createNode(CanvasNodeType.Text)}
                    onAddImage={() => createNode(CanvasNodeType.Image)}
                    onAddVideo={() => createNode(CanvasNodeType.Video)}
                />

                <CanvasToolbar
                    selectedCount={selectedNodeIds.size}
                    canvasTool={canvasTool}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    backgroundMode={backgroundMode}
                    showImageInfo={showImageInfo}
                    onAddImage={() => createNode(CanvasNodeType.Image)}
                    onOpenDraw={() => setDrawDialogOpen(true)}
                    onAddVideo={() => createNode(CanvasNodeType.Video)}
                    onAddAudio={() => createNode(CanvasNodeType.Audio)}
                    onAddText={() => createNode(CanvasNodeType.Text)}
                    onAddConfig={() => createNode(CanvasNodeType.Config)}
                    onAddGroup={() => createNode(CanvasNodeType.Group)}
                    onAddBatchTable={() => createNode(CanvasNodeType.BatchTable)}
                    onAddCharacterCard={() => createNode(CanvasNodeType.CharacterCard)}
                    onAddStoryboard={() => createNode(CanvasNodeType.Storyboard)}
                    onAddExtensionNode={(type) => createNode(type)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    onUpload={() => handleUploadRequest()}
                    onDelete={() => deleteNodes(new Set(selectedNodeIds))}
                    onShortFilm={() => setShortFilmOpen(true)}
                    canShortFilm={canShortFilm}
                    onCanvasToolChange={setCanvasTool}
                    onBackgroundModeChange={setBackgroundMode}
                    onShowImageInfoChange={setShowImageInfo}
                />

                {isMiniMapOpen ? <Minimap nodes={nodes} viewport={viewport} viewportChannel={viewportChannel} viewportSize={size} onViewportChange={handleMinimapViewportChange} /> : null}

                <CanvasZoomControls
                    scale={viewport.k}
                    viewportChannel={viewportChannel}
                    onScaleChange={setZoomScale}
                    onReset={resetViewport}
                    fitScale={fitAllScale}
                    onFitAll={fitAllNodes}
                    isMiniMapOpen={isMiniMapOpen}
                    onToggleMiniMap={() => setIsMiniMapOpen((value) => !value)}
                />

                {contextMenu ? (
                    <CanvasNodeContextMenu
                        menu={contextMenu}
                        onClose={() => setContextMenu(null)}
                        canDisconnect={contextMenu.type === "node" ? connections.some((conn) => conn.fromNodeId === contextMenu.nodeId || conn.toNodeId === contextMenu.nodeId) : false}
                        onGroup={() => {
                            groupSelectedNodes();
                        }}
                        canGroup={selectedNodeIds.size >= 2}
                        canUngroup={(() => {
                            if (contextMenu.type !== "node") return false;
                            const target = nodeById.get(contextMenu.nodeId);
                            return target?.type === CanvasNodeType.Group && nodes.some((node) => node.metadata?.groupId === target.id);
                        })()}
                        onUngroup={() => {
                            if (contextMenu.type !== "node") return;
                            ungroupNode(contextMenu.nodeId);
                        }}
                        onDisconnect={() => {
                            if (contextMenu.type !== "node") return;
                            disconnectNode(contextMenu.nodeId);
                            setContextMenu(null);
                        }}
                        onSendToAgent={() => {
                            if (contextMenu.type !== "node") return;
                            const targetIds = selectedNodeIds.has(contextMenu.nodeId) ? Array.from(selectedNodeIds) : [contextMenu.nodeId];
                            const allRefs = buildCanvasResourceReferences(nodes);
                            const picked = allRefs.filter((ref) => targetIds.includes(ref.nodeId));
                            if (picked.length) {
                                const existing = useAgentStore.getState().pendingInsertReferences;
                                const existingIds = new Set(existing.map((item) => item.nodeId));
                                const merged = [...existing, ...picked.filter((item) => !existingIds.has(item.nodeId))];
                                useAgentStore.getState().setAgentState({ pendingInsertReferences: merged });
                            }
                            openAgentPanel();
                            setContextMenu(null);
                        }}
                        onDuplicate={() => {
                            if (contextMenu.type !== "node") return;
                            duplicateNode(contextMenu.nodeId);
                            setContextMenu(null);
                        }}
                        onDelete={() => {
                            if (contextMenu.type === "node") {
                                deleteNodes(new Set([contextMenu.nodeId]));
                            } else {
                                deleteConnection(contextMenu.connectionId);
                            }
                            setContextMenu(null);
                        }}
                        canSaveTemplate={(() => {
                            if (contextMenu.type !== "node") return false;
                            return buildChainDraftFromSelection(nodes, connections, selectedNodeIds) !== null;
                        })()}
                        onSaveTemplate={() => {
                            if (contextMenu.type !== "node") return;
                            const capture = buildChainDraftFromSelection(nodes, connections, selectedNodeIds);
                            if (!capture) return;
                            setTemplateChainDraft(capture.chain);
                            setTemplateModalOpen(true);
                            setContextMenu(null);
                        }}
                        onShortFilm={() => {
                            setShortFilmOpen(true);
                            setContextMenu(null);
                        }}
                        canShortFilm={canShortFilm}
                    />
                ) : null}

                <input ref={imageInputRef} type="file" multiple accept="image/*,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" className="hidden" onChange={handleImageInputChange} />

                <CanvasNodeInfoModal node={infoNode} open={Boolean(infoNode)} onClose={() => setInfoNodeId(null)} />

                <Suspense fallback={null}>
                    {templateModalOpen ? (
                        <TemplateModal
                            open={templateModalOpen}
                            onClose={() => setTemplateModalOpen(false)}
                            onSelect={handleApplyTemplate}
                            chainDraft={templateChainDraft}
                        />
                    ) : null}

                    {drawDialogOpen ? <CanvasNodeDrawDialog open={drawDialogOpen} onClose={() => setDrawDialogOpen(false)} onConfirm={(payload) => void createDrawingNode(payload)} /> : null}

                    {cropNode?.metadata?.content ? <CanvasNodeCropDialog dataUrl={cropNode.metadata.content} open={Boolean(cropNode)} onClose={() => setCropNodeId(null)} onConfirm={(crop) => void cropImageNode(cropNode!, crop)} /> : null}

                    {maskEditNode?.metadata?.content ? (
                        <CanvasNodeMaskEditDialog
                            dataUrl={maskEditNode.metadata.content}
                            open={Boolean(maskEditNode)}
                            onClose={() => setMaskEditNodeId(null)}
                            onConfirm={(payload) => void maskEditImageNode(maskEditNode!, payload)}
                            config={effectiveConfig}
                            model={maskEditDialogModel}
                            onModelChange={(model) => setMaskEditDialogModel(model)}
                            onMissingConfig={() => openConfigDialog(true)}
                        />
                    ) : null}

                    {splitNode?.metadata?.content ? <CanvasNodeSplitDialog dataUrl={splitNode.metadata.content} open={Boolean(splitNode)} onClose={() => setSplitNodeId(null)} onConfirm={(params) => void splitImageNode(splitNode!, params)} /> : null}

                    {upscaleNode?.metadata?.content ? (
                        <CanvasNodeUpscaleDialog dataUrl={upscaleNode.metadata.content} open={Boolean(upscaleNode)} onClose={() => setUpscaleNodeId(null)} onConfirm={(params) => void upscaleImageNode(upscaleNode!, params)} />
                    ) : null}

                    {outpaintNode?.metadata?.content ? (
                        <CanvasOutpaintDialog
                            dataUrl={outpaintNode.metadata.content}
                            open={Boolean(outpaintNode)}
                            onClose={() => setOutpaintNodeId(null)}
                            onConfirm={(params) => void outpaintImageNode(outpaintNode!, params)}
                            config={effectiveConfig}
                            model={outpaintDialogModel}
                            onModelChange={(model) => setOutpaintDialogModel(model)}
                            onMissingConfig={() => openConfigDialog(true)}
                            defaultQuality={outpaintDialogQuality}
                            defaultResolution={outpaintDialogResolution}
                        />
                    ) : null}

                    {superResolveNode?.metadata?.content ? (
                        <CanvasNodeSuperResolveDialog dataUrl={superResolveNode.metadata.content} open={Boolean(superResolveNode)} onClose={() => setSuperResolveNodeId(null)} onConfirm={(params) => superResolveImageNode(superResolveNode!, params)} />
                    ) : null}

                    {mattingNode?.metadata?.content ? (
                        <CanvasNodeMattingDialog dataUrl={mattingNode.metadata.content} open={Boolean(mattingNode)} onClose={() => setMattingNodeId(null)} onConfirm={(params) => mattingImageNode(mattingNode!, params)} />
                    ) : null}

                    {layerSplitNode?.metadata?.content ? (
                        <CanvasNodeLayerSplitDialog
                            dataUrl={layerSplitNode.metadata.content}
                            open={Boolean(layerSplitNode)}
                            config={effectiveConfig}
                            onMissingConfig={() => openConfigDialog(true)}
                            onClose={() => setLayerSplitNodeId(null)}
                            onConfirm={(params) => void layerSplitImageNode(layerSplitNode!, params)}
                        />
                    ) : null}

                    {svgEditorNode?.metadata?.content ? (
                        <CanvasNodeSvgEditorDialog
                            dataUrl={svgEditorNode.metadata.content}
                            existingSvgUrl={svgEditorNode.metadata.svgUrl}
                            nodeTitle={svgEditorNode.title}
                            config={effectiveConfig}
                            onMissingConfig={() => openConfigDialog(true)}
                            open={Boolean(svgEditorNode)}
                            onClose={() => setSvgEditorNodeId(null)}
                            onSvgGenerated={(meta) => {
                                const targetId = svgEditorNode.id;
                                setNodes((prev) =>
                                    prev.map((item) =>
                                        item.id === targetId
                                            ? {
                                                  ...item,
                                                  metadata: {
                                                      ...item.metadata,
                                                      svgUrl: meta.svgUrl,
                                                      svgStorageKey: meta.svgStorageKey,
                                                  },
                                              }
                                            : item,
                                    ),
                                );
                            }}
                            onApply={async (payload: SvgEditorApplyPayload) => {
                                const sourceNode = svgEditorNode!;
                                const uploaded = await uploadImage(payload.pngDataUrl, { compress: false });
                                prefetchOriginalImage(uploaded.url);
                                const aspect = payload.width > 0 && payload.height > 0 ? payload.width / payload.height : (sourceNode.height ? sourceNode.width / sourceNode.height : 1);
                                const newWidth = Math.round(sourceNode.width || 320);
                                const newHeight = Math.max(120, Math.round(newWidth / Math.max(0.2, aspect)));
                                const desiredTopLeft = { x: sourceNode.position.x + sourceNode.width + 64, y: sourceNode.position.y };
                                const placed = findNonOverlappingTopLeft(desiredTopLeft, { width: newWidth, height: newHeight }, nodesRef.current, { gap: 36 });
                                const newNode: CanvasNodeData = {
                                    ...createCanvasNode(CanvasNodeType.Image, { x: placed.x + newWidth / 2, y: placed.y + newHeight / 2 }),
                                    title: `${sourceNode.title || t("assets.kinds.image")} · SVG`,
                                    position: placed,
                                    width: newWidth,
                                    height: newHeight,
                                    metadata: {
                                        ...imageMetadata(uploaded),
                                        svgUrl: payload.svgUrl,
                                        svgStorageKey: payload.svgStorageKey,
                                        createdAt: new Date().toISOString(),
                                    },
                                };
                                setNodes((prev) => [...prev, newNode]);
                                setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: newNode.id }]);
                                setSelectedNodeIds(new Set([newNode.id]));
                                setSelectedConnectionId(null);
                                message.success("已合成新图片节点");
                            }}
                            onExportLayers={async (exportedLayers: SvgExportedLayer[]) => {
                                const sourceNode = svgEditorNode!;
                                if (!exportedLayers.length) return;
                                const uploadedList = await Promise.all(
                                    exportedLayers.map(async (layer) => {
                                        const uploaded = await uploadImage(layer.pngDataUrl, { compress: false });
                                        prefetchOriginalImage(uploaded.url);
                                        return { layer, uploaded };
                                    }),
                                );
                                const cardWidth = Math.max(200, Math.min(300, Math.round(sourceNode.width || 260)));
                                const firstW = uploadedList[0].layer.width || sourceNode.metadata?.naturalWidth || sourceNode.width || 1;
                                const firstH = uploadedList[0].layer.height || sourceNode.metadata?.naturalHeight || sourceNode.height || 1;
                                const cardHeight = Math.max(140, Math.round(cardWidth * (firstH / Math.max(1, firstW))));
                                const cardGap = 24;
                                const groupPadding = 28;
                                const groupWidth = uploadedList.length * cardWidth + (uploadedList.length - 1) * cardGap + groupPadding * 2;
                                const groupHeight = cardHeight + groupPadding * 2;
                                const desiredTopLeft = { x: sourceNode.position.x + sourceNode.width + 88, y: sourceNode.position.y - groupPadding };
                                const placedGroup = findNonOverlappingTopLeft(desiredTopLeft, { width: groupWidth, height: groupHeight }, nodesRef.current, { gap: 40 });
                                const groupNode: CanvasNodeData = {
                                    ...createCanvasNode(CanvasNodeType.Group, { x: placedGroup.x + groupWidth / 2, y: placedGroup.y + groupHeight / 2 }),
                                    title: `${sourceNode.title || t("assets.kinds.image")} · SVG (${uploadedList.length})`,
                                    position: placedGroup,
                                    width: groupWidth,
                                    height: groupHeight,
                                };
                                const childNodes: CanvasNodeData[] = uploadedList.map(({ layer, uploaded }, idx) => ({
                                    id: nanoid(),
                                    type: CanvasNodeType.Image,
                                    title: `L${layer.index} · ${layer.label}`,
                                    position: {
                                        x: placedGroup.x + groupPadding + idx * (cardWidth + cardGap),
                                        y: placedGroup.y + groupPadding,
                                    },
                                    width: cardWidth,
                                    height: cardHeight,
                                    metadata: {
                                        ...imageMetadata(uploaded),
                                        groupId: groupNode.id,
                                        createdAt: new Date().toISOString(),
                                    },
                                }));
                                setNodes((prev) => [...prev, ...childNodes, groupNode]);
                                setConnections((prev) => [...prev, ...childNodes.map((child) => ({ id: nanoid(), fromNodeId: sourceNode.id, toNodeId: child.id }))]);
                                setSelectedNodeIds(new Set([groupNode.id]));
                                setSelectedConnectionId(null);
                                message.success(`已拆分为 ${childNodes.length} 个画布节点`);
                            }}
                        />
                    ) : null}

                    {angleNode?.metadata?.content ? (
                        <CanvasNodeAngleDialog
                            dataUrl={angleNode.metadata.content}
                            open={Boolean(angleNode)}
                            config={effectiveConfig}
                            onMissingConfig={() => openConfigDialog(true)}
                            onClose={() => setAngleNodeId(null)}
                            onConfirm={(params) => void generateAngleNode(angleNode!, params)}
                        />
                    ) : null}

                    {lightingNode?.metadata?.content ? (
                        <CanvasNodeLightingDialog
                            dataUrl={lightingNode.metadata.content}
                            open={Boolean(lightingNode)}
                            config={effectiveConfig}
                            onMissingConfig={() => openConfigDialog(true)}
                            onClose={() => setLightingNodeId(null)}
                            onConfirm={(params) => void relightImageNode(lightingNode!, params)}
                        />
                    ) : null}

                    {materialNode?.metadata?.content ? (
                        <CanvasNodeMaterialDialog
                            dataUrl={materialNode.metadata.content}
                            open={Boolean(materialNode)}
                            config={effectiveConfig}
                            onMissingConfig={() => openConfigDialog(true)}
                            onClose={() => setMaterialNodeId(null)}
                            onConfirm={(params) => void materialImageNode(materialNode!, params)}
                        />
                    ) : null}

                    {panoramaNode?.metadata?.content ? <CanvasNodePanoramaDialog dataUrl={panoramaNode.metadata.content} open={Boolean(panoramaNode)} onClose={() => setPanoramaNodeId(null)} onConfirm={(mode) => void panoramaImageNode(panoramaNode!, mode)} /> : null}

                    {captureFrameNode?.metadata?.content ? <CanvasNodeFrameCaptureDialog videoUrl={captureFrameNode.metadata.content} open={Boolean(captureFrameNode)} onClose={() => setCaptureFrameNodeId(null)} onConfirm={(blob, label) => void captureVideoFrameNode(captureFrameNode!, blob, label)} /> : null}

                    {shortFilmOpen ? <CanvasShortFilmDialog open={shortFilmOpen} images={shortFilmImages} audioNodes={shortFilmAudioNodes} busy={shortFilmBusy} progress={shortFilmProgress} onClose={() => setShortFilmOpen(false)} onConfirm={runShortFilm} /> : null}
                    {composeStoryboardNodeId ? (
                        <StoryboardComposeDialog
                            open={Boolean(composeStoryboardNodeId)}
                            storyboardNode={nodes.find((n) => n.id === composeStoryboardNodeId) || null}
                            allNodes={nodes}
                            audioNodes={shortFilmAudioNodes}
                            projectId={projectId || ""}
                            onClose={() => setComposeStoryboardNodeId(null)}
                            onComposed={(media, title) => {
                                const sbNode = nodesRef.current.find((n) => n.id === composeStoryboardNodeId);
                                const mw = Number(media.width) || 1280;
                                const mh = Number(media.height) || 720;
                                const outSize =
                                    mh > mw
                                        ? { width: 270, height: 480 }
                                        : mh === mw
                                          ? { width: 360, height: 360 }
                                          : { width: 480, height: 270 };
                                const pos = findNonOverlappingTopLeft(
                                    { x: (sbNode?.position.x || 120) + (sbNode?.width || 900) + 48, y: sbNode?.position.y || 120 },
                                    outSize,
                                    nodesRef.current,
                                );
                                const outId = `sb-film-${nanoid(8)}`;
                                setNodes((prev) => [
                                    ...prev,
                                    {
                                        id: outId,
                                        type: CanvasNodeType.Video,
                                        title: title || "分镜成片",
                                        width: outSize.width,
                                        height: outSize.height,
                                        position: pos,
                                        metadata: mediaTaskMetadata(media, "video"),
                                    } as CanvasNodeData,
                                ]);
                                if (sbNode) {
                                    setConnections((prev) => [...prev, { id: `conn-${nanoid(8)}`, fromNodeId: sbNode.id, toNodeId: outId }]);
                                }
                                setComposeStoryboardNodeId(null);
                                focusNode(outId);
                            }}
                        />
                    ) : null}
                    {filmWorkbenchOpen ? (
                        <FilmWorkbench open={filmWorkbenchOpen} onClose={() => setFilmWorkbenchOpen(false)} projectId={projectId} config={effectiveConfig} sampleImages={nodes.filter((n) => n.type === CanvasNodeType.Image && n.metadata?.content).map((n) => n.metadata!.content as string).slice(0, 24)} onStoryboard={filmStoryboard} onGenerateKeyframe={filmGenerateKeyframe} onExportFilm={filmExport} onGenerateVoice={filmGenerateVoice} onGenerateVideo={filmGenerateVideo} videoModels={canvasModelsByCapability(effectiveConfig, "video")} />
                    ) : null}

                    {trimVideoSourceNode?.metadata?.content ? (
                        <CanvasNodeMediaTrimDialog
                            kind="video"
                            nodeId={mediaFsNodeId(trimVideoSourceNode)}
                            mediaUrl={trimVideoSourceNode.metadata.content}
                            open={Boolean(trimVideoSourceNode)}
                            onClose={() => setTrimVideoNodeId(null)}
                            probe={() => probeNodeMedia(mediaFsNodeId(trimVideoSourceNode))}
                            onConfirm={(range) => trimVideoNode(trimVideoSourceNode!, range)}
                        />
                    ) : null}

                    {trimAudioSourceNode?.metadata?.content ? (
                        <CanvasNodeMediaTrimDialog
                            kind="audio"
                            nodeId={mediaFsNodeId(trimAudioSourceNode)}
                            mediaUrl={trimAudioSourceNode.metadata.content}
                            open={Boolean(trimAudioSourceNode)}
                            onClose={() => setTrimAudioNodeId(null)}
                            probe={() => probeNodeMedia(mediaFsNodeId(trimAudioSourceNode))}
                            onConfirm={(range) => trimAudioNode(trimAudioSourceNode!, range)}
                        />
                    ) : null}

                    {analyzeShotsNode?.metadata?.content ? <CanvasNodeShotAnalysisDialog open={Boolean(analyzeShotsNode)} onClose={() => setAnalyzeShotsNodeId(null)} onConfirm={(options) => void analyzeShotsFromVideoNode(analyzeShotsNode!, options)} /> : null}

                    {compareNode ? <CanvasNodeCompareDialog open={Boolean(compareNode)} node={compareNode} nodes={nodes} connections={connections} onClose={() => setCompareNodeId(null)} /> : null}

                    {characterWorkshopNode ? (
                        <CanvasCharacterWorkshopDialog
                            open={Boolean(characterWorkshopNode)}
                            videoNode={characterWorkshopNode}
                            nodes={nodes}
                            config={effectiveConfig}
                            onMissingConfig={() => openConfigDialog(true)}
                            onClose={() => setCharacterWorkshopNodeId(null)}
                            onSubmit={(payload: CharacterWorkshopSubmitPayload) => {
                                const source = payload.sourceVideoNode;
                                const srcFsId = String(source.metadata?.storageKey || "").replace(/^video:/i, "");
                                if (!srcFsId) {
                                    message.error("源视频未入库，无法后台切片");
                                    return;
                                }
                                const childId = nanoid();
                                const w = Math.max(320, source.width || 380);
                                const h = Math.max(180, source.height || 214);
                                const pos = findNonOverlappingTopLeft(
                                    { x: source.position.x + source.width + 64, y: source.position.y },
                                    { width: w, height: h },
                                    nodesRef.current,
                                    { gap: 32 },
                                );
                                const title = `换角 · ${payload.startSec.toFixed(1)}–${payload.endSec.toFixed(1)}s`;
                                const nextNode: CanvasNodeData = {
                                    ...createCanvasNode(CanvasNodeType.Video, { x: pos.x + w / 2, y: pos.y + h / 2 }),
                                    id: childId,
                                    title,
                                    position: pos,
                                    width: w,
                                    height: h,
                                    metadata: {
                                        prompt: payload.prompt,
                                        model: payload.videoModel,
                                        status: NODE_STATUS_LOADING,
                                        generationStartedAt: Date.now(),
                                        createdAt: new Date().toISOString(),
                                    },
                                };
                                setNodes((prev) => [...prev, nextNode]);
                                setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: source.id, toNodeId: childId }]);
                                setSelectedNodeIds(new Set([childId]));
                                message.info("已在后台启动角色替换，完成后自动回填新视频节点");

                                void (async () => {
                                    const controller = startGenerationRequest(childId, source.id, childId);
                                    try {
                                        const prep = await apiPost<{ url?: string; nodeId?: string }>("/api/canvas/character-workshop/prepare-clip", {
                                            videoNodeId: srcFsId,
                                            startSec: payload.startSec,
                                            endSec: payload.endSec,
                                            minModelSec: payload.minModelSec,
                                            maxModelSec: payload.maxModelSec,
                                            canvasProjectId: projectId || null,
                                        });
                                        if (!prep?.url) throw new Error("准备参考片段失败");
                                        const roleRefs = payload.roleNodes.map((n, idx) => ({
                                            id: n.id,
                                            name: n.title || `role-${idx + 1}.png`,
                                            type: n.metadata?.mimeType || "image/png",
                                            dataUrl: String(n.metadata?.content || ""),
                                            storageKey: n.metadata?.storageKey,
                                        })).filter((r) => r.dataUrl);
                                        const videoRefs = [
                                            {
                                                id: prep.nodeId || `${source.id}-prep`,
                                                name: "prep.mp4",
                                                type: "video/mp4",
                                                url: prep.url,
                                                storageKey: prep.nodeId ? `video:${prep.nodeId}` : undefined,
                                                duration: payload.targetModelDuration,
                                            },
                                        ];
                                        const videoCfg = {
                                            ...buildGenerationConfig(effectiveConfig, source, "video"),
                                            model: payload.videoModel,
                                            videoModel: payload.videoModel,
                                            seconds: String(Math.max(1, Math.round(payload.targetModelDuration))),
                                        };
                                        const genRes = await requestVideoGeneration(videoCfg, payload.prompt, roleRefs, videoRefs, [], {
                                            signal: controller.signal,
                                            persistCanvasId: projectId || "",
                                        });
                                        const stored = await storeGeneratedVideo(genRes);
                                        const genFsId = String(stored.storageKey || "").replace(/^video:/i, "");
                                        let finalUrl = stored.url;
                                        let finalKey = stored.storageKey;
                                        if (genFsId) {
                                            try {
                                                const restored = await apiPost<{ url?: string; nodeId?: string }>("/api/canvas/character-workshop/restore-clip", {
                                                    generatedNodeId: genFsId,
                                                    originalVideoNodeId: srcFsId,
                                                    startSec: payload.startSec,
                                                    endSec: payload.endSec,
                                                    canvasProjectId: projectId || null,
                                                });
                                                if (restored?.url) {
                                                    finalUrl = restored.url;
                                                    if (restored.nodeId) finalKey = `video:${restored.nodeId}`;
                                                }
                                            } catch {
                                                // 若恢复音轨/变速失败，保留已生成原片不丢成果
                                            }
                                        }
                                        setNodes((prev) =>
                                            prev.map((item) =>
                                                item.id === childId
                                                    ? { ...item, metadata: { ...item.metadata, content: finalUrl, storageKey: finalKey, status: NODE_STATUS_SUCCESS } }
                                                    : item,
                                            ),
                                        );
                                        message.success("角色替换视频已完成");
                                    } catch (err) {
                                        if (isGenerationCanceled(err)) return;
                                        const errorDetails = err instanceof Error ? err.message : "角色替换失败";
                                        message.error(errorDetails);
                                        setNodes((prev) =>
                                            prev.map((item) =>
                                                item.id === childId
                                                    ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } }
                                                    : item,
                                            ),
                                        );
                                    } finally {
                                        finishGenerationRequest(childId, controller);
                                    }
                                })();
                            }}
                        />
                    ) : null}

                    {extractAudioNode?.metadata?.content ? (
                        <CanvasNodeExtractAudioDialog
                            open={Boolean(extractAudioNode)}
                            onClose={() => setExtractAudioNodeId(null)}
                            onConfirm={(format) => {
                                setExtractAudioNodeId(null);
                                extractAudioFromVideoNode(extractAudioNode!, format);
                            }}
                        />
                    ) : null}
                </Suspense>

                {/* 全景查看器：球面/柱面查看 + 16:9 截图落图片节点（复用视频截帧的落节点链路）。 */}
                {panoramaViewNode?.metadata?.content ? (
                    <Modal title={null} open onCancel={() => setPanoramaViewNodeId(null)} footer={null} width={1120} centered destroyOnHidden>
                        <div className="space-y-3">
                            <div className="flex items-center justify-between">
                                <h2 className="text-xl font-semibold">{t("canvas.editors.panoramaViewerTitle")}</h2>
                                <Segmented
                                    value={panoramaViewMode}
                                    options={[
                                        { label: t("canvas.editors.panoramaSphere"), value: "sphere" },
                                        { label: t("canvas.editors.panoramaCylinder"), value: "cylinder" },
                                    ]}
                                    onChange={(value) => setPanoramaViewMode(value as "sphere" | "cylinder")}
                                />
                            </div>
                            <Suspense fallback={<div className="grid h-[52vh] place-items-center rounded-xl border bg-black text-sm text-white/70">{t("canvas.editors.stageLoading")}</div>}>
                                <PanoramaViewer
                                    src={panoramaViewNode.metadata.content}
                                    mode={panoramaViewMode}
                                    onCapture={(blob) => {
                                        void captureVideoFrameNode(panoramaViewNode, blob, t("canvas.editors.panoramaCaptureLabel"));
                                    }}
                                />
                            </Suspense>
                        </div>
                    </Modal>
                ) : null}

                {/* 图片详情：改用与对话缩略图一致的原生预览层（antd Image preview），
                    支持滚轮缩放、拖拽平移、旋转与下载；原先只是 Modal 里塞一张固定 80vh 的 img，
                    尺寸被写死、无法放大查看细节。
                    用受控 PreviewGroup 而不是单张 Image preview：把画布全部图片按阅读顺序喂进 items，
                    rc-image 仅在「分组且 count > 1」时才注册左右方向键与底部计数/箭头，
                    单张 Image 时左右键无任何作用。切换结果由 onChange 回写成新的 (节点, 图片)。 */}
                <Image.PreviewGroup
                    items={customPreview ? customPreview.items : galleryItems}
                    preview={{
                        open: customPreview ? true : previewOpen,
                        current: customPreview ? customPreview.current : previewIndex,
                        zIndex: 1400,
                        onOpenChange: (open) => {
                            if (!open) {
                                if (customPreview) setCustomPreview(null);
                                else setPreviewNodeId(null);
                            }
                        },
                        onChange: (current) => {
                            if (customPreview) {
                                setCustomPreview((prev) => (prev ? { ...prev, current } : null));
                                return;
                            }
                            const next = imageGallery[current];
                            if (!next) return;
                            setPreviewNodeId(next.nodeId);
                            setPreviewImageId(next.imageId || null);
                        },
                    }}
                />

                {assetPickerOpen ? (
                    <Suspense fallback={null}>
                        <AssetPickerModal
                            open={assetPickerOpen}
                            onInsert={handleAssetInsert}
                            onClose={() => {
                                assetPickerTargetRef.current = null;
                                setAssetPickerOpen(false);
                            }}
                        />
                    </Suspense>
                ) : null}
            </section>
        </main>
    );
}
