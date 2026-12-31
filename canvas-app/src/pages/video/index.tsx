import {
    BookOpen,
    ChevronDown,
    ClipboardPaste,
    Copy,
    Download,
    FolderPlus,
    History,
    ImagePlus,
    Info,
    LoaderCircle,
    MoreHorizontal,
    Play,
    Plus,
    SlidersHorizontal,
    Sparkles,
    Trash2,
    Upload,
    VideoIcon,
    X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { App, Button, Dropdown, Image, Modal, Segmented, Tooltip, Typography } from "antd";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { AgentChatPromptInput } from "@/components/agent/agent-chat-prompt-input";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CanvasNodeLoadingBackdrop } from "@/components/canvas/canvas-node-loading-backdrop";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
    VideoSettingsPanel,
    videoResolutionLabel,
    videoSecondsLabel,
    videoSizeLabel,
} from "@/components/video-settings-panel";
import { CreditSymbol } from "@/constant/credits";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { nodeModelLabel } from "@/lib/canvas/node-model-label";
import { MEDIA_CARD_GRID_CLASS } from "@/lib/card-grid";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { formatBytes } from "@/lib/image-utils";
import { estimateVideoPoints, videoEstimateFormulaLines } from "@/services/api/credits";
import { subscribeWorkbenchLogChange } from "@/services/workbench-log-store";
import { requireLogin } from "@/stores/use-auth-modal-store";
import { useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import {
    MAX_VIDEO_REFERENCES,
    registerVideoWorkbenchNotifier,
    useVideoWorkbenchStore,
    type GeneratedVideo,
    type VideoGenerationLog,
} from "@/stores/use-video-workbench-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import { isKlingPreviewVideoModel } from "@/lib/video/vendorA-video";
import { maybeMigrateLegacyVideoSeconds, resolvedVideoDurationSeconds, videoModelDefaults } from "@/lib/video/video-model-defaults";

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

/** 卡片悬停纯图标按钮与提示样式：与生图工作台 / 提示词库 / 我的资产保持完全统一。 */
const CARD_ICON_TOOLTIP_COLOR = "rgba(20,20,20,0.95)";
const CARD_ICON_BUTTON_CLASS = "shadow-sm backdrop-blur-md !size-[24px] !min-w-[24px] @[220px]:!size-[26px] @[220px]:!min-w-[26px] !p-0";
const CARD_ICON_BUTTON_STYLE = { background: "rgba(18,18,20,0.74)", color: "#f5f5f5", borderColor: "rgba(255,255,255,0.16)" } as const;
const RESULT_GRID_CLASS = MEDIA_CARD_GRID_CLASS;

export default function VideoPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragDepthRef = useRef(0);
    const effectiveConfig = useEffectiveConfig();
    const canvasTheme = canvasThemes[useThemeStore((state) => state.theme)];
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const userId = useUserStore((state) => state.user?.id);

    const prompt = useVideoWorkbenchStore((state) => state.prompt);
    const references = useVideoWorkbenchStore((state) => state.references);
    const results = useVideoWorkbenchStore((state) => state.results);
    const logs = useVideoWorkbenchStore((state) => state.logs);
    const uploadingReferences = useVideoWorkbenchStore((state) => state.uploadingReferences);
    const priceRules = useVideoWorkbenchStore((state) => state.priceRules);
    const setPrompt = useVideoWorkbenchStore((state) => state.setPrompt);
    const setReferences = useVideoWorkbenchStore((state) => state.setReferences);
    const reorderReferences = useVideoWorkbenchStore((state) => state.reorderReferences);
    const addReferenceBlobs = useVideoWorkbenchStore((state) => state.addReferenceBlobs);
    const addReferenceFromAsset = useVideoWorkbenchStore((state) => state.addReferenceFromAsset);
    const dismissResult = useVideoWorkbenchStore((state) => state.dismissResult);
    const deleteLog = useVideoWorkbenchStore((state) => state.deleteLog);
    const reuseLogInputs = useVideoWorkbenchStore((state) => state.reuseLogInputs);
    const saveResultToAssets = useVideoWorkbenchStore((state) => state.saveResultToAssets);
    const generate = useVideoWorkbenchStore((state) => state.generate);
    const retryResult = useVideoWorkbenchStore((state) => state.retryResult);
    const loadInitial = useVideoWorkbenchStore((state) => state.loadInitial);
    const refreshLogs = useVideoWorkbenchStore((state) => state.refreshLogs);
    const syncUserScope = useVideoWorkbenchStore((state) => state.syncUserScope);

    const [logsOpen, setLogsOpen] = useState(false);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [isReferenceDragActive, setIsReferenceDragActive] = useState(false);
    const [dragRefIndex, setDragRefIndex] = useState<number | null>(null);
    const [dragOverRefIndex, setDragOverRefIndex] = useState<number | null>(null);
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [previewTarget, setPreviewTarget] = useState<{ video: GeneratedVideo; log?: VideoGenerationLog } | null>(null);
    const [detailTarget, setDetailTarget] = useState<{ video: GeneratedVideo; log?: VideoGenerationLog } | null>(null);

    const videoCommand = useWorkbenchAgentStore((state) => state.videoCommand);
    const clearVideoCommand = useWorkbenchAgentStore((state) => state.clearVideoCommand);
    const processedCommandRef = useRef(0);

    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled) === true;
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    useEffect(() => {
        registerVideoWorkbenchNotifier((level, text) => {
            message[level](text);
        });
        return () => registerVideoWorkbenchNotifier(null);
    }, [message]);

    useEffect(() => {
        void loadInitial();
        const unsubscribe = subscribeWorkbenchLogChange((kind) => {
            if (kind === "video") void refreshLogs(false);
        });
        return () => {
            unsubscribe();
        };
    }, [loadInitial, refreshLogs]);

    useEffect(() => {
        syncUserScope(userId);
    }, [syncUserScope, userId]);

    // 老配置里 videoSeconds 仍是出厂值 "6" 时，等待渠道水合后一次性按当前模型默认值补正（持久化标记防重复覆盖手动选择的 6）。
    useEffect(() => {
        maybeMigrateLegacyVideoSeconds(effectiveConfig, (value) => updateConfig("videoSeconds", value));
    }, [effectiveConfig.channels, effectiveConfig.videoSeconds, effectiveConfig.videoModel, effectiveConfig.model, updateConfig]);

    const model = effectiveConfig.videoModel || effectiveConfig.model;
    // 可灵 V4.5 Preview 仅支持文生视频/首帧/首尾帧（1 张=首帧，2 张=首帧+尾帧），参考图上限 2 张。
    const maxReferences = isKlingPreviewVideoModel(model) ? 2 : MAX_VIDEO_REFERENCES;
    const isAuthenticated = Boolean(userId);
    const canGenerate = Boolean(prompt.trim());

    useEffect(() => {
        if (references.length <= maxReferences) return;
        setReferences((value) => value.slice(0, maxReferences));
        message.warning(t("videoWorkbench.referencesTrimmed", { max: maxReferences }));
    }, [maxReferences, references.length, setReferences, message, t]);
    const secondsNum = resolvedVideoDurationSeconds(effectiveConfig.channels, model, effectiveConfig.videoSeconds);
    const totalPoints =
        isAuthenticated && creditsEnabled && priceRules.length
            ? estimateVideoPoints(priceRules, model, effectiveConfig.vquality, secondsNum)
            : 0;
    const creditsInsufficient = isAuthenticated && creditsEnabled && totalPoints > 0 && creditsBalance < totalPoints;
    const estimateLines =
        isAuthenticated && creditsEnabled && priceRules.length
            ? videoEstimateFormulaLines(priceRules, model, effectiveConfig.vquality, secondsNum)
            : [];

    const mentionReferences = useMemo<CanvasResourceReference[]>(
        () =>
            references.map((item, index) => ({
                id: item.id,
                nodeId: item.id,
                kind: "image",
                label: imageReferenceLabel(index),
                title: item.name || imageReferenceLabel(index),
                previewUrl: item.dataUrl,
                active: true,
            })),
        [references],
    );

    const resultVideoIds = useMemo(
        () => new Set(results.map((item) => item.video?.id).filter((id): id is string => Boolean(id))),
        [results],
    );
    const recentVideos = useMemo(
        () => recentLogVideos(logs, Math.max(0, 24 - results.length), resultVideoIds),
        [logs, resultVideoIds, results.length],
    );
    const totalLogVideos = useMemo(() => logs.filter((log) => Boolean(log.video?.url)).length, [logs]);

    const addReferences = async (files?: FileList | File[] | null) => {
        const selected = Array.from(files || []);
        const unsupported = selected.filter((file) => !file.type.startsWith("image/"));
        if (unsupported.length) message.warning(t("videoWorkbench.unsupportedFiles"));
        const imageFiles = selected.filter((file) => file.type.startsWith("image/"));
        if (!imageFiles.length) return 0;
        if (!requireLogin()) return 0;
        const room = Math.max(0, maxReferences - references.length - uploadingReferences);
        if (!room) {
            message.warning(t("imageWorkbench.referencesFull", { max: maxReferences }));
            return 0;
        }
        const accepted = imageFiles.slice(0, room);
        if (accepted.length < imageFiles.length) message.warning(t("imageWorkbench.referencesFull", { max: maxReferences }));
        return addReferenceBlobs(accepted.map((file) => ({ blob: file, name: file.name })));
    };

    const addReferencesFromClipboard = async () => {
        if (!requireLogin()) return;
        if (!window.isSecureContext || !navigator.clipboard?.read) {
            message.info(t("imageWorkbench.clipboardInsecure"));
            return;
        }
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(
                items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))),
            );
            if (!blobs.length) {
                message.error(t("videoWorkbench.clipboardEmpty"));
                return;
            }
            const room = Math.max(0, maxReferences - references.length - uploadingReferences);
            if (!room) {
                message.warning(t("imageWorkbench.referencesFull", { max: maxReferences }));
                return;
            }
            const accepted = blobs.slice(0, room);
            if (accepted.length < blobs.length) message.warning(t("imageWorkbench.referencesFull", { max: maxReferences }));
            const count = await addReferenceBlobs(accepted.map((blob, index) => ({ blob, name: `clipboard-${index + 1}.png` })));
            if (count) message.success(t("videoWorkbench.clipboardAdded", { count }));
        } catch {
            message.error(t("videoWorkbench.clipboardEmpty"));
        }
    };

    // 接收来自 Agent 面板或提示词库的快捷填充/执行指令（支持并发不阻塞）
    useEffect(() => {
        if (!videoCommand || videoCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = videoCommand.nonce;
        clearVideoCommand();
        if (typeof videoCommand.prompt === "string") setPrompt(videoCommand.prompt);
        if (videoCommand.run) void generate(videoCommand.taskId);
    }, [videoCommand, clearVideoCommand, generate, setPrompt]);

    const downloadVideo = (video: GeneratedVideo, index: number) => {
        const ext = video.mimeType?.match(/^video\/([a-z0-9.+-]+)/i)?.[1]?.toLowerCase() || "mp4";
        saveAs(video.url, `video-${index + 1}.${ext}`);
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        setAssetPickerOpen(false);
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            if (references.length + uploadingReferences >= maxReferences) {
                message.warning(t("imageWorkbench.referencesFull", { max: maxReferences }));
                return;
            }
            await addReferenceFromAsset({ title: payload.title, dataUrl: payload.dataUrl });
        } else if (payload.kind === "character") {
            if (payload.dataUrl) {
                if (references.length + uploadingReferences >= maxReferences) {
                    message.warning(t("imageWorkbench.referencesFull", { max: maxReferences }));
                } else {
                    await addReferenceFromAsset({ title: payload.title, dataUrl: payload.dataUrl });
                }
            }
            if (payload.profile.appearance?.trim()) {
                const cur = useVideoWorkbenchStore.getState().prompt;
                setPrompt(cur.trim() ? `${cur.trim()}\n${payload.profile.appearance}` : payload.profile.appearance);
            }
        } else {
            message.warning(t("imageWorkbench.unsupportedAsset"));
        }
    };

    return (
        <div className="@container/wb flex h-full min-h-0 flex-col overflow-hidden bg-[#f7f7f7] text-[#171717] dark:bg-[#101114] dark:text-[#f5f5f5]">
            {/* 与生图工作台 v7.2 严格同构的上下布局：顶部一体合成卡 + 下方「最近生成」卡片墙 */}
            <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 @[640px]/wb:gap-4 @[640px]/wb:p-4 @[1480px]/wb:flex-row @[1480px]/wb:overflow-hidden">
                <section className="shrink-0 overflow-hidden rounded-[12px] border border-black/[0.07] bg-white @[1480px]/wb:flex @[1480px]/wb:h-full @[1480px]/wb:w-[420px] @[1480px]/wb:flex-col @[1840px]/wb:w-[456px] dark:border-white/[0.08] dark:bg-[#18191e]">
                    <div className="flex flex-col gap-3 p-3 pb-2.5 @[640px]/wb:flex-row @[640px]/wb:items-start @[640px]/wb:gap-4 @[640px]/wb:p-4 @[640px]/wb:pb-3 @[1480px]/wb:thin-scrollbar @[1480px]/wb:min-h-0 @[1480px]/wb:flex-1 @[1480px]/wb:flex-col @[1480px]/wb:items-stretch @[1480px]/wb:gap-4 @[1480px]/wb:overflow-y-auto @[1480px]/wb:p-4">
                        {/* 参考图：徽章 n/上限（可灵 V4.5 Preview 为 2，其余 9）+ 固定 4 列拖拽排序网格，2K 左侧控制栏下等比放大铺满栏宽 */}
                        <div className="flex w-full shrink-0 flex-col gap-2 @[640px]/wb:w-[216px] @[1480px]/wb:w-full">
                            <div className="flex items-center justify-between gap-1">
                                <div className="flex items-center gap-1">
                                    <span
                                        title={uploadingReferences > 0 ? t("imageWorkbench.uploadingReferences", { count: uploadingReferences }) : undefined}
                                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-black/[0.08] bg-black/[0.03] px-1.5 text-[11px] tabular-nums text-neutral-500 dark:border-white/[0.09] dark:bg-white/[0.05] dark:text-neutral-400"
                                    >
                                        <ImagePlus className="size-3" />
                                        {references.length} / {maxReferences}
                                        {uploadingReferences > 0 ? <LoaderCircle className="size-3 animate-spin" /> : null}
                                    </span>
                                    {references.length > 1 ? (
                                        <Tooltip title={t("imageWorkbench.clearReferences")}>
                                            <Button
                                                type="text"
                                                size="small"
                                                className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-400 hover:!text-neutral-700 dark:hover:!text-neutral-200"
                                                icon={<Trash2 className="size-3" />}
                                                onClick={() => setReferences([])}
                                                aria-label={t("imageWorkbench.clearReferences")}
                                            />
                                        </Tooltip>
                                    ) : null}
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                    <Tooltip title={t("workbench.clipboard")}>
                                        <Button
                                            type="text"
                                            size="small"
                                            className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500"
                                            icon={<ClipboardPaste className="size-3.5" />}
                                            onClick={() => void addReferencesFromClipboard()}
                                            aria-label={t("workbench.clipboard")}
                                        />
                                    </Tooltip>
                                    <Tooltip title={t("workbench.upload")}>
                                        <Button
                                            type="text"
                                            size="small"
                                            className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500"
                                            icon={<Upload className="size-3.5" />}
                                            onClick={() => requireLogin(() => fileInputRef.current?.click())}
                                            aria-label={t("workbench.upload")}
                                        />
                                    </Tooltip>
                                    <Tooltip title={t("workbench.viewAssets")}>
                                        <Button
                                            type="text"
                                            size="small"
                                            className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500"
                                            icon={<FolderPlus className="size-3.5" />}
                                            onClick={() => requireLogin(() => setAssetPickerOpen(true))}
                                            aria-label={t("workbench.viewAssets")}
                                        />
                                    </Tooltip>
                                </div>
                            </div>
                            <div
                                className={`thin-scrollbar relative grid h-[112px] w-full grid-cols-[repeat(4,46px)] content-start gap-1.5 overflow-x-hidden overflow-y-auto rounded-xl border border-dashed p-1.5 transition-colors @[1480px]/wb:h-auto @[1480px]/wb:min-h-[120px] @[1480px]/wb:max-h-[256px] @[1480px]/wb:grid-cols-4 @[1480px]/wb:gap-2 @[1480px]/wb:p-2 ${
                                    isReferenceDragActive
                                        ? "border-neutral-900 bg-black/[0.03] dark:border-neutral-100 dark:bg-white/[0.05]"
                                        : "border-black/[0.12] dark:border-white/[0.12]"
                                }`}
                                onDragEnter={(event) => {
                                    event.preventDefault();
                                    if (event.dataTransfer.types.includes("application/x-rasgo-video-ref")) return;
                                    dragDepthRef.current += 1;
                                    if (event.dataTransfer.types.includes("Files")) setIsReferenceDragActive(true);
                                }}
                                onDragOver={(event) => {
                                    event.preventDefault();
                                    event.dataTransfer.dropEffect = event.dataTransfer.types.includes("application/x-rasgo-video-ref") ? "move" : "copy";
                                }}
                                onDragLeave={(event) => {
                                    event.preventDefault();
                                    if (event.dataTransfer.types.includes("application/x-rasgo-video-ref")) return;
                                    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                                    if (!dragDepthRef.current) setIsReferenceDragActive(false);
                                }}
                                onDrop={(event) => {
                                    event.preventDefault();
                                    dragDepthRef.current = 0;
                                    setIsReferenceDragActive(false);
                                    if (event.dataTransfer.types.includes("application/x-rasgo-video-ref")) return;
                                    void addReferences(event.dataTransfer.files);
                                }}
                            >
                                {references.length || uploadingReferences > 0 ? (
                                    <>
                                        <Image.PreviewGroup>
                                            {references.map((item, index) => (
                                                <div
                                                    key={item.id}
                                                    draggable
                                                    onDragStart={(event) => {
                                                        event.dataTransfer.effectAllowed = "move";
                                                        event.dataTransfer.setData("application/x-rasgo-video-ref", String(index));
                                                        setDragRefIndex(index);
                                                    }}
                                                    onDragOver={(event) => {
                                                        if (!event.dataTransfer.types.includes("application/x-rasgo-video-ref")) return;
                                                        event.preventDefault();
                                                        event.stopPropagation();
                                                        event.dataTransfer.dropEffect = "move";
                                                        if (dragOverRefIndex !== index) setDragOverRefIndex(index);
                                                    }}
                                                    onDrop={(event) => {
                                                        if (!event.dataTransfer.types.includes("application/x-rasgo-video-ref")) return;
                                                        event.preventDefault();
                                                        event.stopPropagation();
                                                        const from = Number(event.dataTransfer.getData("application/x-rasgo-video-ref"));
                                                        if (Number.isInteger(from)) reorderReferences(from, index);
                                                        setDragRefIndex(null);
                                                        setDragOverRefIndex(null);
                                                    }}
                                                    onDragEnd={() => {
                                                        setDragRefIndex(null);
                                                        setDragOverRefIndex(null);
                                                    }}
                                                    className={`group relative size-[46px] cursor-grab overflow-hidden rounded-md border border-black/[0.08] bg-black/[0.03] transition active:cursor-grabbing @[1480px]/wb:aspect-square @[1480px]/wb:h-auto @[1480px]/wb:w-full dark:border-white/[0.09] dark:bg-white/[0.05] ${
                                                        dragRefIndex === index ? "opacity-50" : ""
                                                    } ${dragOverRefIndex === index && dragRefIndex !== index ? "ring-2 ring-neutral-900 dark:ring-neutral-100" : ""}`}
                                                >
                                                    <Image
                                                        src={thumbnailUrl(item.dataUrl, item.storageKey)}
                                                        alt={item.name}
                                                        loading="lazy"
                                                        decoding="async"
                                                        className="size-full object-cover"
                                                        preview={{ mask: null, src: item.dataUrl }}
                                                        styles={{
                                                            root: { display: "block", width: "100%", height: "100%" },
                                                            image: { width: "100%", height: "100%", objectFit: "cover" },
                                                        }}
                                                    />
                                                    <span className="pointer-events-none absolute left-0.5 top-0.5 rounded bg-black/50 px-1 text-[11px] font-medium leading-4 text-white/90">
                                                        {imageReferenceLabel(index)}
                                                    </span>
                                                    <div className="pointer-events-none absolute inset-0 bg-white/15 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 dark:bg-black/25 [@media(hover:none)]:opacity-100">
                                                        <div className="flex justify-end p-0.5">
                                                            <button
                                                                type="button"
                                                                className="pointer-events-auto grid size-4 cursor-pointer place-items-center rounded-full border shadow-sm backdrop-blur-md transition hover:scale-105 hover:opacity-90"
                                                                style={{
                                                                    backgroundColor: "rgba(18, 18, 20, 0.78)",
                                                                    borderColor: "rgba(255, 255, 255, 0.18)",
                                                                    color: "#f5f5f5",
                                                                }}
                                                                onClick={(event) => {
                                                                    event.stopPropagation();
                                                                    setReferences((value) => value.filter((ref) => ref.id !== item.id));
                                                                }}
                                                                aria-label={t("videoWorkbench.removeImage")}
                                                            >
                                                                <X className="size-2.5" strokeWidth={1.75} />
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>
                                            ))}
                                        </Image.PreviewGroup>
                                        {Array.from({
                                            length: Math.min(uploadingReferences, Math.max(0, maxReferences - references.length)),
                                        }).map((_, index) => (
                                            <div
                                                key={`uploading-${index}`}
                                                className="grid size-[46px] animate-pulse place-items-center rounded-md border border-black/[0.08] bg-black/[0.03] text-neutral-400 @[1480px]/wb:aspect-square @[1480px]/wb:h-auto @[1480px]/wb:w-full dark:border-white/[0.09] dark:bg-white/[0.05]"
                                            >
                                                <LoaderCircle className="size-3.5 animate-spin" />
                                            </div>
                                        ))}
                                        {references.length + uploadingReferences < maxReferences ? (
                                            <button
                                                type="button"
                                                className="grid size-[46px] cursor-pointer place-items-center rounded-md border border-dashed border-black/[0.14] text-neutral-400 transition hover:border-neutral-400 hover:text-neutral-600 @[1480px]/wb:aspect-square @[1480px]/wb:h-auto @[1480px]/wb:w-full dark:border-white/[0.14] dark:hover:border-white/30 dark:hover:text-neutral-200"
                                                onClick={() => requireLogin(() => fileInputRef.current?.click())}
                                                aria-label={t("workbench.upload")}
                                            >
                                                <Plus className="size-3.5" />
                                            </button>
                                        ) : null}
                                    </>
                                ) : (
                                    <button
                                        type="button"
                                        className="absolute inset-0 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg text-neutral-400 transition hover:text-neutral-600 dark:hover:text-neutral-300"
                                        onClick={() => requireLogin(() => fileInputRef.current?.click())}
                                    >
                                        <span className="grid size-7 place-items-center rounded-full border border-current">
                                            <Plus className="size-4" strokeWidth={1.75} />
                                        </span>
                                        <span className="text-xs leading-4">
                                            {isReferenceDragActive ? t("videoWorkbench.dropReferences") : t("imageWorkbench.pickReference")}
                                        </span>
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* 提示词：常规屏 112px，2K 左侧控制栏下自然加高至舒适输入区 */}
                        <div className="flex min-w-0 flex-1 flex-col gap-2 @[1480px]/wb:flex-none">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs text-neutral-500">{t("workbench.prompt")}</span>
                                <div className="flex items-center gap-1.5">
                                    {prompt.trim() ? (
                                        <Tooltip title={t("imageWorkbench.clearPrompt")}>
                                            <Button
                                                type="text"
                                                size="small"
                                                className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-400 hover:!text-neutral-700 dark:hover:!text-neutral-200"
                                                icon={<X className="size-3.5" />}
                                                onClick={() => setPrompt("")}
                                                aria-label={t("imageWorkbench.clearPrompt")}
                                            />
                                        </Tooltip>
                                    ) : null}
                                    <Tooltip title={t("workbench.viewPrompts")}>
                                        <Button
                                            type="text"
                                            size="small"
                                            className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500"
                                            icon={<BookOpen className="size-3.5" />}
                                            onClick={() => setPromptDialogOpen(true)}
                                            aria-label={t("workbench.viewPrompts")}
                                        />
                                    </Tooltip>
                                </div>
                            </div>
                            <div className="h-[112px] @[1480px]/wb:h-auto">
                                <AgentChatPromptInput
                                    value={prompt}
                                    placeholder={t("videoWorkbench.promptPlaceholder")}
                                    theme={canvasTheme}
                                    onChange={setPrompt}
                                    onAddFiles={(files) => void addReferences(files)}
                                    mentionReferences={mentionReferences}
                                    allowSkills={false}
                                    menuPlacement="bottom"
                                    emptyMentionAction={{
                                        label: t("imageWorkbench.uploadNewImage"),
                                        onSelect: () => requireLogin(() => fileInputRef.current?.click()),
                                    }}
                                    editorClassName="thin-scrollbar h-[112px] min-h-[112px] max-h-[112px] w-full overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-black/[0.08] bg-transparent px-3 py-2 text-sm leading-6 outline-none @[1480px]/wb:h-auto @[1480px]/wb:min-h-[176px] @[1480px]/wb:max-h-[280px] @[1480px]/wb:px-3.5 @[1480px]/wb:py-2.5 @[1480px]/wb:text-[15px] dark:border-white/[0.09]"
                                    placeholderClassName="left-3 top-2 text-sm leading-6 @[1480px]/wb:left-3.5 @[1480px]/wb:top-2.5 @[1480px]/wb:text-[15px]"
                                    onSubmit={() => {
                                        if (canGenerate && !creditsInsufficient) {
                                            if (!requireLogin()) return;
                                            void generate();
                                        }
                                    }}
                                />
                            </div>
                        </div>

                        {/* 2K 宽屏左栏直显模型与全部视频参数（复用现有设置面板，无分割线，模型框与其他表单控件统一） */}
                        <div className="hidden @[1480px]/wb:flex @[1480px]/wb:flex-col @[1480px]/wb:gap-3.5">
                            <ModelPicker
                                config={effectiveConfig}
                                value={model}
                                fullWidth
                                variant="outline"
                                onChange={(value) => {
                                    updateConfig("videoModel", value);
                                    const defaults = videoModelDefaults(effectiveConfig.channels, value);
                                    if (defaults.videoSeconds) updateConfig("videoSeconds", defaults.videoSeconds);
                                    if (defaults.vquality) updateConfig("vquality", defaults.vquality);
                                    if (defaults.videoRefMode) updateConfig("videoRefMode", defaults.videoRefMode);
                                    if (defaults.videoGenerateAudio) updateConfig("videoGenerateAudio", defaults.videoGenerateAudio);
                                }}
                                capability="video"
                                modelScope="builtin"
                                plainLabel
                                className="!h-10 !rounded-xl !border-black/[0.08] !bg-black/[0.025] !px-3 !text-[13px] hover:!bg-black/[0.045] dark:!border-white/[0.1] dark:!bg-white/[0.04] dark:hover:!bg-white/[0.07]"
                                onMissingConfig={() => requireLogin(() => openConfigDialog(false))}
                            />
                            <VideoSettingsPanel
                                config={effectiveConfig}
                                model={model}
                                onConfigChange={(key, value) => updateConfig(key, value)}
                                theme={canvasTheme}
                                showTitle={false}
                                className="w-full space-y-3"
                            />
                        </div>
                    </div>

                    {/* 2K 宽屏左栏底部固定生成条 */}
                    <div className="hidden shrink-0 items-center gap-3 border-t border-black/[0.06] px-4 py-3.5 @[1480px]/wb:flex dark:border-white/[0.07]">
                        {isAuthenticated && creditsEnabled && totalPoints > 0 ? (
                            <Tooltip
                                color={CARD_ICON_TOOLTIP_COLOR}
                                title={
                                    <span className="whitespace-pre-line text-white">
                                        {[
                                            ...(creditsInsufficient ? [t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance })] : []),
                                            ...(estimateLines.length ? estimateLines : creditsInsufficient ? [] : [`${videoResolutionLabel(effectiveConfig.vquality, model)} · ${videoSecondsLabel(effectiveConfig.videoSeconds, model)}`]),
                                        ].join("\n")}
                                    </span>
                                }
                            >
                                <span
                                    className={`inline-flex shrink-0 cursor-default items-center gap-1 whitespace-nowrap text-sm font-semibold tabular-nums ${
                                        creditsInsufficient ? "text-red-500" : "text-neutral-700 dark:text-neutral-200"
                                    }`}
                                >
                                    <CreditSymbol className="text-[13px] leading-none opacity-85" />
                                    <span>{totalPoints}</span>
                                </span>
                            </Tooltip>
                        ) : null}
                        <button
                            type="button"
                            onClick={() => {
                                if (!requireLogin()) return;
                                void generate();
                            }}
                            disabled={!canGenerate || creditsInsufficient}
                            title={
                                creditsInsufficient
                                    ? t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance })
                                    : undefined
                            }
                            style={
                                !canGenerate || creditsInsufficient
                                    ? isDark
                                        ? { background: "rgba(115,115,115,.18)", color: "rgba(163,163,163,.9)", cursor: "not-allowed" }
                                        : { background: "rgba(23,23,23,.08)", color: "rgba(115,115,115,.85)", cursor: "not-allowed" }
                                    : isDark
                                      ? { background: "#f5f5f5", color: "#171717", cursor: "pointer" }
                                      : { background: "#171717", color: "#fafafa", cursor: "pointer" }
                            }
                            className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-full px-5 text-[13.5px] font-semibold transition hover:opacity-90 active:scale-[0.99]"
                        >
                            <Sparkles className="size-3.5" />
                            <span className="whitespace-nowrap">{t("workbench.generate")}</span>
                        </button>
                    </div>

                    <div className="@[1480px]/wb:hidden">
                        <VideoComposerBar
                            config={effectiveConfig}
                            model={model}
                            updateConfig={updateConfig}
                            openConfigDialog={(promptContinue) => requireLogin(() => openConfigDialog(promptContinue))}
                            theme={canvasTheme}
                            totalPoints={totalPoints}
                            estimateLines={estimateLines}
                            creditsEnabled={isAuthenticated && creditsEnabled}
                            creditsBalance={creditsBalance}
                            canGenerate={canGenerate}
                            onGenerate={() => {
                                if (!requireLogin()) return;
                                void generate();
                            }}
                        />
                    </div>
                </section>

                {/* 下方「最近生成」卡片墙（2K 下转为右侧满高画廊） */}
                <section className="flex flex-col rounded-[12px] border border-black/[0.07] bg-white @[640px]/wb:min-h-[300px] @[640px]/wb:flex-1 @[640px]/wb:overflow-hidden @[1480px]/wb:h-full @[1480px]/wb:min-h-0 @[1480px]/wb:min-w-0 dark:border-white/[0.08] dark:bg-[#18191e]">
                    <div className="flex shrink-0 items-center justify-between gap-3 px-3 pb-1 pt-3 @[640px]/wb:px-4 @[640px]/wb:pt-3.5">
                        <h2 className="min-w-0 truncate text-sm font-semibold">{t("workbench.recent")}</h2>
                        <button
                            type="button"
                            onClick={() => setLogsOpen(true)}
                            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-black/[0.03] px-2.5 text-xs font-medium text-neutral-700 transition hover:bg-black/[0.06] hover:text-neutral-900 active:scale-[0.98] dark:border-white/[0.09] dark:bg-white/[0.055] dark:text-neutral-300 dark:hover:bg-white/[0.10] dark:hover:text-neutral-100"
                        >
                            <History className="size-3.5 shrink-0 opacity-70" />
                            <span className="whitespace-nowrap">{t("workbench.viewAll")}</span>
                            {totalLogVideos ? (
                                <span className="rounded-full bg-black/[0.06] px-1.5 py-px text-[11px] font-semibold leading-4 tabular-nums text-neutral-600 dark:bg-white/[0.1] dark:text-neutral-300">
                                    {totalLogVideos}
                                </span>
                            ) : null}
                        </button>
                    </div>
                    <div className="thin-scrollbar p-3 pt-2 @[640px]/wb:min-h-0 @[640px]/wb:flex-1 @[640px]/wb:overflow-y-auto @[640px]/wb:p-4 @[640px]/wb:pt-2.5">
                        {results.length || recentVideos.length ? (
                            <div className={RESULT_GRID_CLASS}>
                                {results.map((result, index) => {
                                    const vid = result.video;
                                    const owningLog =
                                        (result.logId ? logs.find((item) => item.id === result.logId) : undefined) ||
                                        (vid ? logs.find((item) => item.video?.id === vid.id) : undefined);
                                    return result.status === "success" && vid ? (
                                        <ResultVideoCard
                                            key={result.id}
                                            video={vid}
                                            log={owningLog}
                                            index={index}
                                            onPreview={() => setPreviewTarget({ video: vid, log: owningLog })}
                                            onDownload={() => downloadVideo(vid, index)}
                                            onSaveAsset={() => requireLogin(() => saveResultToAssets(vid, owningLog?.prompt))}
                                            onInfo={() => setDetailTarget({ video: vid, log: owningLog })}
                                            onReuse={owningLog ? () => reuseLogInputs(owningLog) : undefined}
                                            onDelete={owningLog ? () => deleteLog(owningLog) : () => dismissResult(result.id)}
                                        />
                                    ) : result.status === "failed" ? (
                                        <FailedVideoCard
                                            key={result.id}
                                            error={result.error || t("workbench.generationFailed")}
                                            onRetry={() => void retryResult(result.id)}
                                            onDismiss={() => dismissResult(result.id)}
                                        />
                                    ) : (
                                        <PendingVideoCard
                                            key={result.id}
                                            startedAt={result.startedAt}
                                        />
                                    );
                                })}
                                {recentVideos.map(({ video, log, index }) => (
                                    <ResultVideoCard
                                        key={`${log.id}-${video.id}`}
                                        video={video}
                                        log={log}
                                        index={index}
                                        onPreview={() => setPreviewTarget({ video, log })}
                                        onDownload={() => downloadVideo(video, index)}
                                        onSaveAsset={() => requireLogin(() => saveResultToAssets(video, log.prompt))}
                                        onInfo={() => setDetailTarget({ video, log })}
                                        onReuse={() => reuseLogInputs(log)}
                                        onDelete={() => deleteLog(log)}
                                    />
                                ))}
                            </div>
                        ) : (
                            <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 text-neutral-400">
                                <span className="flex size-12 items-center justify-center rounded-full bg-black/[0.04] text-neutral-400 dark:bg-white/[0.055] dark:text-neutral-400">
                                    <VideoIcon className="size-6" strokeWidth={1.5} />
                                </span>
                                <span className="text-[13px] text-neutral-500">{t("videoWorkbench.empty")}</span>
                            </div>
                        )}
                    </div>
                </section>
            </div>

            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => {
                    void addReferences(event.target.files);
                    event.target.value = "";
                }}
            />

            {/* 全部记录弹窗（按日期分组，与生图工作台同款） */}
            <Modal
                title={t("workbench.logs")}
                open={logsOpen}
                onCancel={() => setLogsOpen(false)}
                footer={null}
                width={880}
                centered
            >
                <div className="thin-scrollbar h-[62dvh] overflow-y-auto pr-1">
                    <VideoLogPanel
                        logs={logs}
                        onPreview={(video, log) => setPreviewTarget({ video, log })}
                        onDownload={downloadVideo}
                        onSaveAsset={(video, log) => requireLogin(() => saveResultToAssets(video, log.prompt))}
                        onInfo={(video, log) => setDetailTarget({ video, log })}
                        onReuse={(log) => {
                            reuseLogInputs(log);
                            setLogsOpen(false);
                        }}
                        onDelete={deleteLog}
                    />
                </div>
            </Modal>

            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} />
            <AssetPickerModal
                open={assetPickerOpen}
                defaultTab="my-assets"
                onInsert={(payload) => void insertPickedAsset(payload)}
                onClose={() => setAssetPickerOpen(false)}
            />

            {/* 视频高清预览播放弹窗 */}
            <Modal
                title={previewTarget?.log?.title || t("videoWorkbench.resultTitle")}
                open={Boolean(previewTarget)}
                onCancel={() => setPreviewTarget(null)}
                footer={null}
                width={880}
                centered
                destroyOnHidden
            >
                {previewTarget ? (
                    <div className="flex flex-col gap-3">
                        <video
                            src={previewTarget.video.url}
                            controls
                            autoPlay
                            playsInline
                            className="max-h-[68vh] w-full rounded-xl bg-black object-contain"
                        />
                        <div className="flex items-center justify-between gap-3">
                            <span className="min-w-0 truncate text-xs text-neutral-500 dark:text-neutral-400">
                                {previewTarget.log?.prompt || `${previewTarget.video.width} × ${previewTarget.video.height}`}
                            </span>
                            <div className="flex shrink-0 items-center gap-2">
                                <Button
                                    size="small"
                                    icon={<FolderPlus className="size-3.5" />}
                                    onClick={() => requireLogin(() => saveResultToAssets(previewTarget.video, previewTarget.log?.prompt))}
                                >
                                    {t("common.addToAssets")}
                                </Button>
                                <Button
                                    size="small"
                                    type="primary"
                                    icon={<Download className="size-3.5" />}
                                    onClick={() => downloadVideo(previewTarget.video, 0)}
                                >
                                    {t("common.download")}
                                </Button>
                            </div>
                        </div>
                    </div>
                ) : null}
            </Modal>

            <VideoResultInfoModal target={detailTarget} open={Boolean(detailTarget)} onClose={() => setDetailTarget(null)} />
        </div>
    );
}

/** 合成卡底部参数 chips 行：严格对齐生图工作台 ComposerBar（幽灵胶囊 + 实时积分 + 非阻塞开始生成按钮）。 */
function VideoComposerBar({
    config,
    model,
    updateConfig,
    openConfigDialog,
    theme,
    totalPoints,
    estimateLines,
    creditsEnabled,
    creditsBalance,
    canGenerate,
    onGenerate,
}: {
    config: AiConfig;
    model: string;
    updateConfig: UpdateAiConfig;
    openConfigDialog: (shouldPromptContinue?: boolean) => void;
    theme: CanvasTheme;
    totalPoints: number;
    estimateLines: string[];
    creditsEnabled: boolean;
    creditsBalance: number;
    canGenerate: boolean;
    onGenerate: () => void;
}) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [settingsOpen, setSettingsOpen] = useState(false);

    const resLabel = videoResolutionLabel(config.vquality, model);
    const sizeLabel = videoSizeLabel(config.size, model);
    const secLabel = videoSecondsLabel(config.videoSeconds, model);
    const insufficient = creditsEnabled && totalPoints > 0 && creditsBalance < totalPoints;

    const chipClass =
        "inline-flex h-7 shrink-0 cursor-pointer items-center gap-[3px] rounded-full border border-transparent bg-transparent px-1.5 text-[11px] text-neutral-600 transition-colors outline-none hover:bg-black/5 hover:text-neutral-900 data-[state=open]:bg-black/5 data-[state=open]:ring-2 data-[state=open]:ring-ring/20 dark:text-neutral-300 dark:hover:bg-white/10 dark:hover:text-neutral-100 dark:data-[state=open]:bg-white/10 @[640px]/wb:h-8 @[640px]/wb:gap-1.5 @[640px]/wb:px-2.5 @[640px]/wb:text-xs";

    return (
        <div className="px-3 pb-3 pt-1 @[640px]/wb:px-4 @[640px]/wb:pb-3.5 @[640px]/wb:pt-0.5">
            <div className="flex flex-col gap-2 @[640px]/wb:flex-row @[640px]/wb:flex-wrap @[640px]/wb:items-center @[640px]/wb:gap-2">
                <div className="flex min-w-0 shrink-0 items-center gap-1 @[640px]/wb:gap-1.5">
                    <ModelPicker
                        config={config}
                        value={model}
                        onChange={(value) => {
                            updateConfig("videoModel", value);
                            const defaults = videoModelDefaults(config.channels, value);
                            if (defaults.videoSeconds) updateConfig("videoSeconds", defaults.videoSeconds);
                            if (defaults.vquality) updateConfig("vquality", defaults.vquality);
                            if (defaults.videoRefMode) updateConfig("videoRefMode", defaults.videoRefMode);
                            if (defaults.videoGenerateAudio) updateConfig("videoGenerateAudio", defaults.videoGenerateAudio);
                        }}
                        capability="video"
                        modelScope="builtin"
                        plainLabel
                        className="!h-7 !w-auto !min-w-0 !shrink-0 !overflow-hidden !max-w-[160px] !min-w-[112px] !gap-1 !px-2 !text-[11px] @[640px]/wb:!h-8 @[640px]/wb:!max-w-[240px] @[640px]/wb:!min-w-0 @[640px]/wb:!gap-1.5 @[640px]/wb:!px-3 @[640px]/wb:!text-xs"
                        onMissingConfig={() => openConfigDialog(false)}
                    />
                    <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
                        <PopoverTrigger asChild>
                            <button type="button" className={chipClass} aria-label={t("workbench.settings")}>
                                <SlidersHorizontal className="size-3 shrink-0 opacity-60" />
                                <span className="whitespace-nowrap">{resLabel}</span>
                                <span className="opacity-30">·</span>
                                <span className="max-w-[84px] truncate whitespace-nowrap">{sizeLabel}</span>
                                <span className="opacity-30">·</span>
                                <span className="whitespace-nowrap">{secLabel}</span>
                                <ChevronDown className="size-2.5 opacity-40 @[640px]/wb:size-3" />
                            </button>
                        </PopoverTrigger>
                        <PopoverContent
                            side="bottom"
                            align="start"
                            sideOffset={6}
                            className="thin-scrollbar w-[332px] max-w-[calc(100vw-24px)] overflow-y-auto p-3"
                            style={{ maxHeight: "min(560px, calc(var(--radix-popover-content-available-height) - 12px))" }}
                        >
                            <VideoSettingsPanel
                                config={config}
                                model={model}
                                onConfigChange={(key, value) => updateConfig(key, value)}
                                theme={theme}
                                showTitle={false}
                                className="space-y-3"
                            />
                        </PopoverContent>
                    </Popover>
                </div>

                <div className="flex shrink-0 items-center justify-end gap-2.5 @[640px]/wb:ml-auto">
                    {creditsEnabled && totalPoints > 0 ? (
                        <Tooltip
                            color={CARD_ICON_TOOLTIP_COLOR}
                            title={
                                <span className="whitespace-pre-line text-white">
                                    {[
                                        ...(insufficient ? [t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance })] : []),
                                        ...(estimateLines.length ? estimateLines : insufficient ? [] : [`${resLabel} · ${secLabel}`]),
                                    ].join("\n")}
                                </span>
                            }
                        >
                            <span
                                className={`inline-flex shrink-0 cursor-default items-center gap-1 whitespace-nowrap text-sm font-semibold tabular-nums ${
                                    insufficient ? "text-red-500" : "text-neutral-700 dark:text-neutral-200"
                                }`}
                            >
                                <CreditSymbol className="text-[13px] leading-none opacity-85" />
                                <span>{totalPoints}</span>
                            </span>
                        </Tooltip>
                    ) : null}
                    <button
                        type="button"
                        onClick={onGenerate}
                        disabled={!canGenerate || insufficient}
                        title={
                            insufficient
                                ? t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance })
                                : undefined
                        }
                        style={
                            !canGenerate || insufficient
                                ? isDark
                                    ? { background: "rgba(115,115,115,.18)", color: "rgba(163,163,163,.9)", cursor: "not-allowed" }
                                    : { background: "rgba(23,23,23,.08)", color: "rgba(115,115,115,.85)", cursor: "not-allowed" }
                                : isDark
                                  ? { background: "#f5f5f5", color: "#171717", cursor: "pointer" }
                                  : { background: "#171717", color: "#fafafa", cursor: "pointer" }
                        }
                        className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full px-4 text-[13px] font-semibold transition hover:opacity-90 active:scale-[0.98] @[640px]/wb:px-5"
                    >
                        <Sparkles className="size-3.5" />
                        <span className="whitespace-nowrap">{t("workbench.generate")}</span>
                    </button>
                </div>
            </div>
        </div>
    );
}

function ResultVideoCard({
    video,
    log,
    caption,
    roundedClass = "rounded-xl",
    onPreview,
    onDownload,
    onSaveAsset,
    onInfo,
    onReuse,
    onDelete,
}: {
    video: GeneratedVideo;
    log?: VideoGenerationLog;
    index: number;
    caption?: string;
    roundedClass?: string;
    onPreview: () => void;
    onDownload: () => void;
    onSaveAsset: () => void;
    onInfo: () => void;
    onReuse?: () => void;
    onDelete?: () => void;
}) {
    const { modal } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const videoRef = useRef<HTMLVideoElement>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    const [hovered, setHovered] = useState(false);
    const showOverlay = hovered || menuOpen;

    const handleMouseEnter = () => {
        setHovered(true);
        const el = videoRef.current;
        if (el) {
            el.play().catch(() => {});
        }
    };

    const handleMouseLeave = () => {
        setHovered(false);
        const el = videoRef.current;
        if (el) {
            el.pause();
            try {
                el.currentTime = 0;
            } catch {
                /* 忽略尚未就绪 */
            }
        }
    };

    const handleMenuDelete = () => {
        if (!onDelete) return;
        setMenuOpen(false);
        modal.confirm({
            title: t("imageWorkbench.deleteLogTitle", { defaultValue: "删除这条记录？" }),
            content: t("imageWorkbench.deleteLogDescription", { defaultValue: "删除后将无法恢复该生成记录。" }),
            okText: t("common.delete"),
            cancelText: t("common.cancel"),
            okButtonProps: { danger: true },
            centered: true,
            onOk: onDelete,
        });
    };

    const menuButtonClass =
        "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] font-medium text-neutral-700 transition hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-white/[0.08]";

    const overlay = `pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-end bg-gradient-to-t from-black/60 via-black/15 to-transparent p-2.5 pt-8 transition-opacity duration-200 ${
        showOverlay ? "opacity-100" : "opacity-100 [@media(hover:hover)]:opacity-0"
    } [@media(hover:none)]:opacity-100`;
    const actionBarInteraction = showOverlay ? "pointer-events-auto" : "pointer-events-auto [@media(hover:hover)]:pointer-events-none";

    return (
        <div
            onClick={onPreview}
            onMouseEnter={handleMouseEnter}
            onMouseMove={() => {
                if (!hovered) setHovered(true);
            }}
            onMouseLeave={handleMouseLeave}
            className={`group @container relative aspect-square cursor-pointer overflow-hidden ${roundedClass} border border-black/[0.08] bg-black dark:border-white/[0.08]`}
        >
            <video
                ref={videoRef}
                src={video.url}
                muted
                loop
                playsInline
                preload="metadata"
                className="size-full object-cover"
            />

            {/* 静默态轻柔播放标志（悬停预览播放时自然隐去） */}
            <span
                className={`pointer-events-none absolute left-2 top-2 z-10 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium backdrop-blur-md transition-opacity duration-150 ${
                    hovered ? "opacity-0" : "opacity-100"
                }`}
                style={CARD_ICON_BUTTON_STYLE}
            >
                <Play className="size-2.5 fill-current" />
                {log?.seconds ? <span>{videoSecondsLabel(log.seconds, log.model)}</span> : null}
            </span>

            {caption ? (
                <span
                    className={`pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/75 via-black/40 to-transparent px-2 pb-1.5 pt-6 text-[10px] leading-tight text-white/90 transition-opacity duration-150 ${
                        showOverlay ? "opacity-0" : "opacity-100"
                    } [@media(hover:none)]:opacity-0`}
                >
                    {caption}
                </span>
            ) : null}

            <div className={overlay} onClick={(event) => event.stopPropagation()}>
                <div className={`flex items-center gap-2 @[220px]:gap-2.5 ${actionBarInteraction}`}>
                    <Tooltip title={t("common.download")} color={CARD_ICON_TOOLTIP_COLOR}>
                        <Button
                            size="small"
                            shape="round"
                            className={CARD_ICON_BUTTON_CLASS}
                            style={CARD_ICON_BUTTON_STYLE}
                            icon={<Download className="size-3.5" />}
                            onClick={(event) => {
                                event.stopPropagation();
                                onDownload();
                            }}
                            aria-label={t("common.download")}
                        />
                    </Tooltip>
                    <Tooltip title={t("common.addToAssets", { defaultValue: "加入我的资产" })} color={CARD_ICON_TOOLTIP_COLOR}>
                        <Button
                            size="small"
                            shape="round"
                            className={CARD_ICON_BUTTON_CLASS}
                            style={CARD_ICON_BUTTON_STYLE}
                            icon={<FolderPlus className="size-3.5" />}
                            onClick={(event) => {
                                event.stopPropagation();
                                onSaveAsset();
                            }}
                            aria-label={t("common.addToAssets", { defaultValue: "加入我的资产" })}
                        />
                    </Tooltip>
                    <Dropdown
                        trigger={["click"]}
                        placement="topRight"
                        open={menuOpen}
                        onOpenChange={setMenuOpen}
                        popupRender={() => (
                            <div
                                className="w-[144px] rounded-xl border border-neutral-200/90 p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.22)] backdrop-blur-xl dark:border-white/10 dark:shadow-[0_12px_32px_rgba(0,0,0,0.48)]"
                                style={{ backgroundColor: isDark ? "rgba(28, 28, 30, 0.96)" : "rgba(255, 255, 255, 0.96)" }}
                                onClick={(event) => event.stopPropagation()}
                            >
                                {onReuse ? (
                                    <button
                                        type="button"
                                        className={menuButtonClass}
                                        onClick={() => {
                                            setMenuOpen(false);
                                            onReuse();
                                        }}
                                    >
                                        <Copy className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("imageWorkbench.reusePrompt", { defaultValue: "复用提示词" })}</span>
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    className={menuButtonClass}
                                    onClick={() => {
                                        setMenuOpen(false);
                                        onInfo();
                                    }}
                                >
                                    <Info className="size-3.5 shrink-0 opacity-75" />
                                    <span>{t("canvas.nodeToolbar.nodeInfo", { defaultValue: "节点信息" })}</span>
                                </button>
                                {onDelete ? (
                                    <>
                                        <div className="my-1 h-px bg-black/[0.06] dark:bg-white/[0.08]" />
                                        <button
                                            type="button"
                                            className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] font-medium text-red-500 transition hover:bg-red-500/10"
                                            onClick={handleMenuDelete}
                                        >
                                            <Trash2 className="size-3.5 shrink-0" />
                                            <span>{t("common.delete")}</span>
                                        </button>
                                    </>
                                ) : null}
                            </div>
                        )}
                    >
                        <Tooltip title={t("imageWorkbench.more", { defaultValue: "更多" })} color={CARD_ICON_TOOLTIP_COLOR} open={menuOpen ? false : undefined}>
                            <Button
                                size="small"
                                shape="round"
                                className={CARD_ICON_BUTTON_CLASS}
                                style={CARD_ICON_BUTTON_STYLE}
                                icon={<MoreHorizontal className="size-3.5" />}
                                onClick={(event) => event.stopPropagation()}
                                aria-label={t("imageWorkbench.more", { defaultValue: "更多" })}
                            />
                        </Tooltip>
                    </Dropdown>
                </div>
            </div>
        </div>
    );
}

function PendingVideoCard({ startedAt, onCancel }: { startedAt?: number; onCancel?: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="relative aspect-square overflow-hidden rounded-xl border border-black/[0.08] bg-black/[0.03] dark:border-white/[0.08] dark:bg-white/[0.04]">
            <CanvasNodeLoadingBackdrop startedAt={startedAt} kind="generate" />
            {onCancel ? (
                <Tooltip title={t("common.cancel")} color={CARD_ICON_TOOLTIP_COLOR}>
                    <button
                        type="button"
                        onClick={onCancel}
                        className="absolute right-2 top-2 z-10 flex size-[26px] cursor-pointer items-center justify-center rounded-[7px] transition hover:opacity-90 active:scale-95"
                        style={{
                            backgroundColor: "rgba(18,18,20,0.78)",
                            border: "1px solid rgba(255,255,255,0.15)",
                            backdropFilter: "blur(10px)",
                            color: "#f5f5f5",
                        }}
                        aria-label={t("common.cancel")}
                    >
                        <X className="size-3.5" />
                    </button>
                </Tooltip>
            ) : null}
        </div>
    );
}

function FailedVideoCard({ error, onRetry, onDismiss }: { error: string; onRetry: () => void; onDismiss?: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="relative flex aspect-square flex-col overflow-hidden rounded-xl border border-red-200 bg-red-50 dark:border-red-950 dark:bg-red-950/20">
            {onDismiss ? (
                <button
                    type="button"
                    onClick={onDismiss}
                    aria-label={t("common.close")}
                    className="absolute right-2 top-2 z-10 grid size-6 cursor-pointer place-items-center rounded-full text-red-400 transition hover:bg-red-100 hover:text-red-600 dark:hover:bg-red-900/40 dark:hover:text-red-200"
                >
                    <X className="size-3.5" />
                </button>
            ) : null}
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
                <div className="text-sm font-medium text-red-600 dark:text-red-300">{t("workbench.failed")}</div>
                <Typography.Paragraph ellipsis={{ rows: 3 }} className="!mb-0 !text-xs !text-red-500 dark:!text-red-300">
                    {error}
                </Typography.Paragraph>
            </div>
            <div className="flex shrink-0 justify-end border-t border-red-200 px-3 py-2 dark:border-red-950">
                <Button size="small" danger onClick={onRetry}>
                    {t("workbench.retry")}
                </Button>
            </div>
        </div>
    );
}

function VideoResultInfoModal({
    target,
    open,
    onClose,
}: {
    target: { video: GeneratedVideo; log?: VideoGenerationLog } | null;
    open: boolean;
    onClose: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const effectiveConfig = useEffectiveConfig();
    const { t } = useTranslation();
    const [view, setView] = useState<"info" | "json">("info");

    useEffect(() => {
        if (open) setView("info");
    }, [target?.video.id, open]);

    const json = useMemo(() => (target ? JSON.stringify(target, null, 2) : ""), [target]);
    const video = target?.video;
    const log = target?.log;
    const displayModelName = useMemo(() => nodeModelLabel(effectiveConfig, log?.model, t), [effectiveConfig, log?.model, t]);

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
        <Modal className="canvas-node-info-modal" title={title} open={open && Boolean(video)} centered footer={null} onCancel={onClose}>
            {video ? (
                <div className="h-[56vh] min-h-[360px] select-text text-sm">
                    {view === "info" ? (
                        <div className="thin-scrollbar h-full space-y-3 overflow-auto pr-1">
                            <InfoRow label="ID" value={video.id} />
                            {log?.title ? <InfoRow label={t("canvas.nodeToolbar.name")} value={log.title} /> : null}
                            <InfoRow label={t("canvas.nodeToolbar.type")} value={t("assets.kinds.video", { defaultValue: "视频" })} />
                            <InfoRow label={t("canvas.nodeToolbar.size")} value={`${video.width} x ${video.height}`} />
                            {log?.resolution ? <InfoRow label={t("imageWorkbench.qualityShort")} value={videoResolutionLabel(log.resolution, log.model)} /> : null}
                            {log?.seconds ? <InfoRow label={t("settingsPanels.video.duration", { defaultValue: "时长" })} value={videoSecondsLabel(log.seconds, log.model)} /> : null}
                            <InfoRow label={t("canvas.nodeToolbar.status")} value={log?.status || "success"} />
                            {log?.prompt ? <InfoRow label={t("canvas.configNode.prompt")} value={log.prompt} /> : null}
                            {video.bytes ? <InfoRow label={t("canvas.nodeToolbar.imageSize")} value={formatBytes(video.bytes)} /> : null}
                            {log?.createdAt ? <InfoRow label={t("canvas.nodeToolbar.createdAt")} value={formatResultDateTime(log.createdAt)} /> : null}
                            {displayModelName ? <InfoRow label={t("canvas.nodeToolbar.model")} value={displayModelName} /> : null}
                            <InfoRow label={t("canvas.nodeToolbar.generationDuration")} value={`${(video.durationMs / 1000).toFixed(1)}s`} />
                        </div>
                    ) : (
                        <pre
                            className="thin-scrollbar h-full overflow-auto rounded-lg border p-3 text-xs leading-5"
                            style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}
                        >
                            {json}
                        </pre>
                    )}
                </div>
            ) : null}
        </Modal>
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

function formatResultDateTime(timestamp: number) {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return String(timestamp);
    return date.toLocaleString("zh-CN", { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function recentLogVideos(logs: VideoGenerationLog[], max = 24, excludeIds?: Set<string>) {
    if (max <= 0) return [];
    return logs
        .filter((log): log is VideoGenerationLog & { video: GeneratedVideo } => Boolean(log.video?.url) && !excludeIds?.has(log.video!.id))
        .slice(0, max)
        .map((log, index) => ({ video: log.video, log, index }));
}

function localDayKey(timestamp: number) {
    const d = new Date(timestamp || Date.now());
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function formatDayGroupLabel(dayKey: string, todayKey: string, yesterdayKey: string, t: ReturnType<typeof useTranslation>["t"]) {
    if (dayKey === todayKey) return t("workbench.todayDate", { date: dayKey, defaultValue: `今天 · ${dayKey}` });
    if (dayKey === yesterdayKey) return t("workbench.yesterdayDate", { date: dayKey, defaultValue: `昨天 · ${dayKey}` });
    return dayKey;
}

function VideoLogPanel({
    logs,
    onPreview,
    onDownload,
    onSaveAsset,
    onInfo,
    onReuse,
    onDelete,
}: {
    logs: VideoGenerationLog[];
    onPreview: (video: GeneratedVideo, log: VideoGenerationLog) => void;
    onDownload: (video: GeneratedVideo, index: number) => void;
    onSaveAsset: (video: GeneratedVideo, log: VideoGenerationLog) => void;
    onInfo: (video: GeneratedVideo, log: VideoGenerationLog) => void;
    onReuse: (log: VideoGenerationLog) => void;
    onDelete: (log: VideoGenerationLog) => void;
}) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const dayGroups = useMemo(() => {
        const now = Date.now();
        const todayKey = localDayKey(now);
        const yesterdayKey = localDayKey(now - 86_400_000);
        const groups = new Map<string, Array<{ log: VideoGenerationLog; video: GeneratedVideo; index: number; key: string }>>();
        let flatIndex = 0;
        for (const log of logs) {
            if (!log.video?.url) continue;
            const dayKey = localDayKey(log.createdAt);
            const bucket = groups.get(dayKey) || [];
            bucket.push({ log, video: log.video, index: flatIndex++, key: `${log.id}-${log.video.id}` });
            groups.set(dayKey, bucket);
        }
        return Array.from(groups.entries())
            .sort((a, b) => b[0].localeCompare(a[0]))
            .map(([dayKey, items]) => ({
                dayKey,
                label: formatDayGroupLabel(dayKey, todayKey, yesterdayKey, t),
                items,
            }));
    }, [logs, t]);

    const stickyStyle = { backgroundColor: isDark ? "#18191e" : "#ffffff" } as const;

    return dayGroups.length ? (
        <div className="space-y-4 pb-2">
            {dayGroups.map((group) => (
                <section key={group.dayKey}>
                    <div className="sticky top-0 z-10 mb-2 py-1.5" style={stickyStyle}>
                        <span className="text-xs font-semibold tracking-tight text-neutral-700 dark:text-neutral-200">{group.label}</span>
                    </div>
                    <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-5">
                        {group.items.map(({ log, video, index, key }) => (
                            <ResultVideoCard
                                key={key}
                                video={video}
                                log={log}
                                index={index}
                                caption={log.prompt}
                                roundedClass="rounded-lg"
                                onPreview={() => onPreview(video, log)}
                                onDownload={() => onDownload(video, index)}
                                onSaveAsset={() => onSaveAsset(video, log)}
                                onInfo={() => onInfo(video, log)}
                                onReuse={() => onReuse(log)}
                                onDelete={() => onDelete(log)}
                            />
                        ))}
                    </div>
                </section>
            ))}
        </div>
    ) : (
        <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-neutral-300 text-sm text-neutral-500 dark:border-neutral-700">
            {t("workbench.noLogs")}
        </div>
    );
}
