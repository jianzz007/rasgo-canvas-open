import React, { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { App, Modal, Segmented, Tooltip } from "antd";
import { AudioLines, Bookmark, BookmarkCheck, Camera, Download, Ellipsis, Film, FolderPlus, Image as ImageIcon, Info, MessageSquare, Minus, Music2, Plus, RefreshCw, Scissors, Settings2, SplitSquareHorizontal, Trash2, Ungroup, Upload, Users, Video } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import type { ViewportChannel } from "@/lib/canvas/canvas-viewport-engine";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { formatBytes, getDataUrlByteSize } from "@/lib/image-utils";
import { useCopyText } from "@/hooks/use-copy-text";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { nodeModelLabel } from "@/lib/canvas/node-model-label";
import { failureMessageKey } from "@/lib/canvas/user-facing-error";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { parseUserFeatures } from "@/services/api/auth";
import { CanvasNodeType, type CanvasNodeData, type ViewportTransform } from "@/types/canvas";
import type { CanvasNodeToolbarItem } from "@/types/canvas-plugin";
import { ImageToolSettingsModal, type ImageToolbarSettingsTool } from "./canvas-image-toolbar-settings-modal";
import { AUDIO_QUICK_TOOLS_SCOPE, buildImageToolbarTools, CONFIG_QUICK_TOOLS_SCOPE, GROUP_QUICK_TOOLS_SCOPE, hasUnseenImageToolbarTools, IMAGE_QUICK_TOOLS_SCOPE, IMAGE_TOOLBAR_NEW_TOOL_IDS, markImageToolbarToolsSeen, readStoredQuickToolsConfig, subscribeQuickToolsChange, TEXT_QUICK_TOOLS_SCOPE, VIDEO_QUICK_TOOLS_SCOPE, writeStoredQuickToolsConfig, type NodeQuickToolsConfig, type NodeQuickToolsScope } from "./canvas-image-toolbar-tools";

type CanvasNodeHoverToolbarProps = {
    node: CanvasNodeData | null;
    viewport: ViewportTransform;
    viewportChannel?: ViewportChannel;
    onKeep: (nodeId: string) => void;
    onLeave: () => void;
    onInfo: (node: CanvasNodeData) => void;
    /** 「标记」：切换节点的持久高亮（metadata.marked）。 */
    onToggleMark: (node: CanvasNodeData) => void;
    onDecreaseFont: (node: CanvasNodeData) => void;
    onIncreaseFont: (node: CanvasNodeData) => void;
    onToggleDialog: (node: CanvasNodeData) => void;
    onGenerateImage: (node: CanvasNodeData) => void;
    onUpload: (node: CanvasNodeData) => void;
    onDownload: (node: CanvasNodeData) => void;
    onSaveAsset: (node: CanvasNodeData) => void;
    onMaskEdit: (node: CanvasNodeData) => void;
    /** 「编辑图片」：打开内嵌图片编辑器（Filerobot），保存后生成新节点。 */
    onImageEdit: (node: CanvasNodeData) => void;
    onCrop: (node: CanvasNodeData) => void;
    onSplit: (node: CanvasNodeData) => void;
    onUpscale: (node: CanvasNodeData) => void;
    onSuperResolve: (node: CanvasNodeData) => void;
    onMatting: (node: CanvasNodeData) => void;
    onLayerSplit: (node: CanvasNodeData) => void;
    onSvgLayering: (node: CanvasNodeData) => void;
    onOutpaint: (node: CanvasNodeData) => void;
    onAngle: (node: CanvasNodeData) => void;
    onLighting: (node: CanvasNodeData) => void;
    onMaterial: (node: CanvasNodeData) => void;
    onPanorama: (node: CanvasNodeData) => void;
    onPanoramaView: (node: CanvasNodeData) => void;
    onCaptureFrame: (node: CanvasNodeData) => void;
    onTrimVideo: (node: CanvasNodeData) => void;
    onExtractAudio: (node: CanvasNodeData) => void;
    onTrimAudio: (node: CanvasNodeData) => void;
    onAnalyzeShots: (node: CanvasNodeData) => void;
    onCompare?: (node: CanvasNodeData) => void;
    hasParentImage?: boolean;
    onCharacterWorkshop?: (node: CanvasNodeData) => void;
    onViewImage: (node: CanvasNodeData) => void;
    onReversePrompt: (node: CanvasNodeData) => void;
    onRetry: (node: CanvasNodeData) => void;
    onToggleFreeResize: (node: CanvasNodeData) => void;
    onDelete: (node: CanvasNodeData) => void;
    onUngroup?: (node: CanvasNodeData) => void;
    extraTools?: CanvasNodeToolbarItem[];
};

type ToolbarTool = {
    id: string;
    title: string;
    label: string;
    icon: ReactNode;
    onClick: () => void;
    active?: boolean;
    danger?: boolean;
    dot?: boolean;
};

// 图片/文本/视频/音频/组/生成配置六类节点共用同一套「自定义快捷工具」机制；scope 定义见 canvas-image-toolbar-tools。
// 键用开放 string：node.type 是 CanvasNodeTypeId（插件类型走不到这里，查不到 scope 即回退旧行为）。
const QUICK_TOOL_SCOPES: Record<string, NodeQuickToolsScope> = {
    [CanvasNodeType.Image]: IMAGE_QUICK_TOOLS_SCOPE,
    [CanvasNodeType.Text]: TEXT_QUICK_TOOLS_SCOPE,
    [CanvasNodeType.Video]: VIDEO_QUICK_TOOLS_SCOPE,
    [CanvasNodeType.Audio]: AUDIO_QUICK_TOOLS_SCOPE,
    [CanvasNodeType.Group]: GROUP_QUICK_TOOLS_SCOPE,
    [CanvasNodeType.Config]: CONFIG_QUICK_TOOLS_SCOPE,
};

function loadNodeQuickToolsConfigs(): Record<string, NodeQuickToolsConfig> {
    const configs: Record<string, NodeQuickToolsConfig> = {};
    for (const [type, scope] of Object.entries(QUICK_TOOL_SCOPES)) {
        configs[type] = readStoredQuickToolsConfig(scope);
    }
    return configs;
}

export const CanvasNodeHoverToolbar = React.memo(function CanvasNodeHoverToolbar({
    node,
    viewport,
    viewportChannel,
    onKeep,
    onLeave,
    onInfo,
    onToggleMark,
    onDecreaseFont,
    onIncreaseFont,
    onToggleDialog,
    onGenerateImage,
    onUpload,
    onDownload,
    onSaveAsset,
    onMaskEdit,
    onImageEdit,
    onCrop,
    onSplit,
    onUpscale,
    onSuperResolve,
    onMatting,
    onLayerSplit,
    onSvgLayering,
    onOutpaint,
    onAngle,
    onLighting,
    onMaterial,
    onPanorama,
    onPanoramaView,
    onCaptureFrame,
    onTrimVideo,
    onExtractAudio,
    onTrimAudio,
    onAnalyzeShots,
    onCompare,
    hasParentImage = false,
    onCharacterWorkshop,
    onViewImage,
    onReversePrompt,
    onRetry,
    onToggleFreeResize,
    onDelete,
    onUngroup,
    extraTools = [],
}: CanvasNodeHoverToolbarProps) {
    // 各类型快捷工具配置（含图片沿用已久的 v11 键）+ 当前打开的设置弹窗草稿。
    // 弹窗同一时间只可能开一个（按 node.type 打开），草稿随打开时落定。
    const [quickConfigsByType, setQuickConfigsByType] = useState<Record<string, NodeQuickToolsConfig>>(loadNodeQuickToolsConfigs);
    const [settingsNodeType, setSettingsNodeType] = useState<CanvasNodeType | null>(null);
    const [draftToolIds, setDraftToolIds] = useState<string[]>([]);
    const [draftShowLabels, setDraftShowLabels] = useState(false);
    const [hasUnseenImageToolDot, setHasUnseenImageToolDot] = useState<boolean>(hasUnseenImageToolbarTools);
    const [highlightNewToolIds, setHighlightNewToolIds] = useState<readonly string[]>([]);
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const currentUser = useUserStore((state) => state.user);
    const userFeatures = parseUserFeatures(currentUser?.features, currentUser?.serverRole);
    const { message } = App.useApp();
    const { t } = useTranslation();
    const copyText = useCopyText();
    const isMobile = useIsMobile();

    const toolbarRef = useRef<HTMLDivElement>(null);
    const nodeRef = useRef(node);
    nodeRef.current = node;

    useEffect(() => {
        setSettingsNodeType(null);
    }, [node?.id]);

    useEffect(() => subscribeQuickToolsChange(() => {
        setQuickConfigsByType(loadNodeQuickToolsConfigs());
    }), []);

    // 缩放/平移期间通过命令式通道直接跟随 transform 并隐去浮条，结束后立即精准落位。
    useEffect(() => {
        if (!viewportChannel) return;
        const syncPos = (vp: ViewportTransform, interacting: boolean) => {
            const el = toolbarRef.current;
            const currentNode = nodeRef.current;
            if (!el || !currentNode) return;
            if (isMobile) {
                el.style.transform = "";
            } else {
                const lx = vp.x + (currentNode.position.x + currentNode.width / 2) * vp.k;
                const ty = vp.y + currentNode.position.y * vp.k - 14;
                el.style.transform = `translate3d(${lx}px, ${ty}px, 0) translate(-50%, -100%)`;
            }
            el.style.opacity = interacting ? "0" : "1";
            el.style.pointerEvents = interacting ? "none" : "";
        };
        syncPos(viewportChannel.get(), viewportChannel.isInteracting());
        return viewportChannel.subscribe(syncPos);
    }, [viewportChannel, isMobile, node?.id, node?.position.x, node?.position.y, node?.width]);

    if (!node) return null;

    const activeNode = node;
    const liveVp = viewportChannel?.get() ?? viewport;
    const left = liveVp.x + (node.position.x + node.width / 2) * liveVp.k;
    const top = liveVp.y + node.position.y * liveVp.k - 14;
    const isImage = node.type === CanvasNodeType.Image;
    const isVideo = node.type === CanvasNodeType.Video;
    const isAudio = node.type === CanvasNodeType.Audio;
    const hasImage = isImage && Boolean(node.metadata?.content);
    const hasVideo = isVideo && Boolean(node.metadata?.content);
    const hasAudio = isAudio && Boolean(node.metadata?.content);
    const isText = node.type === CanvasNodeType.Text;
    const isConfig = node.type === CanvasNodeType.Config;
    const isCharacterCard = node.type === CanvasNodeType.CharacterCard;
    const isMarked = Boolean(node.metadata?.marked);
    const canRetry = node.metadata?.status === "error";
    // 上传占位节点（metadata.uploading）：这轮上传还没结束，再给一个「上传」按钮只会让人以为要重来一遍。
    const isUploading = Boolean(node.metadata?.uploading);
    // 当前节点类型的快捷工具配置；未配置（或类型不支持）时回退默认值。文本/视频/音频与图片同一套。
    const nodeScope = QUICK_TOOL_SCOPES[node.type];
    const nodeQuickConfig: NodeQuickToolsConfig | null = nodeScope ? quickConfigsByType[node.type] ?? { ids: nodeScope.defaultIds, showLabels: false } : null;
    const nodeQuickToolIdSet = new Set(nodeQuickConfig?.ids ?? []);
    const copyImagePrompt = (target: CanvasNodeData) => {
        const prompt = target.metadata?.prompt?.trim();
        if (!prompt) {
            message.warning(t("canvas.nodeToolbar.noPrompt"));
            return;
        }
        copyText(prompt, t("common.promptCopied"));
    };
    const imageTools = buildImageToolbarTools(node, { onUpload, onToggleFreeResize, onMaskEdit, onImageEdit, onCrop, onSplit, onUpscale, onSuperResolve, onMatting, onLayerSplit, onSvgLayering, onOutpaint, onAngle, onLighting, onMaterial, onPanorama, onPanoramaView, onViewImage, onCopyPrompt: copyImagePrompt, onReversePrompt });

    function openToolSettings() {
        if (!nodeScope || !nodeQuickConfig) return;
        onKeep(activeNode.id);
        setDraftToolIds(nodeQuickConfig.ids);
        setDraftShowLabels(nodeQuickConfig.showLabels);
        if (activeNode.type === CanvasNodeType.Image && hasUnseenImageToolDot) {
            setHighlightNewToolIds(IMAGE_TOOLBAR_NEW_TOOL_IDS);
            setHasUnseenImageToolDot(false);
            markImageToolbarToolsSeen();
        } else {
            setHighlightNewToolIds([]);
        }
        // 能走到这里 nodeScope 必存在，node.type 必是四种内建类型之一（插件类型查不到 scope）。
        setSettingsNodeType(activeNode.type as CanvasNodeType);
    }

    const baseToolbarTools: ToolbarTool[] = [
        { id: "info", title: t("canvas.nodeToolbar.infoTitle"), label: t("canvas.nodeToolbar.info"), icon: <Info className="size-4" />, onClick: () => onInfo(node) },
        // 「标记」与选中态同一套蓝边，只是持久保留；再次点击即取消（用户指定）。
        {
            id: "mark",
            title: t(isMarked ? "canvas.nodeToolbar.unmarkTitle" : "canvas.nodeToolbar.markTitle"),
            label: t(isMarked ? "canvas.nodeToolbar.unmark" : "canvas.nodeToolbar.mark"),
            icon: isMarked ? <BookmarkCheck className="size-4" /> : <Bookmark className="size-4" />,
            onClick: () => onToggleMark(node),
            active: isMarked,
        },
        // 组节点：信息与删除之间提供「取消编组」（用户指定顺序：信息、取消编组、删除）
        ...(node.type === CanvasNodeType.Group && onUngroup ? [{ id: "ungroup", title: t("canvas.controls.ungroup"), label: t("canvas.controls.ungroup"), icon: <Ungroup className="size-4" />, onClick: () => onUngroup(node) }] : []),
        { id: "delete", title: t("canvas.nodeToolbar.removeTitle"), label: t("common.delete"), icon: <Trash2 className="size-4" />, onClick: () => onDelete(node), danger: true },
    ];
    const nodeToolbarTools: ToolbarTool[] = [
        ...(canRetry ? [{ id: "retry", title: t("canvas.nodeToolbar.retryTitle"), label: t("canvas.node.retry"), icon: <RefreshCw className="size-4" />, onClick: () => onRetry(node) }] : []),
        ...(hasImage || hasVideo || isText || isCharacterCard ? [{ id: "saveAsset", title: t("canvas.nodeToolbar.saveAssetTitle"), label: t("canvas.nodeToolbar.saveAsset"), icon: <FolderPlus className="size-4" />, onClick: () => onSaveAsset(node) }] : []),
        ...(hasImage || hasVideo || hasAudio ? [{ id: "download", title: t(hasAudio ? "canvas.nodeToolbar.downloadAudio" : hasVideo ? "canvas.nodeToolbar.downloadVideo" : "canvas.nodeToolbar.downloadImage"), label: t("common.download"), icon: <Download className="size-4" />, onClick: () => onDownload(node) }] : []),
        ...(isVideo ? [{ id: "edit", title: t("common.edit"), label: t("common.edit"), icon: <MessageSquare className="size-4" />, onClick: () => onToggleDialog(node) }] : []),
        ...(isText ? [{ id: "generateImage", title: t("canvas.node.generateImage"), label: t("canvas.node.generate"), icon: <ImageIcon className="size-4" />, onClick: () => onGenerateImage(node) }] : []),
        ...(isConfig ? [{ id: "config", title: t("canvas.configNode.title"), label: t("canvas.configNode.title"), icon: <Settings2 className="size-4" />, onClick: () => onToggleDialog(node) }] : []),
        ...(isText ? [{ id: "decreaseFont", title: t("canvas.nodeToolbar.decreaseFont"), label: t("canvas.nodeToolbar.zoomOut"), icon: <Minus className="size-4" />, onClick: () => onDecreaseFont(node) }] : []),
        ...(isText ? [{ id: "increaseFont", title: t("canvas.nodeToolbar.increaseFont"), label: t("canvas.nodeToolbar.zoomIn"), icon: <Plus className="size-4" />, onClick: () => onIncreaseFont(node) }] : []),
        ...(isImage && !hasImage && !isUploading ? [{ id: "uploadImage", title: t("canvas.nodeToolbar.uploadImage"), label: t("canvas.nodeToolbar.uploadImage"), icon: <Upload className="size-4" />, onClick: () => onUpload(node) }] : []),
        ...(isVideo ? [{ id: "uploadVideo", title: t(hasVideo ? "canvas.nodeToolbar.replaceVideo" : "canvas.nodeToolbar.uploadVideo"), label: t(hasVideo ? "canvas.nodeToolbar.replaceVideo" : "canvas.nodeToolbar.uploadVideo"), icon: <Video className="size-4" />, onClick: () => onUpload(node) }] : []),
        ...(isVideo && hasVideo ? [{ id: "captureFrame", title: t("canvas.nodeToolbar.captureFrame"), label: t("canvas.nodeToolbar.captureFrame"), icon: <Camera className="size-4" />, onClick: () => onCaptureFrame(node) }] : []),
        ...(isVideo && hasVideo ? [{ id: "trimVideo", title: t("canvas.nodeToolbar.trimVideo"), label: t("canvas.nodeToolbar.trimVideo"), icon: <Scissors className="size-4" />, onClick: () => onTrimVideo(node) }] : []),
        ...(isVideo && hasVideo ? [{ id: "extractAudio", title: t("canvas.nodeToolbar.extractAudio"), label: t("canvas.nodeToolbar.extractAudio"), icon: <AudioLines className="size-4" />, onClick: () => onExtractAudio(node) }] : []),
        ...(isVideo && hasVideo ? [{ id: "analyzeShots", title: t("canvas.nodeToolbar.analyzeShots"), label: t("canvas.nodeToolbar.analyzeShots"), icon: <Film className="size-4" />, onClick: () => onAnalyzeShots(node) }] : []),
        ...(isVideo && hasVideo && onCharacterWorkshop ? [{ id: "characterWorkshop", title: "角色替换工坊", label: "角色替换", icon: <Users className="size-4" />, onClick: () => onCharacterWorkshop(node) }] : []),
        ...(isImage && hasImage && hasParentImage && onCompare ? [{ id: "compare", title: "对比原图", label: "对比", icon: <SplitSquareHorizontal className="size-4" />, onClick: () => onCompare(node) }] : []),
        ...(isAudio && hasAudio ? [{ id: "trimAudio", title: t("canvas.nodeToolbar.trimAudio"), label: t("canvas.nodeToolbar.trimAudio"), icon: <Scissors className="size-4" />, onClick: () => onTrimAudio(node) }] : []),
        ...(isAudio ? [{ id: "uploadAudio", title: t(hasAudio ? "canvas.nodeToolbar.replaceAudio" : "canvas.nodeToolbar.uploadAudio"), label: t(hasAudio ? "canvas.nodeToolbar.replaceAudio" : "canvas.nodeToolbar.uploadAudio"), icon: <Music2 className="size-4" />, onClick: () => onUpload(node) }] : []),
        ...(hasImage ? imageTools.map((tool) => ({ id: tool.id, title: tool.title, label: tool.label, icon: tool.icon, active: tool.active, onClick: tool.onClick })) : []),
    ];
    // 快捷工具过滤只作用于可配置集合；retry（出错才出现）与 uploadImage（空图片节点才出现）是
    // 状态型工具，不进配置、永不被过滤 —— 之前 image 的 retry 被配置过滤掉导致错误态没有重试按钮，属于既有 bug，一并修掉。
    const allToolbarTools = [...baseToolbarTools, ...nodeToolbarTools];
    // 设置弹窗的可选项必须按「该类型全量」列出，不能只看当前节点状态：
    // 空图片节点没有 content 时，存资产/下载/裁剪/超分/抠图全被状态门槛挡掉，
    // 弹窗里就只剩「信息 / 删除 / 标记」，用户会以为自定义工具丢了（2026-11-15 用户截图实测）。
    // 状态门槛只该影响工具栏本身，不该影响「你能勾哪些」。
    const settingsOnlyTools: Record<string, Omit<ToolbarTool, "onClick">> = {
        saveAsset: { id: "saveAsset", title: t("canvas.nodeToolbar.saveAssetTitle"), label: t("canvas.nodeToolbar.saveAsset"), icon: <FolderPlus className="size-4" /> },
        download: { id: "download", title: t("common.download"), label: t("common.download"), icon: <Download className="size-4" /> },
        captureFrame: { id: "captureFrame", title: t("canvas.nodeToolbar.captureFrame"), label: t("canvas.nodeToolbar.captureFrame"), icon: <Camera className="size-4" /> },
        trimVideo: { id: "trimVideo", title: t("canvas.nodeToolbar.trimVideo"), label: t("canvas.nodeToolbar.trimVideo"), icon: <Scissors className="size-4" /> },
        extractAudio: { id: "extractAudio", title: t("canvas.nodeToolbar.extractAudio"), label: t("canvas.nodeToolbar.extractAudio"), icon: <AudioLines className="size-4" /> },
        analyzeShots: { id: "analyzeShots", title: t("canvas.nodeToolbar.analyzeShots"), label: t("canvas.nodeToolbar.analyzeShots"), icon: <Film className="size-4" /> },
        trimAudio: { id: "trimAudio", title: t("canvas.nodeToolbar.trimAudio"), label: t("canvas.nodeToolbar.trimAudio"), icon: <Scissors className="size-4" /> },
    };
    const settingsToolById = new Map<string, ImageToolbarSettingsTool>();
    for (const tool of [...allToolbarTools, ...imageTools]) {
        // retry / uploadImage 是纯状态型工具，不进配置（既有约定）。
        if (tool.id === "retry" || tool.id === "uploadImage" || settingsToolById.has(tool.id)) continue;
        settingsToolById.set(tool.id, tool as ImageToolbarSettingsTool);
    }
    if (nodeScope) {
        for (const id of nodeScope.allIds) {
            const fallback = settingsOnlyTools[id];
            if (!settingsToolById.has(id) && fallback) settingsToolById.set(id, { ...fallback, onClick: () => {} } as ImageToolbarSettingsTool);
        }
    }
    const isToolPermitted = (toolId: string) => {
        if (toolId === "superResolve") return userFeatures.upscale;
        if (toolId === "matting") return userFeatures.matting;
        if (
            toolId === "maskEdit" ||
            toolId === "imageEdit" ||
            toolId === "layerSplit" ||
            toolId === "svgLayering" ||
            toolId === "outpaint" ||
            toolId === "angle" ||
            toolId === "lighting" ||
            toolId === "material" ||
            toolId === "reversePrompt" ||
            toolId === "generateImage"
        ) {
            return userFeatures.imageGen;
        }
        if (
            toolId === "trimVideo" ||
            toolId === "extractAudio" ||
            toolId === "analyzeShots" ||
            toolId === "trimAudio" ||
            toolId === "characterWorkshop"
        ) {
            return userFeatures.shortFilm;
        }
        return true;
    };
    const selectableTools: ImageToolbarSettingsTool[] = (
        nodeScope
            ? nodeScope.allIds.map((id) => settingsToolById.get(id)).filter((tool): tool is ImageToolbarSettingsTool => Boolean(tool))
            : [...settingsToolById.values()]
    ).filter((tool) => isToolPermitted(tool.id));
    const toolbarTools = (
        nodeScope
            ? [
                  ...allToolbarTools.filter((tool) => tool.id === "retry" || tool.id === "uploadImage" || tool.id === "maskEdit" || tool.id === "compare" || tool.id === "characterWorkshop" || nodeQuickToolIdSet.has(tool.id)),
                  // 图片节点维持既有行为：插件 extraTools 不上图工具栏；其余类型照旧追加。
                  ...(node.type === CanvasNodeType.Image ? [] : extraTools),
              ]
            : [...allToolbarTools, ...extraTools]
    ).filter((tool) => isToolPermitted(tool.id));

    const closeToolSettings = () => {
        setSettingsNodeType(null);
        onLeave();
    };

    const setDraftToolVisible = (id: string, visible: boolean) => {
        setDraftToolIds((current) => {
            const selected = new Set(current);
            if (visible) selected.add(id);
            else selected.delete(id);
            // 过滤基准必须是该类型的全量 id 集，不是当前节点状态下的可选项 ——
            // 空视频节点上勾选时，若按当前可选项过滤，会把「要等有视频才出现」的那些工具静默清出配置。
            const allIds = nodeScope?.allIds ?? [];
            return allIds.filter((toolId) => selected.has(toolId));
        });
    };

    const saveToolSettings = () => {
        if (!settingsNodeType) return;
        const scope = QUICK_TOOL_SCOPES[settingsNodeType];
        if (!scope) return;
        const config: NodeQuickToolsConfig = { ids: draftToolIds, showLabels: draftShowLabels };
        setQuickConfigsByType((current) => ({ ...current, [settingsNodeType]: config }));
        writeStoredQuickToolsConfig(scope, config);
        closeToolSettings();
    };

    return (
        <>
            <div
                ref={toolbarRef}
                className={
                    isMobile
                        ? "hide-scrollbar absolute left-1/2 z-[70] flex h-10 max-w-[calc(100vw-16px)] -translate-x-1/2 items-center overflow-x-auto rounded-xl border px-1 text-[13px] backdrop-blur-xl [&>*]:shrink-0"
                        : "absolute left-0 top-0 z-[70] flex h-10 items-center overflow-visible rounded-xl border px-1 text-[13px] backdrop-blur-xl"
                }
                style={{
                    background: theme.toolbar.panel,
                    borderColor: theme.toolbar.border,
                    color: theme.toolbar.item,
                    boxShadow: colorTheme === "dark" ? "0 12px 32px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.07)" : "0 8px 28px rgba(0,0,0,.10), inset 0 1px 0 rgba(255,255,255,.85)",
                    ...(isMobile
                        ? { bottom: "calc(64px + env(safe-area-inset-bottom, 0px))" }
                        : { transform: `translate3d(${left}px, ${top}px, 0) translate(-50%, -100%)`, willChange: "transform" }),
                    opacity: viewportChannel?.isInteracting() ? 0 : 1,
                    pointerEvents: viewportChannel?.isInteracting() ? "none" : undefined,
                }}
                onMouseEnter={() => onKeep(node.id)}
                onMouseLeave={() => {
                    if (!settingsNodeType) onLeave();
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                {toolbarTools.map((tool) => (
                    <ToolbarAction key={tool.id} {...tool} showLabel={nodeQuickConfig ? nodeQuickConfig.showLabels : true} />
                ))}
                {nodeScope ? (
                    <ToolbarAction
                        id="more"
                        title={t("canvas.imageTools.configure")}
                        label={t("canvas.imageTools.more")}
                        icon={<Ellipsis className="size-4" />}
                        active={Boolean(settingsNodeType)}
                        dot={isImage && hasUnseenImageToolDot}
                        onClick={openToolSettings}
                        showLabel={Boolean(nodeQuickConfig?.showLabels)}
                    />
                ) : null}
            </div>
            {settingsNodeType ? (
                <ImageToolSettingsModal
                    open
                    nodeType={settingsNodeType}
                    tools={selectableTools}
                    selectedIds={draftToolIds}
                    newToolIds={highlightNewToolIds}
                    showLabels={draftShowLabels}
                    onToggle={setDraftToolVisible}
                    onShowLabelsChange={setDraftShowLabels}
                    onReset={nodeScope ? () => setDraftToolIds([...nodeScope.defaultIds]) : undefined}
                    onCancel={closeToolSettings}
                    onSave={saveToolSettings}
                />
            ) : null}
        </>
    );
});

export function CanvasNodeInfoModal({ node, open, onClose }: { node: CanvasNodeData | null; open: boolean; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const config = useEffectiveConfig();
    const [view, setView] = useState<"info" | "json">("info");
    const modelLabel = useMemo(() => nodeModelLabel(config, node?.metadata?.model, t), [config, node?.metadata?.model, t]);
    const imageBytes = node?.type === CanvasNodeType.Image && node.metadata?.content ? getDataUrlByteSize(node.metadata.content) : 0;
    // 「尺寸」应展示图片的真实分辨率：节点 width/height 只是画布上的显示框大小（随缩放/拉伸变化），
    // 两者差异会误导用户（例如 2K 图显示为 340x191）。优先取产物图 naturalWidth。
    // 视频同理 —— 本地 MiniMax-H3 出的是 1344×768，而节点框可能是 340×191，只读框大小就等于报错数。
    const mediaResolution =
        (node?.type === CanvasNodeType.Image || node?.type === CanvasNodeType.Video) && node.metadata?.naturalWidth && node.metadata.naturalHeight
            ? `${node.metadata.naturalWidth} x ${node.metadata.naturalHeight}`
            : undefined;
    const nodeFrameSize = node ? `${Math.round(node.width)} x ${Math.round(node.height)}` : "";
    // 详情里的失败原因同样过一道兜底：历史节点存的可能是旧技术串（上游/中转站/UND_ERR_*），
    // 商业化口径下不能给终端用户看，命中就换成中性文案。
    const infoErrorKey = failureMessageKey(node?.metadata?.errorDetails);
    const infoErrorText = infoErrorKey ? t(infoErrorKey) : String(node?.metadata?.errorDetails || "");
    const json = useMemo(() => {
        if (!node) return "";
        return JSON.stringify(
            node,
            (key, value) => {
                if (key === "content" && typeof value === "string" && value.startsWith("data:image/")) {
                    return "[base64 image]";
                }
                return value;
            },
            2,
        );
    }, [node]);

    useEffect(() => {
        if (open) setView("info");
    }, [node?.id, open]);

    const title = (
        <div className="flex items-center justify-between gap-4 pr-12">
            <span>{t("canvas.nodeToolbar.nodeInfo")}</span>
            <Segmented
                size="small"
                value={view}
                onChange={(value) => setView(value as "info" | "json")}
                options={[
                    { label: t("canvas.nodeToolbar.info"), value: "info" },
                    { label: "JSON", value: "json" },
                ]}
            />
        </div>
    );

    return (
        <Modal className="canvas-node-info-modal" title={title} open={open && Boolean(node)} centered footer={null} onCancel={onClose}>
            {node ? (
                <div className="h-[56vh] min-h-[360px] select-text text-sm" data-canvas-shortcuts-ignore>
                    {view === "info" ? (
                        <div className="thin-scrollbar h-full space-y-3 overflow-auto pr-1">
                            <InfoRow label="ID" value={node.id} />
                            <InfoRow label={t("canvas.nodeToolbar.name")} value={node.title || t("canvas.node.untitled")} />
                            <InfoRow label={t("canvas.nodeToolbar.type")} value={node.type === CanvasNodeType.Group ? t("canvas.node.group") : node.type === CanvasNodeType.Config ? t("canvas.configNode.title") : [CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio, CanvasNodeType.Text].includes(node.type as CanvasNodeType) ? t(`assets.kinds.${node.type}`) : getNodeDefinition(node.type)?.title || node.type} />
                            <InfoRow label={t("canvas.nodeToolbar.size")} value={mediaResolution || nodeFrameSize} />
                            <InfoRow label={t("canvas.nodeToolbar.position")} value={`${Math.round(node.position.x)}, ${Math.round(node.position.y)}`} />
                            <InfoRow label={t("canvas.nodeToolbar.status")} value={node.metadata?.status || "idle"} />
                            {node.metadata?.prompt ? <InfoRow label={t("canvas.configNode.prompt")} value={node.metadata.prompt} /> : null}
                            {imageBytes ? <InfoRow label={t("canvas.nodeToolbar.imageSize")} value={formatBytes(imageBytes)} /> : null}
                            {node.metadata?.createdAt ? <InfoRow label={t(isGeneratedNode(node) ? "canvas.nodeToolbar.createdAt" : "canvas.nodeToolbar.addedAt")} value={formatLocalDateTime(node.metadata.createdAt)} /> : null}
                            {modelLabel ? <InfoRow label={t("canvas.nodeToolbar.model")} value={modelLabel} /> : null}
                            {typeof node.metadata?.generationDurationMs === "number" ? <InfoRow label={t("canvas.nodeToolbar.generationDuration")} value={`${(node.metadata.generationDurationMs / 1000).toFixed(1)}s`} /> : null}
                            {node.metadata?.engineNote ? <InfoRow label={t("canvas.nodeToolbar.engineNote")} value={String(node.metadata.engineNote)} /> : null}
                            {node.metadata?.errorDetails ? (
                                <div className="rounded-lg border p-3 text-red-400" style={{ borderColor: theme.node.stroke }}>
                                    {infoErrorText}
                                </div>
                            ) : null}
                        </div>
                    ) : (
                        <pre className="thin-scrollbar h-full overflow-auto rounded-lg border p-3 text-xs leading-5" style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}>
                            {json}
                        </pre>
                    )}
                </div>
            ) : null}
        </Modal>
    );
}

function ToolbarAction({ title, label, icon, onClick, showLabel, active = false, danger = false, dot = false }: ToolbarTool & { showLabel: boolean }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [hovered, setHovered] = useState(false);
    const hasText = showLabel && Boolean(label);
    return (
        <Tooltip title={title} placement="top" mouseEnterDelay={0.2}>
            <button
                type="button"
                className={`group relative flex h-10 items-center whitespace-nowrap px-0.5 ${danger ? "text-[#ef4444]" : ""}`}
                onClick={onClick}
                onMouseEnter={() => setHovered(true)}
                onMouseLeave={() => setHovered(false)}
                aria-label={title}
            >
                <span
                    className={`relative flex h-8 items-center ${hasText ? "gap-1.5 px-2.5" : "justify-center px-2"} rounded-lg transition`}
                    style={
                        danger
                            ? { background: hovered ? "rgba(239,68,68,.12)" : "transparent" }
                            : active
                              ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText }
                              : hovered
                                ? { background: theme.toolbar.itemHover, color: theme.toolbar.activeText }
                                : { color: theme.toolbar.item }
                    }
                >
                    {icon}
                    {hasText ? <span className="font-medium">{label}</span> : null}
                    {dot ? (
                        <span
                            aria-hidden="true"
                            className="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-[#ef4444]"
                        />
                    ) : null}
                </span>
            </button>
        </Tooltip>
    );
}

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
    return (
        <div className="grid grid-cols-[72px_minmax(0,1fr)] gap-3">
            <span className="opacity-50">{label}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words">{value}</span>
        </div>
    );
}

/**
 * 节点是否为 AI 产物 —— 决定 createdAt 该叫「生成日期」还是「加入时间」。
 * 判据用 model（AI 生成时必然写入，导入/裁剪/切图/放大都不会有）。
 */
function isGeneratedNode(node: CanvasNodeData) {
    return Boolean(node.metadata?.model);
}

/** 到秒：生成日期要能区分同一批 / 同一天内的先后，只到「日」看不出顺序。 */
function formatLocalDateTime(iso: string) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString("zh-CN", { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
