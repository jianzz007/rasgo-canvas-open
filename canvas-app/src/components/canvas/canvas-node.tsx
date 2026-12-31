import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Bookmark, CloudUpload, Download, FileCode2, Image as ImageIcon, Music2, Play, Puzzle, RefreshCw, Video } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import { thumbnailUrl, videoPosterUrl } from "@/lib/canvas/thumbnail-url";
import { prefetchOriginalImage } from "@/lib/canvas/prefetch-original-image";
import { downloadCanvasMedia } from "@/services/image-storage";
import { formatBytes } from "@/lib/image-utils";
import { failureMessageKey } from "@/lib/canvas/user-facing-error";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { buildNodeContext } from "@/lib/canvas/plugin-node-context";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasResourceMentionTextarea } from "./canvas-resource-mention-textarea";
import { CanvasNodeLoadingBackdrop } from "./canvas-node-loading-backdrop";
import { CanvasNodeType, type CanvasNodeData, type Position } from "@/types/canvas";
import type { CanvasNodeContext, CanvasPluginHost } from "@/types/canvas-plugin";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { useTranslation } from "react-i18next";

type ResizeCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
const selectionBlue = "#2f80ff";

type CanvasNodeProps = {
    data: CanvasNodeData;
    scale: number;
    /** 稳定 ref：resize 拖拽时读取实时缩放比例，避免为普通未标记节点透传实时 scale 击穿 React.memo。 */
    scaleRef?: React.RefObject<number>;
    isSelected: boolean;
    isRelated: boolean;
    isFocusRelated: boolean;
    isConnectionTarget: boolean;
    isConnecting: boolean;
    showPanel: boolean;
    showImageInfo: boolean;
    mentionReferences?: CanvasResourceReference[];
    pluginHost?: CanvasPluginHost;
    registryVersion?: number;
    renderPanel?: (node: CanvasNodeData) => ReactNode;
    renderNodeContent?: (node: CanvasNodeData) => ReactNode;
    groupChildCount?: number;
    isGroupDropTarget?: boolean;
    onMouseDown: (event: React.MouseEvent, nodeId: string) => void;
    onSelectCapture?: (event: React.MouseEvent, nodeId: string) => void;
    onHoverStart: (nodeId: string) => void;
    onHoverEnd: (nodeId: string) => void;
    onConnectStart: (event: React.MouseEvent, nodeId: string, handleType: "source" | "target") => void;
    onResizeStart: (nodeId: string) => void;
    onResize: (nodeId: string, width: number, height: number, position?: Position) => void;
    onResizeEnd: (nodeId: string) => void;
    onContentChange: (nodeId: string, content: string) => void;
    onTitleChange: (nodeId: string, title: string) => void;
    onRetry?: (node: CanvasNodeData) => void;
    onGenerateImage?: (node: CanvasNodeData) => void;
    onEditSvg?: (node: CanvasNodeData) => void;
    onViewImage?: (node: CanvasNodeData, imageId?: string) => void;
    onContextMenu: (event: React.MouseEvent, nodeId: string) => void;
    /** 老数据补写计时起点（见 LoadingLabel）。 */
    onStartTiming?: (nodeId: string) => void;
    /** 见 NodeContentRendererProps.onVideoNaturalSize。 */
    onVideoNaturalSize?: (nodeId: string, width: number, height: number) => void;
};

type NodeContentRendererProps = {
    node: CanvasNodeData;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    isEditingContent: boolean;
    textareaRef: React.RefObject<HTMLTextAreaElement | null>;
    renderNodeContent?: (node: CanvasNodeData) => ReactNode;
    pluginContext?: CanvasNodeContext | null;
    onContentChange: (nodeId: string, content: string) => void;
    onStopEditing: () => void;
    mentionReferences: CanvasResourceReference[];
    onRetry?: (node: CanvasNodeData) => void;
    onGenerateImage?: (node: CanvasNodeData) => void;
    onEditSvg?: (node: CanvasNodeData) => void;
    groupChildCount: number;
    /** 悬浮下载按钮用：鼠标是否在节点上（与标题栏/连线点同一状态源）。 */
    hovered?: boolean;
    /** 老数据的 loading 节点没有 generationStartedAt 时，挂载补写一次起点（见 LoadingLabel）。 */
    onStartTiming?: (nodeId: string) => void;
    /** 视频卡片自愈：落库的 naturalWidth/Height 可能是 readVideoMeta 的兜底假值（竖片被摆成横卡片），
     *  卡片上的 <video> 真正加载后以实际 videoWidth/Height 回写一次，卡长按 fitNodeSize 重算。 */
    onVideoNaturalSize?: (nodeId: string, width: number, height: number) => void;
};

export const CanvasNode = React.memo(function CanvasNode({
    data,
    scale,
    scaleRef,
    isSelected,
    isRelated,
    isFocusRelated,
    isConnectionTarget,
    isConnecting,
    showPanel,
    showImageInfo,
    mentionReferences = [],
    pluginHost,
    renderPanel,
    renderNodeContent,
    groupChildCount = 0,
    isGroupDropTarget = false,
    onMouseDown,
    onSelectCapture,
    onHoverStart,
    onHoverEnd,
    onConnectStart,
    onResizeStart,
    onResize,
    onResizeEnd,
    onContentChange,
    onTitleChange,
    onRetry,
    onGenerateImage,
    onEditSvg,
    onViewImage,
    onContextMenu,
    onStartTiming,
    onVideoNaturalSize,
}: CanvasNodeProps) {
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const { t } = useTranslation();
    const [hovered, setHovered] = useState(false);
    const definition = getNodeDefinition(data.type);
    const needsPluginContext = Boolean(pluginHost && definition?.Content);
    const pluginContext = useMemo<CanvasNodeContext | null>(() => (needsPluginContext && pluginHost ? buildNodeContext(pluginHost, data, theme, scale, isSelected) : null), [needsPluginContext, pluginHost, data, theme, scale, isSelected]);
    const [isEditingContent, setIsEditingContent] = useState(false);
    const [isEditingTitle, setIsEditingTitle] = useState(false);
    const [titleDraft, setTitleDraft] = useState(data.title || "");
    const hasImageContent = data.type === CanvasNodeType.Image && Boolean(data.metadata?.content || data.metadata?.uploadPreview);
    const hasVideoContent = data.type === CanvasNodeType.Video && Boolean(data.metadata?.content);
    const hasAudioContent = data.type === CanvasNodeType.Audio && Boolean(data.metadata?.content);
    const isGroup = data.type === CanvasNodeType.Group;
    // Nodes with the interaction/move toggle ignore content pointer events in move mode and allow interaction in interactive mode.
    // forceInteractive states such as editing stay interactive, as do empty nodes so their upload and generation actions remain usable.
    const supportsInteractionToggle = Boolean(definition?.interactionToggle);
    const forceInteractive = supportsInteractionToggle ? Boolean(definition?.forceInteractive?.(data)) : false;
    const contentInteractive = !supportsInteractionToggle || forceInteractive || (!data.metadata?.content && !data.metadata?.uploadPreview) ? true : Boolean(data.metadata?.interactive);
    // Transparent nodes such as SVGs blend into the canvas while retaining outlines for selected or related states.
    const transparentBg = Boolean(definition?.transparentBackground);
    const isActive = isConnectionTarget || isSelected || isFocusRelated;
    // 手动标记沿用选中态同一套蓝边（用户指定：标记颜色与点击选中一致）。
    // 与选中态的差别只在于它不是交互态 —— 取消选中后仍然保留，直到再次点击标记按钮。
    const isMarked = Boolean(data.metadata?.marked);
    // 角标按「屏幕尺寸」分档：10% 缩放时节点只剩几十像素，24px 角标会盖住大半张卡，看起来就只剩一个图标。
    // ≥40% 仍是 24px 书签；20–40% 缩到 16px；<20% 只留一枚 10px 蓝点（圆点，不画图标）。
    const markBadgeScreenSize = scale >= 0.4 ? 24 : scale >= 0.2 ? 16 : 10;
    const markBadgeZoom = Math.max(scale, 0.01);
    const markBadgeScale = markBadgeScreenSize / (24 * markBadgeZoom);
    // 以节点右上角为中心落位（一半卡内、一半卡外），缩放补偿后各档都贴在角上，且不压住内容。
    const markBadgeOffset = markBadgeScreenSize / 2 / markBadgeZoom;
    const isCompactMarkBadge = markBadgeScreenSize <= 10;
    const isHighlighted = isActive || isMarked;
    const imageBorderColor = isHighlighted ? selectionBlue : isRelated ? theme.node.muted : "transparent";
    const rootRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const titleInputRef = useRef<HTMLInputElement>(null);
    const resizeRef = useRef({
        isResizing: false,
        corner: "bottom-right" as ResizeCorner,
        startX: 0,
        startY: 0,
        startLeft: 0,
        startTop: 0,
        startWidth: 0,
        startHeight: 0,
        keepRatio: false,
        ratio: 1,
        rafId: 0,
        pending: null as { width: number; height: number; position: Position } | null,
    });

    useEffect(() => {
        setTitleDraft(data.title || "");
    }, [data.title]);

    useEffect(() => {
        if (!isEditingTitle) return;
        titleInputRef.current?.focus();
        titleInputRef.current?.select();
    }, [isEditingTitle]);

    const finishTitleEditing = useCallback(() => {
        const title = titleDraft.trim() || data.title || t("canvas.node.untitled");
        setTitleDraft(title);
        setIsEditingTitle(false);
        if (title !== data.title) onTitleChange(data.id, title);
    }, [data.id, data.title, onTitleChange, t, titleDraft]);

    useEffect(() => {
        if (!isEditingTitle) return;
        const handleOutsidePointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Node && titleInputRef.current?.contains(target)) return;
            finishTitleEditing();
        };
        window.addEventListener("pointerdown", handleOutsidePointerDown, true);
        return () => window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    }, [finishTitleEditing, isEditingTitle]);

    useEffect(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;

        const handleWheel = (event: WheelEvent) => event.stopPropagation();
        textarea.addEventListener("wheel", handleWheel, { passive: false });
        return () => textarea.removeEventListener("wheel", handleWheel);
    }, [data.type, isEditingContent]);

    useEffect(() => {
        if (!isEditingContent) return;
        const textarea = textareaRef.current;
        textarea?.focus();
        textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
    }, [isEditingContent]);

    useEffect(() => {
        if (!isEditingContent) return;

        const handleOutsidePointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (isEditingContent && textareaRef.current?.contains(target)) return;

            setIsEditingContent(false);
        };

        window.addEventListener("pointerdown", handleOutsidePointerDown, true);
        return () => window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    }, [isEditingContent]);

    const handleResizeMove = useCallback(
        (event: MouseEvent) => {
            if (!resizeRef.current.isResizing) return;

            const activeScale = scaleRef?.current || scale || 1;
            const dx = (event.clientX - resizeRef.current.startX) / activeScale;
            const dy = (event.clientY - resizeRef.current.startY) / activeScale;
            const minWidth = 220;
            const minHeight = 160;
            // 等比竖版（ratio<1）的宽度下限按比例折算：死板的 220 作用在短边上会把长边等比顶大
            // （9:16 旧行为最小 220×391，怎么拖都缩不小），折算后 9:16 最小约 124×220；横版行为不变。
            const effMinWidth = resizeRef.current.keepRatio && resizeRef.current.ratio < 1 ? minWidth * resizeRef.current.ratio : minWidth;
            const startRight = resizeRef.current.startLeft + resizeRef.current.startWidth;
            const startBottom = resizeRef.current.startTop + resizeRef.current.startHeight;
            const fromLeft = resizeRef.current.corner.includes("left");
            const fromTop = resizeRef.current.corner.includes("top");
            const rawWidth = Math.max(effMinWidth, resizeRef.current.startWidth + (fromLeft ? -dx : dx));
            const rawHeight = Math.max(minHeight, resizeRef.current.startHeight + (fromTop ? -dy : dy));
            let width = rawWidth;
            let height = rawHeight;
            if (resizeRef.current.keepRatio) {
                const ratio = resizeRef.current.ratio;
                if (Math.abs(dx) >= Math.abs(dy)) {
                    height = width / ratio;
                } else {
                    width = height * ratio;
                }
                if (height < minHeight) {
                    height = minHeight;
                    width = height * ratio;
                }
                if (width < effMinWidth) {
                    width = effMinWidth;
                    height = width / ratio;
                }
            }

            const nextPosition = {
                x: fromLeft ? startRight - width : resizeRef.current.startLeft,
                y: fromTop ? startBottom - height : resizeRef.current.startTop,
            };
            // 命令式预览：拖拽缩放期间直写 DOM 尺寸与 transform，松手再一次性提交 setNodes，
            // 彻底消除每帧 mousemove 引发的整棵画布树重渲染与索引重建。
            resizeRef.current.pending = { width, height, position: nextPosition };
            if (!resizeRef.current.rafId) {
                resizeRef.current.rafId = requestAnimationFrame(() => {
                    resizeRef.current.rafId = 0;
                    const p = resizeRef.current.pending;
                    const el = rootRef.current;
                    if (!p || !el) return;
                    el.style.width = `${p.width}px`;
                    el.style.height = `${p.height}px`;
                    el.style.transform = `translate(${p.position.x}px, ${p.position.y}px)`;
                });
            }
        },
        [scale, scaleRef],
    );

    const handleResizeUp = useCallback(() => {
        if (!resizeRef.current.isResizing) return;
        resizeRef.current.isResizing = false;
        if (resizeRef.current.rafId) {
            cancelAnimationFrame(resizeRef.current.rafId);
            resizeRef.current.rafId = 0;
        }
        window.removeEventListener("mousemove", handleResizeMove);
        window.removeEventListener("mouseup", handleResizeUp);
        const p = resizeRef.current.pending;
        resizeRef.current.pending = null;
        if (p) onResize(data.id, p.width, p.height, p.position);
        onResizeEnd(data.id);
    }, [data.id, handleResizeMove, onResize, onResizeEnd]);

    const handleResizeMouseDown = (event: React.MouseEvent, corner: ResizeCorner) => {
        event.stopPropagation();
        event.preventDefault();
        onResizeStart(data.id);
        resizeRef.current = {
            isResizing: true,
            corner,
            startX: event.clientX,
            startY: event.clientY,
            startLeft: data.position.x,
            startTop: data.position.y,
            startWidth: data.width,
            startHeight: data.height,
            keepRatio: (data.type === CanvasNodeType.Image && !data.metadata?.freeResize) || data.type === CanvasNodeType.Video || Boolean(definition?.keepAspectRatio?.(data)),
            ratio: (data.metadata?.naturalWidth || data.width) / (data.metadata?.naturalHeight || data.height || 1),
            rafId: 0,
            pending: null,
        };
        window.addEventListener("mousemove", handleResizeMove);
        window.addEventListener("mouseup", handleResizeUp);
    };

    useEffect(() => {
        return () => {
            if (resizeRef.current.rafId) cancelAnimationFrame(resizeRef.current.rafId);
            window.removeEventListener("mousemove", handleResizeMove);
            window.removeEventListener("mouseup", handleResizeUp);
        };
    }, [handleResizeMove, handleResizeUp]);

    return (
        <div
            ref={rootRef}
            data-node-id={data.id}
            data-node-marked={isMarked ? "1" : undefined}
            className={`node-element absolute flex select-none flex-col transition-shadow duration-200 ${isGroup ? "z-[5]" : isSelected ? "z-50" : "z-10"}`}
            style={{
                transform: `translate(${data.position.x}px, ${data.position.y}px)`,
                width: data.width,
                height: data.height,
                transition: "box-shadow 200ms ease",
                contain: "layout style",
            }}
            onMouseEnter={() => {
                setHovered(true);
                onHoverStart(data.id);
            }}
            onMouseLeave={() => {
                setHovered(false);
                onHoverEnd(data.id);
            }}
            onMouseDownCapture={(event) => onSelectCapture?.(event, data.id)}
            onContextMenu={(event) => onContextMenu(event, data.id)}
        >
            {(isSelected || hovered || isEditingTitle) && (
                <div className="absolute left-3 right-3 top-[-28px] z-[65] flex items-center overflow-hidden" onMouseDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
                    {isEditingTitle ? (
                        <input
                            ref={titleInputRef}
                            value={titleDraft}
                            maxLength={64}
                            className="h-6 w-full min-w-0 border-0 border-b border-dashed bg-transparent px-0 text-left text-xs font-medium outline-none"
                            style={{ borderColor: theme.node.muted, color: theme.node.text }}
                            onChange={(event) => setTitleDraft(event.target.value)}
                            onBlur={finishTitleEditing}
                            onKeyDown={(event) => {
                                if (event.key === "Enter") finishTitleEditing();
                                if (event.key === "Escape") {
                                    setTitleDraft(data.title || "");
                                    setIsEditingTitle(false);
                                }
                            }}
                        />
                    ) : (
                        <button
                            type="button"
                            className="min-w-0 max-w-full truncate border-b border-dashed border-transparent px-0 py-0.5 text-left text-xs font-medium opacity-75 transition hover:border-current hover:opacity-100"
                            style={{ color: theme.node.text }}
                            title={t("canvas.node.renameHint")}
                            onDoubleClick={(event) => {
                                event.stopPropagation();
                                setIsEditingTitle(true);
                            }}
                        >
                            {data.title || t("canvas.node.untitled")}
                        </button>
                    )}
                </div>
            )}

            <div
                className="relative h-full w-full overflow-visible rounded-2xl border"
                style={{
                    background: isGroup ? (colorTheme === "dark" ? "rgba(26,26,26,0.42)" : "rgba(255,255,255,0.52)") : hasImageContent || hasVideoContent || transparentBg ? "transparent" : theme.node.fill,
                    borderColor: isGroup ? (isGroupDropTarget || isHighlighted ? selectionBlue : theme.node.stroke) : hasImageContent ? imageBorderColor : isHighlighted ? selectionBlue : isRelated ? theme.node.muted : transparentBg ? "transparent" : theme.node.stroke,
                    borderStyle: isGroup ? "dashed" : "solid",
                    // 标记态比选中态更"实"：边框加粗到 2.5px + 外圈淡蓝光晕，配合右上角书签角标一起认。
                    borderWidth: isMarked ? 2.5 : isHighlighted ? 1.5 : 1,
                    boxShadow: isGroupDropTarget
                        ? `0 0 0 2px ${selectionBlue}66, inset 0 0 0 999px ${selectionBlue}10`
                        : isMarked
                          ? `0 0 0 1px ${selectionBlue}55, 0 0 0 4px ${selectionBlue}2a`
                          : isHighlighted
                            ? `0 0 0 1px ${selectionBlue}55, 0 0 0 3px ${selectionBlue}22`
                            : isRelated
                              ? `0 0 0 1px ${theme.node.muted}55, 0 18px 48px rgba(0,0,0,.14)`
                              : undefined,
                }}
                onMouseDown={(event) => onMouseDown(event, data.id)}
                onDoubleClick={(event) => {
                    if (definition?.onDoubleClick && pluginContext) {
                        if (definition.onDoubleClick(pluginContext)) event.stopPropagation();
                        return;
                    }
                    if (data.type === CanvasNodeType.Image && hasImageContent) {
                        // 上传占位期间双击不开大图：那一刻铺的是本地预览（或替换场景下的旧图），
                        // 打开预览层只会让人以为传上去的就是这张。
                        if (data.metadata?.uploading) return;
                        event.stopPropagation();
                        onViewImage?.(data);
                        return;
                    }
                    if (data.type !== CanvasNodeType.Text) return;
                    event.stopPropagation();
                    setIsEditingContent(true);
                }}
            >
                <div
                    className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-[inherit]"
                    style={
                        {
                            background: isGroup ? "transparent" : hasImageContent || hasVideoContent || transparentBg ? "transparent" : theme.node.fill,
                            pointerEvents: contentInteractive ? undefined : "none",
                        } as React.CSSProperties
                    }
                >
                    <NodeContent
                        node={data}
                        theme={theme}
                        isEditingContent={isEditingContent}
                        textareaRef={textareaRef}
                        hovered={hovered}
                        renderNodeContent={renderNodeContent}
                        pluginContext={pluginContext}
                        mentionReferences={mentionReferences}
                        onContentChange={onContentChange}
                        onStopEditing={() => setIsEditingContent(false)}
                        onRetry={onRetry}
                        onGenerateImage={onGenerateImage}
                        onEditSvg={onEditSvg}
                        groupChildCount={groupChildCount}
                        onStartTiming={onStartTiming}
                        onVideoNaturalSize={onVideoNaturalSize}
                    />
                </div>

                {showImageInfo && hasImageContent && !data.metadata?.uploading ? <ImageInfoBar node={data} /> : null}

                {!isGroup && !hasImageContent && !hasVideoContent && !hasAudioContent ? <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12" style={{ background: `linear-gradient(to top, ${theme.canvas.background}66, transparent)` }} /> : null}

                {isSelected || hovered ? (
                    <>
                        <ResizeHandle corner="top-left" onMouseDown={handleResizeMouseDown} />
                        <ResizeHandle corner="top-right" onMouseDown={handleResizeMouseDown} />
                        <ResizeHandle corner="bottom-left" onMouseDown={handleResizeMouseDown} />
                        <ResizeHandle corner="bottom-right" onMouseDown={handleResizeMouseDown} />
                    </>
                ) : null}
            </div>

            {/* 「标记」角标：颜色之外再给一个形状信号，缩到很小、或与选中态叠在一起时也能一眼认出。 */}
            {isMarked ? (
                <div
                    data-node-mark-badge
                    className={`pointer-events-none absolute right-0 top-0 z-[60] flex size-6 items-center justify-center border-2 border-white bg-[#2f80ff] text-white shadow-[0_2px_8px_rgba(0,0,0,.28)] ${isCompactMarkBadge ? "rounded-full" : "rounded-[8px]"}`}
                    style={{
                        // 角标在节点内部，会跟着画布缩放一起变小；按档位反向补偿后屏幕上恒为 24/16/10px。
                        transform: `translate(${markBadgeOffset}px, ${-markBadgeOffset}px) scale(${markBadgeScale})`,
                        transformOrigin: "top right",
                    }}
                    aria-hidden
                >
                    {isCompactMarkBadge ? null : <Bookmark className="size-3.5 fill-current" strokeWidth={2} />}
                </div>
            ) : null}

            {!isGroup && (hovered || isSelected || isConnecting) ? <ConnectionHandleDot side="left" visible onMouseDown={(event) => onConnectStart(event, data.id, "target")} /> : null}
            {!isGroup && (definition?.hasSourceHandle ?? true) && data.type !== CanvasNodeType.Config && (hovered || isSelected || isConnecting) ? <ConnectionHandleDot side="right" visible onMouseDown={(event) => onConnectStart(event, data.id, "source")} /> : null}
            {isGroup && (hovered || isSelected || isConnecting) ? <ConnectionHandleDot side="right" visible title={t("canvas.controls.groupReferenceHint", { count: groupChildCount })} onMouseDown={(event) => onConnectStart(event, data.id, "source")} /> : null}

            {showPanel && !isGroup && renderPanel ? <div className="absolute left-1/2 top-full z-[70] w-[600px] -translate-x-1/2 pt-4">{renderPanel(data)}</div> : null}
        </div>
    );
});

function NodeContent(props: NodeContentRendererProps) {
    if (
        (props.node.type === CanvasNodeType.Config ||
            props.node.type === CanvasNodeType.BatchTable ||
            props.node.type === CanvasNodeType.CharacterCard ||
            props.node.type === CanvasNodeType.Storyboard) &&
        props.renderNodeContent
    ) {
        return props.renderNodeContent(props.node);
    }
    if (props.node.metadata?.status === "loading")
        return (
            <LoadingContent
                kind={
                    props.node.metadata?.superResolving
                        ? "superResolve"
                        : props.node.metadata?.matting
                          ? "matting"
                          : props.node.metadata?.cropping
                            ? "crop"
                            : props.node.type === CanvasNodeType.Video
                              ? "video"
                              : "generate"
                }
                startedAt={props.node.metadata?.generationStartedAt}
                onStartTiming={props.onStartTiming ? () => props.onStartTiming?.(props.node.id) : undefined}
            />
        );
    if (props.node.metadata?.status === "error") return <ErrorContent node={props.node} theme={props.theme} onRetry={props.onRetry} />;

    const Renderer = nodeContentRenderers[props.node.type as CanvasNodeType];
    if (Renderer) return <Renderer {...props} />;

    // Render plugin nodes with their registered renderer, or show the missing-plugin placeholder.
    const definition = getNodeDefinition(props.node.type);
    if (definition?.Content && props.pluginContext) {
        const PluginContent = definition.Content;
        return <PluginContent ctx={props.pluginContext} />;
    }
    return <MissingPluginContent theme={props.theme} type={props.node.type} />;
}

const nodeContentRenderers = {
    [CanvasNodeType.Text]: TextContent,
    [CanvasNodeType.Image]: ImageNodeContent,
    [CanvasNodeType.Config]: EmptyImageContent,
    [CanvasNodeType.Video]: VideoNodeContent,
    [CanvasNodeType.Audio]: AudioNodeContent,
    [CanvasNodeType.Group]: GroupNodeContent,
    [CanvasNodeType.BatchTable]: EmptyImageContent,
    [CanvasNodeType.CharacterCard]: EmptyImageContent,
    [CanvasNodeType.Storyboard]: EmptyImageContent,
} satisfies Record<CanvasNodeType, (props: NodeContentRendererProps) => ReactNode>;

/**
 * 组节点内容：只留一个极淡的铺底（用户 2026-09-21 要求去掉左上角图标+文字、右上角计数、
 * 内部虚线框 —— 批量生成的组只是「视觉容器」，壳本身（:333 的虚线边框 + 半透明底）已经够了，
 * 里面再画一层反而挡住网格里子节点的观感。
 */
function GroupNodeContent() {
    return <div className="pointer-events-none h-full w-full" />;
}

/**
 * 节点加载态的文案种类：普通生成 / AI 超分 / 抠图 / 裁剪（文案不同）。
 * 与 `lib/canvas/loading-progress.ts` 的 `LoadingKind` 是同一个联合类型，
 * 这里重新导出别名只是为了不打断 `canvas-node.tsx` 内部的既有引用。
 */
type LoadingKind = "generate" | "video" | "superResolve" | "matting" | "crop";

/**
 * 生成中节点的内容：整卡铺底的点阵动效 + 估算百分比。
 *
 * 2026-09-20 之前这里是「圆形 spinner + 已用秒数」。换成铺底动效的原因与参数见
 * `生成节点流动背景方案-2026-09-20.md`；改造前的样子存档在
 * `_demo/node-loading-before-spinner.html`。
 *
 * 计时起点仍然取自 `metadata.generationStartedAt`（不是组件挂载时刻）——
 * 节点列表按视口裁剪（`visibleNodes`），拖动画布把节点移出视野会卸载组件、移回来再挂载，
 * 拿挂载时刻当起点就会出现「看到 50s，过一会儿又从 0 开始」。这个语义由
 * `CanvasNodeLoadingBackdrop` 保留。
 *
 * 兜底：老数据没有该字段时，挂载时补一个并回写（`onStartTiming`），此后不再漂移。
 */
function LoadingContent({ kind = "generate", startedAt, onStartTiming }: { kind?: LoadingKind; startedAt?: number; onStartTiming?: () => void }) {
    return <CanvasNodeLoadingBackdrop startedAt={startedAt} kind={kind} onStartTiming={onStartTiming} />;
}

/**
 * 上传中的占位图（`metadata.uploading`）。
 *
 * 本地图其实**已经能显示** —— 地址就在 `metadata.uploadPreview`（本会话的 `blob:`），
 * 所以这里照常把图铺上，**整张卡片**呼吸式闪烁（`animate-pulse` 作用于最外层容器，
 * 连蒙层与文字一起淡入淡出），提示「正在上传」。
 *
 * 为什么闪整卡而不是只闪图标/文字：只闪文字时，一整块静止的图看上去像是**已经传完了**，
 * 用户会以为卡住了。整卡呼吸的观感与「正在搬运」更贴，也一眼能从一堆静止节点里认出来。
 *
 * 与 `LoadingContent`（转圈）的区别是刻意的：转圈表示「本地什么都没有、在等服务器出图」，
 * 而这里本地有图、只是还没同步上去，闪烁比转圈更贴合「正在搬运」的语义。
 * 上传失败时新建的占位节点会被直接移除、替换场景会还原成原节点，所以这里不需要失败态。
 */
function UploadingOverlay() {
    const { t } = useTranslation();
    return (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2" style={{ background: "rgba(0,0,0,.42)" }}>
            <CloudUpload className="size-7 text-white/90" />
            <span className="text-xs font-medium text-white/90">{t("canvas.node.uploading")}</span>
        </div>
    );
}

function ErrorContent({ node, theme, onRetry }: Pick<NodeContentRendererProps, "node" | "theme" | "onRetry">) {
    const { t } = useTranslation();
    // 节点里的 errorDetails 是当时那次请求写进去的，历史节点会带着旧的技术串
    // （如「terminated（UND_ERR_SOCKET…），通常是上游中转站…」）。商业化口径下这些内部词
    // 不能出现在用户可见处，所以渲染前过一道兜底：命中就换成中性文案，没命中原样显示。
    const rawError = node.metadata?.errorDetails;
    const neutralKey = failureMessageKey(rawError);
    const errorText = neutralKey ? t(neutralKey) : rawError || t("canvas.node.failed");
    return (
        <div className="flex max-w-[260px] flex-col items-center gap-3 px-5 text-center">
            <div className="text-xs leading-5 text-red-300">{errorText}</div>
            <button
                type="button"
                className="inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition hover:scale-[1.02]"
                style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                onClick={(event) => {
                    event.stopPropagation();
                    onRetry?.(node);
                }}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <RefreshCw className="size-3.5" />
                {t("canvas.node.retry")}
            </button>
        </div>
    );
}

function MissingPluginContent({ theme, type }: Pick<NodeContentRendererProps, "theme"> & { type: string }) {
    const { t } = useTranslation();
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center" style={{ color: theme.node.placeholder }}>
            <Puzzle className="size-7 opacity-40" />
            <span className="text-sm">{t("canvas.node.missingPlugin")}</span>
            <span className="text-[11px] opacity-70">{t("canvas.node.missingPluginDescription", { type })}</span>
        </div>
    );
}

function TextContent({ node, theme, isEditingContent, textareaRef, mentionReferences, onContentChange, onStopEditing, onGenerateImage }: NodeContentRendererProps) {
    const { t } = useTranslation();
    const fontSize = node.metadata?.fontSize || 14;
    const textStyle = { fontSize: `${fontSize}px`, lineHeight: `${Math.round(fontSize * 1.65)}px`, color: theme.node.text, boxSizing: "border-box" } as React.CSSProperties;

    return (
        <div className="flex h-full w-full flex-col overflow-hidden pt-8">
            {/* 反推卡片不显示「生图」：那个按钮会新建一个 Config 节点并连过来，与反推自身
                「卡片直接带参考图生成」的链路混在一起会看不懂。反推结果节点上照常显示。 */}
            {node.metadata?.reverseSourceNodeId ? null : (
                <button
                    type="button"
                    className="absolute right-3 top-3 z-20 inline-flex h-8 items-center gap-1 rounded-full border px-2.5 text-xs font-medium opacity-90 transition hover:scale-[1.02] hover:opacity-100"
                    style={{ background: theme.toolbar.panel, borderColor: theme.node.stroke, color: theme.node.text }}
                    onClick={(event) => {
                        event.stopPropagation();
                        onGenerateImage?.(node);
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    title={t("canvas.node.generateImage")}
                    aria-label={t("canvas.node.generateImage")}
                >
                    <ImageIcon className="size-3.5" />
                    {t("canvas.node.generate")}
                </button>
            )}
            {isEditingContent ? (
                <CanvasResourceMentionTextarea
                    ref={textareaRef}
                    className="thin-scrollbar block h-full w-full resize-none overflow-y-auto whitespace-pre-wrap break-words border-none bg-transparent pl-4 pr-14 pt-0 pb-4 m-0 font-mono outline-none select-text appearance-none"
                    style={textStyle}
                    value={node.metadata?.content || ""}
                    references={mentionReferences}
                    highlightLabels={false}
                    onChange={(value) => onContentChange(node.id, value)}
                    onBlur={onStopEditing}
                    onKeyDown={(event) => {
                        if (event.key === "Escape") onStopEditing();
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onWheel={(event) => event.stopPropagation()}
                />
            ) : (
                <div
                    className="thin-scrollbar block h-full w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent pl-4 pr-14 pt-0 pb-4 font-mono"
                    style={textStyle}
                    onWheel={(event) => event.stopPropagation()}
                >
                    {node.metadata?.content || <span style={{ color: theme.node.placeholder }}>{t("canvas.node.editText")}</span>}
                </div>
            )}
        </div>
    );
}

function ImageNodeContent(props: NodeContentRendererProps) {
    // 上传占位（metadata.uploading）：铺本地预览图 + 闪烁蒙层，优先于其它任何分支。
    if (props.node.metadata?.uploading) return <UploadingImageContent {...props} />;
    if (!props.node.metadata?.content) return <EmptyImageContent {...props} />;

    return <ImageContent node={props.node} hovered={props.hovered} onEditSvg={props.onEditSvg} />;
}

function EmptyImageContent({ theme }: NodeContentRendererProps) {
    const { t } = useTranslation();
    // 2026-11-14 与空视频/空音频节点统一：裸图标 + text-sm 文案（原来图标带圆角色块、文字小号字距，三种空节点两种长相）。
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.placeholder }}>
            <ImageIcon className="size-7 opacity-35" />
            <span className="text-sm">{t("canvas.node.emptyImage")}</span>
        </div>
    );
}

/** 上传中的图片节点：本地预览图打底 + **整卡**闪烁的「上传中…」蒙层。 */
function UploadingImageContent({ node }: NodeContentRendererProps) {
    const preview = node.metadata?.uploadPreview || node.metadata?.content;
    return (
        <div className="relative h-full w-full animate-pulse overflow-hidden rounded-[inherit]">
            {preview ? <img src={preview} alt={node.title} draggable={false} decoding="async" className="pointer-events-none block h-full w-full select-none object-contain" /> : null}
            <UploadingOverlay />
        </div>
    );
}

function VideoNodeContent({ node, theme, onVideoNaturalSize }: NodeContentRendererProps) {
    const { t } = useTranslation();
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const [hasPlayed, setHasPlayed] = useState(false);
    const [playing, setPlaying] = useState(false);
    const [posterFailed, setPosterFailed] = useState(false);
    const content = node.metadata?.content || "";
    const poster = videoPosterUrl(content, node.metadata?.storageKey, node.metadata?.localOnly);

    useEffect(() => {
        setHasPlayed(false);
        setPlaying(false);
        setPosterFailed(false);
    }, [content, poster]);

    // 落库的宽高可能是 readVideoMeta 的兜底假值（后台标签页/慢隧道下 5s 读不到就空着）——
    // 真正加载后以 videoWidth/Height 为准回写一次，否则竖片会在横卡片里 object-contain 出黑边。
    const handleLoadedMetadata = (event: React.SyntheticEvent<HTMLVideoElement>) => {
        const video = event.currentTarget;
        if (!video.videoWidth || !video.videoHeight) return;
        if (node.metadata?.naturalWidth === video.videoWidth && node.metadata?.naturalHeight === video.videoHeight) return;
        onVideoNaturalSize?.(node.id, video.videoWidth, video.videoHeight);
    };

    const startPlayback = (event: React.MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        setHasPlayed(true);
        setPlaying(true);
        // 已挂载的 <video> 在用户点击手势内同步调用 play()，避免浏览器拦截带声音播放。
        const el = videoRef.current;
        if (el) {
            void el.play().catch(() => {
                setPlaying(false);
            });
        }
    };

    if (!content)
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.placeholder }}>
                <Video className="size-7 opacity-35" />
                <span className="text-sm">{t("canvas.node.emptyVideo")}</span>
            </div>
        );

    const playButton = (
        <button
            type="button"
            aria-label={t("canvas.node.video")}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={startPlayback}
            className="absolute left-1/2 top-1/2 flex size-12 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-black/60 text-white shadow-lg ring-1 ring-white/25 transition hover:scale-105 hover:bg-black/75"
        >
            <Play className="ml-0.5 size-5 fill-current" />
        </button>
    );

    // 有服务端首帧封面且用户尚未首次点播时：仅展示轻量 WebP 封面 + 播放钮，不挂载 <video> 抢占外网隧道流；
    // 封面 404（例如无 ffmpeg 或服务端未重启）自动无缝回退到下方 <video> 首帧预览态。
    if (poster && !hasPlayed && !posterFailed) {
        return (
            <div className="group/vid relative h-full w-full overflow-hidden rounded-[inherit] bg-black">
                <img
                    src={poster}
                    alt={node.title}
                    draggable={false}
                    decoding="async"
                    onError={() => setPosterFailed(true)}
                    onDragStart={(event) => event.preventDefault()}
                    className="pointer-events-none block h-full w-full select-none object-contain"
                />
                {playButton}
            </div>
        );
    }

    // 首次未点播时屏蔽整个 <video> 的指针事件，确保点击/拖拽画面只选中或移动节点；
    // 一旦点播过（hasPlayed），原生 controls 常驻保留（避免暂停后进度条/全屏/音量消失，也避开拖进度条的 pause/seeking 竞态）。
    // 暂停或播完态改为用一层不遮挡底部控制条的透明层（bottom-12 以上）兜住画面主体：
    // 点画面依旧只选中/拖动节点、不会误播，底部控制条保留播放键/进度条/全屏/静音，且不再叠加居中播放钮避免画面杂乱。
    return (
        <div className="group/vid relative h-full w-full overflow-hidden rounded-[inherit] bg-black">
            <video
                ref={videoRef}
                src={content}
                poster={poster && !posterFailed ? poster : undefined}
                controls={hasPlayed}
                autoPlay={hasPlayed && playing}
                playsInline
                preload="metadata"
                onLoadedMetadata={handleLoadedMetadata}
                onPlay={() => setPlaying(true)}
                onPause={(event) => {
                    if (!event.currentTarget.seeking) setPlaying(false);
                }}
                onEnded={() => setPlaying(false)}
                className={`block h-full w-full rounded-[inherit] bg-black object-contain ${hasPlayed ? "" : "pointer-events-none select-none"}`}
                data-canvas-no-zoom={hasPlayed ? "" : undefined}
            />
            {hasPlayed && !playing ? <div className="absolute inset-x-0 top-0 bottom-12 select-none" /> : null}
            {!hasPlayed ? playButton : null}
        </div>
    );
}

function AudioNodeContent({ node, theme }: NodeContentRendererProps) {
    const { t } = useTranslation();
    if (!node.metadata?.content)
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2" style={{ color: theme.node.placeholder }}>
                <Music2 className="size-7 opacity-35" />
                <span className="text-sm">{t("canvas.node.emptyAudio")}</span>
            </div>
        );
    return (
        <div className="flex h-full w-full flex-col justify-center gap-3 px-4" style={{ background: theme.node.fill, color: theme.node.text }}>
            <div className="flex min-w-0 items-center gap-2 text-sm opacity-70">
                <Music2 className="size-4 shrink-0" />
                <span className="truncate">{t("canvas.node.audio")}</span>
            </div>
            <audio src={node.metadata.content} controls preload="metadata" className="w-full" data-canvas-no-zoom />
        </div>
    );
}

function ImageContent({ node, hovered, onEditSvg }: { node: CanvasNodeData; hovered?: boolean; onEditSvg?: (node: CanvasNodeData) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();

    // hover 预热原图（2026-11-24 提速 P0）：用户把鼠标停在哪张图上，就在他双击/下载之前
    // 静默把这张原图拉进浏览器缓存——覆盖的正是「灯箱首开必须现拉整份原图」那一趟。
    // 加 180ms 延迟：鼠标扫过一串节点时不至于把每张都排进队列；只有真正停住的才算数。
    // 只对服务端原图生效（prefetchOriginalImage 内部判形态，blob:/data: 直接忽略）。
    const content = node.metadata?.content;
    useEffect(() => {
        if (!hovered || !content) return;
        const timer = window.setTimeout(() => prefetchOriginalImage(content), 180);
        return () => window.clearTimeout(timer);
    }, [hovered, content]);

    // 下载复用卡内实现（优先命中刚生成/已缓存的本地 Blob 0ms 秒下，未命中走原生流式下载）。
    const download = () => {
        const content = node.metadata?.content;
        if (!content) return;
        const filename = `canvas-image-${node.id}.${node.metadata?.mimeType?.match(/^image[/]([^;]+)/)?.[1]?.replace("jpeg", "jpg") || "png"}`;
        void downloadCanvasMedia({ storageKey: node.metadata?.storageKey, url: content, filename, isImage: true });
    };

    return (
        <div className="h-full w-full overflow-hidden rounded-[inherit]">
            <img
                // 节点只有 ~340px 宽，走服务端缩略图（含已水合本地 blob: 但服务端已存的资产，避免 4K 原图解码撑爆显存）；
                // 原图留给点开预览/下载/参考图。
                src={thumbnailUrl(node.metadata?.content || "", node.metadata?.storageKey, node.metadata?.localOnly)}
                alt={node.title}
                draggable={false}
                decoding="async"
                onDragStart={(event) => event.preventDefault()}
                className={`pointer-events-none block h-full w-full select-none ${node.metadata?.freeResize ? "object-fill" : "object-contain"}`}
            />
            {/* 左上角快捷角标：可编辑 SVG 节点常驻显示入口按钮（与下载同款磨砂样式）；下载按钮仅 hover 挂载避免空闲合成层。 */}
            {node.metadata?.svgUrl || (hovered && node.metadata?.content) ? (
                <div className="absolute left-2.5 top-2.5 z-30 flex items-center gap-1.5">
                    {node.metadata?.svgUrl ? (
                        <button
                            type="button"
                            className="flex size-8 items-center justify-center rounded-lg border shadow-[0_6px_18px_rgba(0,0,0,.22)] backdrop-blur-md transition hover:scale-[1.02]"
                            style={{
                                backgroundColor: "rgba(18, 18, 20, 0.76)",
                                borderColor: "rgba(255, 255, 255, 0.16)",
                                color: "#f5f5f5",
                            }}
                            title={t("canvas.imageTools.svgLayeringTitle")}
                            aria-label={t("canvas.imageTools.svgLayeringTitle")}
                            onMouseDown={(event) => event.stopPropagation()}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                                event.stopPropagation();
                                onEditSvg?.(node);
                            }}
                        >
                            <FileCode2 className="size-3.5" />
                        </button>
                    ) : null}
                    {hovered && node.metadata?.content ? (
                        <button
                            type="button"
                            className="flex size-8 items-center justify-center rounded-lg border shadow-[0_6px_18px_rgba(0,0,0,.22)] backdrop-blur-md transition hover:scale-[1.02]"
                            style={{
                                backgroundColor: "rgba(18, 18, 20, 0.76)",
                                borderColor: "rgba(255, 255, 255, 0.16)",
                                color: "#f5f5f5",
                            }}
                            title={t("common.download")}
                            aria-label={t("common.download")}
                            onMouseDown={(event) => event.stopPropagation()}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                                event.stopPropagation();
                                download();
                            }}
                        >
                            <Download className="size-3.5" />
                        </button>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

function ImageInfoBar({ node }: { node: CanvasNodeData }) {
    const width = Math.round(node.metadata?.naturalWidth || node.width);
    const height = Math.round(node.metadata?.naturalHeight || node.height);
    const size = formatBytes(node.metadata?.bytes || 0);
    return (
        <div className="pointer-events-none absolute bottom-3 right-3 z-40 max-w-[calc(100%-24px)]">
            <span className="max-w-full truncate rounded-md bg-black/70 px-2 py-1 text-[11px] font-medium leading-none text-white">
                {width} x {height}
                {size ? ` · ${size}` : ""}
            </span>
        </div>
    );
}

function ResizeHandle({ corner, onMouseDown }: { corner: ResizeCorner; onMouseDown: (event: React.MouseEvent, corner: ResizeCorner) => void }) {
    const positionClass = {
        "top-left": "-left-[14px] -top-[14px] cursor-nwse-resize",
        "top-right": "-right-[14px] -top-[14px] cursor-nesw-resize",
        "bottom-left": "-bottom-[14px] -left-[14px] cursor-nesw-resize",
        "bottom-right": "-bottom-[14px] -right-[14px] cursor-nwse-resize",
    }[corner];

    return <div className={`absolute z-50 size-7 ${positionClass}`} onMouseDown={(event) => onMouseDown(event, corner)} />;
}

function ConnectionHandleDot({ side, visible, title, onMouseDown }: { side: "left" | "right"; visible: boolean; title?: string; onMouseDown: (event: React.MouseEvent) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <div
            className={`absolute top-1/2 z-30 flex size-12 -translate-y-1/2 cursor-crosshair items-center justify-center transition-opacity duration-150 ${
                side === "left" ? "-left-6" : "-right-6"
            } ${visible ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"}`}
            onMouseDown={onMouseDown}
            title={title}
        >
            <div className="size-3 rounded-full border-2 transition-all hover:scale-125" style={{ background: theme.node.panel, borderColor: theme.node.muted }} />
        </div>
    );
}
