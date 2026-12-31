import { BookOpen, Brush, ChevronDown, ClipboardPaste, Copy, Download, FolderPlus, Gem, History, ImagePlus, Info, Layers, LoaderCircle, Maximize2, MoreHorizontal, Orbit, PenLine, Plus, Ratio, Scissors, SlidersHorizontal, Sparkles, Sun, Trash2, Upload, Wand2, X } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { App, Button, Dropdown, Image, Modal, Segmented, Tooltip, Typography, Switch } from "antd";
import { useTranslation } from "react-i18next";
import { downloadCanvasMedia, getCachedImageObjectUrl } from "@/services/image-storage";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

import { AgentChatPromptInput } from "@/components/agent/agent-chat-prompt-input";
import { ImageSettingsPanel, ImageAspectSizePicker, imageQualityLabel, imageSizeLabel } from "@/components/image-settings-panel";
import { findCustomImageModelSpec, imageModelDefaults, specImageMaxCount, specImageQualityFor, specImageSizeFor } from "@/lib/image/image-model-spec";
import { CanvasNodeLoadingBackdrop } from "@/components/canvas/canvas-node-loading-backdrop";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { CanvasLayerSplitParams } from "@/components/canvas/canvas-node-layer-split-dialog";
import type { CanvasImageLightingParams } from "@/components/canvas/canvas-node-lighting-dialog";
import type { CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import type { CanvasImageMaterialParams } from "@/components/canvas/canvas-node-material-dialog";
import type { CanvasImageSuperResolveParams } from "@/components/canvas/canvas-node-super-resolve-dialog";
import type { CanvasImageMattingParams } from "@/components/canvas/canvas-node-matting-dialog";
import type { CanvasOutpaintParams } from "@/components/canvas/canvas-outpaint-dialog";
const CanvasNodeMaskEditDialog = lazy(() => import("@/components/canvas/canvas-node-mask-edit-dialog").then((m) => ({ default: m.CanvasNodeMaskEditDialog })));
const CanvasNodeLayerSplitDialog = lazy(() => import("@/components/canvas/canvas-node-layer-split-dialog").then((m) => ({ default: m.CanvasNodeLayerSplitDialog })));
const CanvasNodeAngleDialog = lazy(() => import("@/components/canvas/canvas-node-angle-dialog").then((m) => ({ default: m.CanvasNodeAngleDialog })));
const CanvasNodeLightingDialog = lazy(() => import("@/components/canvas/canvas-node-lighting-dialog").then((m) => ({ default: m.CanvasNodeLightingDialog })));
const CanvasNodeMaterialDialog = lazy(() => import("@/components/canvas/canvas-node-material-dialog").then((m) => ({ default: m.CanvasNodeMaterialDialog })));
const CanvasNodeSuperResolveDialog = lazy(() => import("@/components/canvas/canvas-node-super-resolve-dialog").then((m) => ({ default: m.CanvasNodeSuperResolveDialog })));
const CanvasNodeMattingDialog = lazy(() => import("@/components/canvas/canvas-node-matting-dialog").then((m) => ({ default: m.CanvasNodeMattingDialog })));
const CanvasOutpaintDialog = lazy(() => import("@/components/canvas/canvas-outpaint-dialog").then((m) => ({ default: m.CanvasOutpaintDialog })));
import { previewImageUrl, thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { nodeModelLabel } from "@/lib/canvas/node-model-label";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { MEDIA_CARD_GRID_CLASS } from "@/lib/card-grid";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { requireLogin } from "@/stores/use-auth-modal-store";
import { effectiveImageResolution, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { formatBytes } from "@/lib/image-utils";
import { CreditSymbol } from "@/constant/credits";
import { estimatePoints } from "@/services/api/credits";
import { subscribeWorkbenchLogChange } from "@/services/workbench-log-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { parseUserFeatures } from "@/services/api/auth";
import { useUserStore } from "@/stores/use-user-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import {
    MAX_REFERENCES,
    registerImageWorkbenchNotifier,
    useImageWorkbenchStore,
    type GeneratedImage,
    type GenerationLog,
    type ToolKind,
} from "@/stores/use-image-workbench-store";

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

/** 张数档位（2026-12-02 用户定）：只留 1/2/3/4，5、6 与「自定义」都去掉。 */
const COUNT_OPTIONS = [1, 2, 3, 4];
/** 卡片悬停纯图标按钮与提示样式：与「提示词库」「我的资产」保持统一。 */
const CARD_ICON_TOOLTIP_COLOR = "rgba(20,20,20,0.95)";
const CARD_ICON_BUTTON_CLASS = "shadow-sm backdrop-blur-md !size-[24px] !min-w-[24px] @[220px]:!size-[26px] @[220px]:!min-w-[26px] !p-0";
const CARD_ICON_BUTTON_STYLE = { background: "rgba(18,18,20,0.74)", color: "#f5f5f5", borderColor: "rgba(255,255,255,0.16)" } as const;
/** 结果网格列数与间距：与创作页、提示词库、我的资产共用同一连续缩放尺度（216px 最小列宽，无 8 列硬封顶）。 */
const RESULT_GRID_CLASS = MEDIA_CARD_GRID_CLASS;

export default function ImagePage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragDepthRef = useRef(0);
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const canvasTheme = canvasThemes[useThemeStore((state) => state.theme)];
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const userId = useUserStore((state) => state.user?.id);

    const prompt = useImageWorkbenchStore((state) => state.prompt);
    const references = useImageWorkbenchStore((state) => state.references);
    const results = useImageWorkbenchStore((state) => state.results);
    const logs = useImageWorkbenchStore((state) => state.logs);
    const toolJobs = useImageWorkbenchStore((state) => state.toolJobs);
    const uploadingReferences = useImageWorkbenchStore((state) => state.uploadingReferences);
    const priceRules = useImageWorkbenchStore((state) => state.priceRules);
    const setPrompt = useImageWorkbenchStore((state) => state.setPrompt);
    const setReferences = useImageWorkbenchStore((state) => state.setReferences);
    const reorderReferences = useImageWorkbenchStore((state) => state.reorderReferences);
    const addReferenceBlobs = useImageWorkbenchStore((state) => state.addReferenceBlobs);
    const addReferenceFromAsset = useImageWorkbenchStore((state) => state.addReferenceFromAsset);
    const dismissResult = useImageWorkbenchStore((state) => state.dismissResult);
    const deleteLog = useImageWorkbenchStore((state) => state.deleteLog);
    const reuseLogInputs = useImageWorkbenchStore((state) => state.reuseLogInputs);
    const addResultToReferences = useImageWorkbenchStore((state) => state.addResultToReferences);
    const saveResultToAssets = useImageWorkbenchStore((state) => state.saveResultToAssets);
    const generate = useImageWorkbenchStore((state) => state.generate);
    const cancelSlot = useImageWorkbenchStore((state) => state.cancelSlot);
    const cancelToolJob = useImageWorkbenchStore((state) => state.cancelToolJob);
    const retryResult = useImageWorkbenchStore((state) => state.retryResult);
    const runStoreUpscale = useImageWorkbenchStore((state) => state.runUpscale);
    const runStoreMatting = useImageWorkbenchStore((state) => state.runMatting);
    const runStoreOutpaint = useImageWorkbenchStore((state) => state.runOutpaint);
    const runStoreMaskEdit = useImageWorkbenchStore((state) => state.runMaskEdit);
    const runStoreLayerSplit = useImageWorkbenchStore((state) => state.runLayerSplit);
    const runStoreAngle = useImageWorkbenchStore((state) => state.runAngle);
    const runStoreLighting = useImageWorkbenchStore((state) => state.runLighting);
    const runStoreMaterial = useImageWorkbenchStore((state) => state.runMaterial);
    const loadInitial = useImageWorkbenchStore((state) => state.loadInitial);
    const refreshLogs = useImageWorkbenchStore((state) => state.refreshLogs);
    const syncUserScope = useImageWorkbenchStore((state) => state.syncUserScope);

    const [logsOpen, setLogsOpen] = useState(false);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [isReferenceDragActive, setIsReferenceDragActive] = useState(false);
    const [dragRefIndex, setDragRefIndex] = useState<number | null>(null);
    const [dragOverRefIndex, setDragOverRefIndex] = useState<number | null>(null);
    const isDark = useThemeStore((state) => state.theme) === "dark";
    // @ 浮层的候选：当前参考图按数组顺序编成「图1…图N」，与生成时参考图顺序严格一致。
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
    // 结果卡上的 超分 / 扩图 / 抠图：复用画布那三个弹窗，把当前结果图作为输入喂进去。
    const [toolTarget, setToolTarget] = useState<{ kind: ToolKind; image: GeneratedImage } | null>(null);
    const [detailTarget, setDetailTarget] = useState<{ image: GeneratedImage; log?: GenerationLog } | null>(null);
    const imageCommand = useWorkbenchAgentStore((state) => state.imageCommand);
    const clearImageCommand = useWorkbenchAgentStore((state) => state.clearImageCommand);
    const updateAgentTask = useWorkbenchAgentStore((state) => state.updateTask);
    const processedCommandRef = useRef(0);
    // 积分直显（v7.2）：定价表与总开关都从服务端来，关闭时整块隐藏、不显示 0。
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled) === true;
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    useEffect(() => {
        registerImageWorkbenchNotifier((level, text) => {
            message[level](text);
        });
        return () => registerImageWorkbenchNotifier(null);
    }, [message]);

    useEffect(() => {
        void loadInitial();
        const unsubscribe = subscribeWorkbenchLogChange((kind) => {
            if (kind === "image") void refreshLogs();
        });
        return () => {
            unsubscribe();
        };
    }, [loadInitial, refreshLogs]);

    useEffect(() => {
        syncUserScope(userId);
    }, [syncUserScope, userId]);

    const model = effectiveConfig.imageModel || effectiveConfig.model;
    const imageCustomSpec = findCustomImageModelSpec(effectiveConfig.channels, model);
    const maxPageCount = Math.min(4, specImageMaxCount(imageCustomSpec, 4));
    const isAuthenticated = Boolean(userId);
    const canGenerate = Boolean(prompt.trim());
    const generationCount = Math.max(1, Math.min(maxPageCount, Math.floor(Number(config.count)) || 1));
    // 积分直显：单价按当前模型 + 档位估；体系关闭（正式版）、未登录或该模型漏配价格时按 0 处理，整块隐藏。
    const unitPoints = isAuthenticated && creditsEnabled && priceRules.length ? estimatePoints(priceRules, model, (effectiveImageResolution(effectiveConfig, model) !== "auto" ? effectiveImageResolution(effectiveConfig, model) : undefined) || effectiveConfig.size) : 0;
    const totalPoints = unitPoints * generationCount;
    const creditsInsufficient = isAuthenticated && creditsEnabled && totalPoints > 0 && creditsBalance < totalPoints;
    const resultImageIds = useMemo(() => new Set(results.map((item) => item.image?.id).filter((id): id is string => Boolean(id))), [results]);
    const recentImages = useMemo(
        () => (isAuthenticated ? recentLogImages(logs, Math.max(0, 24 - results.length), resultImageIds) : []),
        [isAuthenticated, logs, resultImageIds, results.length],
    );
    const totalLogImages = useMemo(() => logs.reduce((sum, log) => sum + log.images.length, 0), [logs]);

    // 老配置里可能还存着 5 以上的张数（旧版上限 10）：横幅档位只到 4，进页面时归一到 4，
    // 否则五个档位都不亮、按钮却按 6 张收费。
    useEffect(() => {
        if (Number(config.count) > maxPageCount) updateConfig("count", String(maxPageCount));
    }, [config.count, maxPageCount, updateConfig]);

    const selectImageModel = (value: string) => {
        updateConfig("imageModel", value);
        const defaults = imageModelDefaults(effectiveConfig.channels, value, {
            size: config.size,
            resolution: config.resolution,
            quality: config.quality,
            count: config.count,
            background: config.background,
        });
        if (defaults.size) updateConfig("size", defaults.size);
        if (defaults.resolution) updateConfig("resolution", defaults.resolution);
        if (defaults.quality) updateConfig("quality", defaults.quality);
        if (defaults.count) updateConfig("count", String(Math.min(4, Number(defaults.count) || 1)));
        if (defaults.background !== undefined) updateConfig("background", defaults.background);
    };

    const addReferences = async (files?: FileList | File[] | null) => {
        const imageFiles = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        if (!imageFiles.length) return 0;
        if (!requireLogin()) return 0;
        return addReferenceBlobs(imageFiles.map((file) => ({ blob: file, name: file.name })));
    };

    const addReferencesFromClipboard = async () => {
        if (!requireLogin()) return;
        if (!window.isSecureContext || !navigator.clipboard?.read) {
            message.info(t("imageWorkbench.clipboardInsecure"));
            return;
        }
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))));
            if (!blobs.length) {
                message.error(t("imageWorkbench.clipboardEmpty"));
                return;
            }
            const count = await addReferenceBlobs(blobs.map((blob, index) => ({ blob, name: `clipboard-${index + 1}.png` })));
            if (count) message.success(t("imageWorkbench.clipboardAdded", { count }));
        } catch {
            message.error(t("imageWorkbench.clipboardEmpty"));
        }
    };

    // Handle image-generation commands from the Agent panel by setting the prompt and optionally starting generation.
    useEffect(() => {
        if (!imageCommand || imageCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = imageCommand.nonce;
        clearImageCommand();
        if (typeof imageCommand.prompt === "string") setPrompt(imageCommand.prompt);
        if (imageCommand.run) void generate(imageCommand.taskId);
    }, [imageCommand, clearImageCommand, generate, setPrompt]);

    const downloadImage = (image: GeneratedImage, index: number) => {
        // 后缀跟真实格式走：落库后有 mimeType；刚出、还没落库的图从 data URL 头上读，不再一律 .png。
        // 优先走本地缓存 Blob 0ms 秒下，未命中则走服务端原生流式附件下载。
        const mime = image.mimeType || image.dataUrl.match(/^data:(image\/[a-z0-9.+-]+)/i)?.[1] || "";
        const extension = mime.match(/^image\/([a-z0-9.+-]+)/i)?.[1]?.toLowerCase().replace("jpeg", "jpg").replace("svg+xml", "svg") || "png";
        void downloadCanvasMedia({
            storageKey: image.storageKey,
            url: image.dataUrl,
            filename: `image-${index + 1}.${extension}`,
            isImage: true,
        });
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        setAssetPickerOpen(false);
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            await addReferenceFromAsset({ title: payload.title, dataUrl: payload.dataUrl });
        } else if (payload.kind === "character") {
            if (payload.dataUrl) {
                await addReferenceFromAsset({ title: payload.title, dataUrl: payload.dataUrl });
            }
            if (payload.profile.appearance?.trim()) {
                const cur = useImageWorkbenchStore.getState().prompt;
                setPrompt(cur.trim() ? `${cur.trim()}\n${payload.profile.appearance}` : payload.profile.appearance);
            }
        } else {
            message.warning(t("imageWorkbench.unsupportedAsset"));
        }
    };

    const runUpscale = async (params: CanvasImageSuperResolveParams) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreUpscale(target.image, params);
    };

    const runMatting = async (params: CanvasImageMattingParams) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreMatting(target.image, params);
    };

    const runOutpaint = async (params: CanvasOutpaintParams) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreOutpaint(params);
    };

    const runMaskEdit = async (payload: CanvasImageMaskEditPayload) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreMaskEdit(target.image, payload);
    };

    const runLayerSplit = async (params: CanvasLayerSplitParams) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreLayerSplit(target.image, params);
    };

    const runAngle = async (params: CanvasImageAngleParams) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreAngle(target.image, params);
    };

    const runLighting = async (params: CanvasImageLightingParams) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreLighting(target.image, params);
    };

    const runMaterial = async (params: CanvasImageMaterialParams) => {
        const target = toolTarget;
        if (!target) return;
        setToolTarget(null);
        setLogsOpen(false);
        await runStoreMaterial(target.image, params);
    };

    return (
        <div className="@container/wb flex h-full min-h-0 flex-col overflow-hidden bg-[#f7f7f7] text-[#171717] dark:bg-[#101114] dark:text-[#f5f5f5]">
            {/* v7.2：上下结构 —— 顶部一张合成卡（参考图 + 提示词 + 参数 chips + 积分 + 生成），
                下方「最近生成」铺结果网格；常驻左参数栏取消，把宽度让给结果区。 */}
            <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 @[640px]/wb:gap-4 @[640px]/wb:p-4 @[1480px]/wb:flex-row @[1480px]/wb:overflow-hidden">
                <section className="shrink-0 overflow-hidden rounded-[12px] border border-black/[0.07] bg-white @[1480px]/wb:flex @[1480px]/wb:h-full @[1480px]/wb:w-[420px] @[1480px]/wb:flex-col @[1840px]/wb:w-[456px] dark:border-white/[0.08] dark:bg-[#18191e]">
                    <div className="flex flex-col gap-3 p-3 pb-2.5 @[640px]/wb:flex-row @[640px]/wb:items-start @[640px]/wb:gap-4 @[640px]/wb:p-4 @[640px]/wb:pb-3 @[1480px]/wb:thin-scrollbar @[1480px]/wb:min-h-0 @[1480px]/wb:flex-1 @[1480px]/wb:flex-col @[1480px]/wb:items-stretch @[1480px]/wb:gap-4 @[1480px]/wb:overflow-y-auto @[1480px]/wb:p-4">
                        {/* 参考图：徽章 n/8 + 固定 4 列网格（≤4 张一行，5–8 张上4下4）。
                            高度固定、与右侧提示词框等高：卡片高度不随张数变化；2K 左侧控制栏下等比放大铺满栏宽。 */}
                        <div className="flex w-full shrink-0 flex-col gap-2 @[640px]/wb:w-[216px] @[1480px]/wb:w-full">
                            <div className="flex items-center justify-between gap-1">
                                <div className="flex items-center gap-1">
                                    <span
                                        title={uploadingReferences > 0 ? t("imageWorkbench.uploadingReferences", { count: uploadingReferences }) : undefined}
                                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-black/[0.08] bg-black/[0.03] px-1.5 text-[11px] tabular-nums text-neutral-500 dark:border-white/[0.09] dark:bg-white/[0.05] dark:text-neutral-400"
                                    >
                                        <ImagePlus className="size-3" />
                                        {references.length} / {MAX_REFERENCES}
                                        {uploadingReferences > 0 ? <LoaderCircle className="size-3 animate-spin" /> : null}
                                    </span>
                                    {references.length > 1 ? (
                                        <Tooltip title={t("imageWorkbench.clearReferences")}>
                                            <Button type="text" size="small" className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-400 hover:!text-neutral-700 dark:hover:!text-neutral-200" icon={<Trash2 className="size-3" />} onClick={() => setReferences([])} aria-label={t("imageWorkbench.clearReferences")} />
                                        </Tooltip>
                                    ) : null}
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                    <Tooltip title={t("workbench.clipboard")}>
                                        <Button type="text" size="small" className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500" icon={<ClipboardPaste className="size-3.5" />} onClick={() => void addReferencesFromClipboard()} aria-label={t("workbench.clipboard")} />
                                    </Tooltip>
                                    <Tooltip title={t("workbench.upload")}>
                                        <Button type="text" size="small" className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500" icon={<Upload className="size-3.5" />} onClick={() => requireLogin(() => fileInputRef.current?.click())} aria-label={t("workbench.upload")} />
                                    </Tooltip>
                                    <Tooltip title={t("workbench.viewAssets")}>
                                        <Button type="text" size="small" className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500" icon={<FolderPlus className="size-3.5" />} onClick={() => requireLogin(() => setAssetPickerOpen(true))} aria-label={t("workbench.viewAssets")} />
                                    </Tooltip>
                                </div>
                            </div>
                            <div
                                className={`relative grid h-[112px] w-full grid-cols-[repeat(4,46px)] content-start gap-1.5 overflow-hidden rounded-xl border border-dashed p-1.5 transition-colors @[1480px]/wb:h-auto @[1480px]/wb:min-h-[120px] @[1480px]/wb:grid-cols-4 @[1480px]/wb:gap-2 @[1480px]/wb:p-2 ${isReferenceDragActive ? "border-neutral-900 bg-black/[0.03] dark:border-neutral-100 dark:bg-white/[0.05]" : "border-black/[0.12] dark:border-white/[0.12]"}`}
                                onDragEnter={(event) => {
                                    event.preventDefault();
                                    if (event.dataTransfer.types.includes("application/x-rasgo-ref")) return;
                                    dragDepthRef.current += 1;
                                    if (event.dataTransfer.types.includes("Files")) setIsReferenceDragActive(true);
                                }}
                                onDragOver={(event) => {
                                    event.preventDefault();
                                    event.dataTransfer.dropEffect = event.dataTransfer.types.includes("application/x-rasgo-ref") ? "move" : "copy";
                                }}
                                onDragLeave={(event) => {
                                    event.preventDefault();
                                    if (event.dataTransfer.types.includes("application/x-rasgo-ref")) return;
                                    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                                    if (!dragDepthRef.current) setIsReferenceDragActive(false);
                                }}
                                onDrop={(event) => {
                                    event.preventDefault();
                                    dragDepthRef.current = 0;
                                    setIsReferenceDragActive(false);
                                    if (event.dataTransfer.types.includes("application/x-rasgo-ref")) return;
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
                                                        event.dataTransfer.setData("application/x-rasgo-ref", String(index));
                                                        setDragRefIndex(index);
                                                    }}
                                                    onDragOver={(event) => {
                                                        if (!event.dataTransfer.types.includes("application/x-rasgo-ref")) return;
                                                        event.preventDefault();
                                                        event.stopPropagation();
                                                        event.dataTransfer.dropEffect = "move";
                                                        if (dragOverRefIndex !== index) setDragOverRefIndex(index);
                                                    }}
                                                    onDrop={(event) => {
                                                        if (!event.dataTransfer.types.includes("application/x-rasgo-ref")) return;
                                                        event.preventDefault();
                                                        event.stopPropagation();
                                                        const from = Number(event.dataTransfer.getData("application/x-rasgo-ref"));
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
                                                        styles={{ root: { display: "block", width: "100%", height: "100%" }, image: { width: "100%", height: "100%", objectFit: "cover" } }}
                                                    />
                                                    {/* 序号只在角落占一小块，不再压住图面。字号 11 取阶梯最小值，徽章 46px 内仍放得下两位数字。 */}
                                                    <span className="pointer-events-none absolute left-0.5 top-0.5 rounded bg-black/50 px-1 text-[11px] font-medium leading-4 text-white/90">{imageReferenceLabel(index)}</span>
                                                    {/* 删除悬停才浮出（pointer-events-none 不遮点击预览，仅按钮自身可点）。 */}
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
                                                                aria-label={t("imageWorkbench.removeReference")}
                                                            >
                                                                <X className="size-2.5" strokeWidth={1.75} />
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>
                                            ))}
                                        </Image.PreviewGroup>
                                        {Array.from({ length: Math.min(uploadingReferences, Math.max(0, MAX_REFERENCES - references.length)) }).map((_, index) => (
                                            <div key={`uploading-${index}`} className="grid size-[46px] animate-pulse place-items-center rounded-md border border-black/[0.08] bg-black/[0.03] text-neutral-400 @[1480px]/wb:aspect-square @[1480px]/wb:h-auto @[1480px]/wb:w-full dark:border-white/[0.09] dark:bg-white/[0.05]">
                                                <LoaderCircle className="size-3.5 animate-spin" />
                                            </div>
                                        ))}
                                        {/* 加号占位：固定网格里补在末尾空位，满 8 张自然消失。 */}
                                        {references.length + uploadingReferences < MAX_REFERENCES ? (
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
                                    // 空态：绝对定位撑满整个虚线框，图标+文字在框内真正垂直居中。
                                    // 用 grid 的 row-span 撑不满（content-start 下两行只占内容高），故改 absolute inset-0。
                                    <button
                                        type="button"
                                        className="absolute inset-0 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg text-neutral-400 transition hover:text-neutral-600 dark:hover:text-neutral-300"
                                        onClick={() => requireLogin(() => fileInputRef.current?.click())}
                                    >
                                        <span className="grid size-7 place-items-center rounded-full border border-current">
                                            <Plus className="size-4" strokeWidth={1.75} />
                                        </span>
                                        <span className="text-xs leading-4">{isReferenceDragActive ? t("imageWorkbench.dropReferences") : t("imageWorkbench.pickReference")}</span>
                                    </button>
                                )}
                            </div>
                        </div>
                        {/* 提示词：常规屏与左侧参考图等高（112px），2K 左侧控制栏下自然加高至舒适输入区。 */}
                        <div className="flex min-w-0 flex-1 flex-col gap-2 @[1480px]/wb:flex-none">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs text-neutral-500">{t("workbench.prompt")}</span>
                                <div className="flex items-center gap-1.5">
                                    {prompt.trim() ? (
                                        <Tooltip title={t("imageWorkbench.clearPrompt")}>
                                            <Button type="text" size="small" className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-400 hover:!text-neutral-700 dark:hover:!text-neutral-200" icon={<X className="size-3.5" />} onClick={() => setPrompt("")} aria-label={t("imageWorkbench.clearPrompt")} />
                                        </Tooltip>
                                    ) : null}
                                    <Tooltip title={t("workbench.viewPrompts")}>
                                        <Button type="text" size="small" className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500" icon={<BookOpen className="size-3.5" />} onClick={() => setPromptDialogOpen(true)} aria-label={t("workbench.viewPrompts")} />
                                    </Tooltip>
                                </div>
                            </div>
                            <div className="h-[112px] @[1480px]/wb:h-auto">
                                {/* 与「创作 -> 图片模式」同款内联 @图 胶囊编辑器：插入缩略图胶囊、悬停预览、整颗删除、拖拽/粘贴传图。 */}
                                <AgentChatPromptInput
                                    value={prompt}
                                    placeholder={t("imageWorkbench.promptPlaceholder")}
                                    theme={canvasTheme}
                                    onChange={setPrompt}
                                    onAddFiles={(files) => void addReferences(files)}
                                    mentionReferences={mentionReferences}
                                    allowSkills={false}
                                    menuPlacement="bottom"
                                    emptyMentionAction={{ label: t("imageWorkbench.uploadNewImage"), onSelect: () => requireLogin(() => fileInputRef.current?.click()) }}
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

                        {/* 2K 宽屏左栏直显模型与全部参数（复用现有选择器与设置面板，无分割线，模型框与其他表单控件统一） */}
                        <div className="hidden @[1480px]/wb:flex @[1480px]/wb:flex-col @[1480px]/wb:gap-3.5">
                            <ModelPicker
                                config={effectiveConfig}
                                value={model}
                                fullWidth
                                variant="outline"
                                onChange={(value) => {
                                    updateConfig("imageModel", value);
                                    const defaults = imageModelDefaults(effectiveConfig.channels, value, {
                                        size: effectiveConfig.size,
                                        resolution: effectiveConfig.resolution,
                                        quality: effectiveConfig.quality,
                                        count: effectiveConfig.count,
                                        background: effectiveConfig.background,
                                    });
                                    if (defaults.size) updateConfig("size", defaults.size);
                                    if (defaults.resolution) updateConfig("resolution", defaults.resolution);
                                    if (defaults.quality) updateConfig("quality", defaults.quality);
                                    if (defaults.count) updateConfig("count", String(Math.min(4, Number(defaults.count) || 1)));
                                    if (defaults.background !== undefined) updateConfig("background", defaults.background);
                                }}
                                capability="image"
                                modelScope="builtin"
                                plainLabel
                                className="!h-10 !rounded-xl !border-black/[0.08] !bg-black/[0.025] !px-3 !text-[13px] hover:!bg-black/[0.045] dark:!border-white/[0.1] dark:!bg-white/[0.04] dark:hover:!bg-white/[0.07]"
                                onMissingConfig={() => requireLogin(() => openConfigDialog(false))}
                            />
                            <ImageSettingsPanel
                                config={effectiveConfig}
                                model={model}
                                onConfigChange={(key, value) => updateConfig(key, value)}
                                theme={canvasTheme}
                                showTitle={false}
                                showCount
                                dense
                                className="w-full space-y-3"
                            />
                        </div>
                    </div>

                    {/* 2K 宽屏左栏底部固定生成条：积分与主按钮紧贴手边，无需横跨屏幕 */}
                    <div className="hidden shrink-0 items-center gap-3 border-t border-black/[0.06] px-4 py-3.5 @[1480px]/wb:flex dark:border-white/[0.07]">
                        {isAuthenticated && creditsEnabled && totalPoints > 0 ? (
                            <Tooltip
                                color={CARD_ICON_TOOLTIP_COLOR}
                                title={
                                    <span className="text-white">
                                        {creditsInsufficient ? t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance }) : t("workbench.creditsDetail", { points: unitPoints, count: generationCount })}
                                    </span>
                                }
                            >
                                <span className={`inline-flex shrink-0 cursor-default items-center gap-1 whitespace-nowrap text-sm font-semibold tabular-nums ${creditsInsufficient ? "text-red-500" : "text-neutral-700 dark:text-neutral-200"}`}>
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
                            title={creditsInsufficient ? t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance }) : undefined}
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
                        <ComposerBar
                            config={effectiveConfig}
                            model={model}
                            updateConfig={updateConfig}
                            openConfigDialog={(promptContinue) => requireLogin(() => openConfigDialog(promptContinue))}
                            theme={canvasTheme}
                            count={generationCount}
                            unitPoints={unitPoints}
                            totalPoints={totalPoints}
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
                            {totalLogImages ? (
                                <span className="rounded-full bg-black/[0.06] px-1.5 py-px text-[11px] font-semibold leading-4 tabular-nums text-neutral-600 dark:bg-white/[0.1] dark:text-neutral-300">
                                    {totalLogImages}
                                </span>
                            ) : null}
                        </button>
                    </div>
                    <div className="thin-scrollbar p-3 pt-2 @[640px]/wb:min-h-0 @[640px]/wb:flex-1 @[640px]/wb:overflow-y-auto @[640px]/wb:p-4 @[640px]/wb:pt-2.5">
                        {results.length || toolJobs.length || recentImages.length ? (
                            <Image.PreviewGroup>
                                <div className={RESULT_GRID_CLASS}>
                                    {toolJobs.map((job) => (
                                        <PendingImageCard
                                            key={job.id}
                                            startedAt={job.startedAt}
                                            kind={job.kind === "matting" ? "matting" : job.kind === "upscale" ? "superResolve" : "generate"}
                                            label={toolJobLabel(job.kind, t)}
                                            totalLayers={job.totalLayers}
                                            completedLayers={job.completedLayers}
                                            onCancel={() => cancelToolJob(job.id)}
                                        />
                                    ))}
                                    {results.map((result, index) => {
                                        const img = result.image;
                                        const owningLog = img ? logs.find((item) => item.images.some((entry) => entry.id === img.id)) : undefined;
                                        return result.status === "success" && img ? (
                                            <ResultImageCard
                                                key={result.id}
                                                image={img}
                                                index={index}
                                                onEdit={addResultToReferences}
                                                onDownload={downloadImage}
                                                onSaveAsset={(targetImg, targetIdx) => requireLogin(() => { void saveResultToAssets(targetImg, targetIdx); })}
                                                onTool={(kind, targetImg) => requireLogin(() => setToolTarget({ kind, image: targetImg }))}
                                                onInfo={() => setDetailTarget({ image: img, log: owningLog })}
                                                onReuse={owningLog ? () => reuseLogInputs(owningLog) : undefined}
                                                onDelete={owningLog ? () => deleteLog(owningLog, img.id) : undefined}
                                            />
                                        ) : result.status === "failed" ? (
                                            <FailedImageCard key={result.id} error={result.error || t("workbench.generationFailed")} onRetry={() => void retryResult(result.id)} onDismiss={() => dismissResult(result.id)} />
                                        ) : (
                                            <PendingImageCard key={result.id} startedAt={result.startedAt} onCancel={() => cancelSlot(result.id)} />
                                        );
                                    })}
                                    {recentImages.map(({ image, log, index }) => (
                                        <ResultImageCard
                                            key={`${log.id}-${image.id}`}
                                            image={image}
                                            index={index}
                                            onEdit={addResultToReferences}
                                            onDownload={downloadImage}
                                            onSaveAsset={saveResultToAssets}
                                            onTool={(kind, img) => setToolTarget({ kind, image: img })}
                                            onInfo={() => setDetailTarget({ image, log })}
                                            onReuse={() => reuseLogInputs(log)}
                                            onDelete={() => deleteLog(log, image.id)}
                                        />
                                    ))}
                                </div>
                            </Image.PreviewGroup>
                        ) : (
                            <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 text-neutral-400">
                                <span className="flex size-12 items-center justify-center rounded-full bg-black/[0.04] text-neutral-400 dark:bg-white/[0.055] dark:text-neutral-400">
                                    <ImagePlus className="size-6" strokeWidth={1.5} />
                                </span>
                                <span className="text-[13px] text-neutral-500">{t("imageWorkbench.empty")}</span>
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
            <Modal
                title={t("workbench.logs")}
                open={logsOpen}
                onCancel={() => setLogsOpen(false)}
                footer={null}
                width={880}
                centered
            >
                <div className="thin-scrollbar h-[62dvh] overflow-y-auto pr-1">
                    <LogPanel
                        logs={logs}
                        onEdit={addResultToReferences}
                        onDownload={downloadImage}
                        onSaveAsset={saveResultToAssets}
                        onTool={(kind, img) => setToolTarget({ kind, image: img })}
                        onInfo={(image, log) => setDetailTarget({ image, log })}
                        onReuse={(log) => {
                            reuseLogInputs(log);
                            setLogsOpen(false);
                        }}
                        onDeleteImage={(log, imageId) => deleteLog(log, imageId)}
                    />
                </div>
            </Modal>
            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} />
            <AssetPickerModal open={assetPickerOpen} defaultTab="my-assets" onInsert={(payload) => void insertPickedAsset(payload)} onClose={() => setAssetPickerOpen(false)} />
            {/* 结果图上的全部 7 项智能工具：弹窗与后端全部复用画布/智能工具同一套，产物直接回填到「最近生成」。 */}
            <Suspense fallback={null}>
                {toolTarget?.kind === "maskEdit" ? (
                    <CanvasNodeMaskEditDialog
                        dataUrl={toolTarget.image.dataUrl}
                        open
                        onClose={() => setToolTarget(null)}
                        onConfirm={(payload) => void runMaskEdit(payload)}
                        config={effectiveConfig}
                        model={model}
                        onModelChange={selectImageModel}
                        onMissingConfig={() => openConfigDialog(true)}
                    />
                ) : null}
                {toolTarget?.kind === "layerSplit" ? (
                    <CanvasNodeLayerSplitDialog
                        dataUrl={toolTarget.image.dataUrl}
                        open
                        config={effectiveConfig}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setToolTarget(null)}
                        onConfirm={(params) => void runLayerSplit(params)}
                    />
                ) : null}
                {toolTarget?.kind === "upscale" ? (
                    <CanvasNodeSuperResolveDialog dataUrl={toolTarget.image.dataUrl} open onClose={() => setToolTarget(null)} onConfirm={(params) => void runUpscale(params)} />
                ) : null}
                {toolTarget?.kind === "outpaint" ? (
                    <CanvasOutpaintDialog
                        dataUrl={toolTarget.image.dataUrl}
                        open
                        onClose={() => setToolTarget(null)}
                        onConfirm={(params) => void runOutpaint(params)}
                        config={effectiveConfig}
                        model={model}
                        onModelChange={selectImageModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        defaultQuality={effectiveConfig.quality}
                        defaultResolution={effectiveConfig.resolution}
                    />
                ) : null}
                {toolTarget?.kind === "matting" ? (
                    <CanvasNodeMattingDialog dataUrl={toolTarget.image.dataUrl} open onClose={() => setToolTarget(null)} onConfirm={(params) => void runMatting(params)} />
                ) : null}
                {toolTarget?.kind === "angle" ? (
                    <CanvasNodeAngleDialog
                        dataUrl={toolTarget.image.dataUrl}
                        open
                        config={effectiveConfig}
                        model={model}
                        onModelChange={selectImageModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setToolTarget(null)}
                        onConfirm={(params) => void runAngle(params)}
                    />
                ) : null}
                {toolTarget?.kind === "lighting" ? (
                    <CanvasNodeLightingDialog
                        dataUrl={toolTarget.image.dataUrl}
                        open
                        config={effectiveConfig}
                        model={model}
                        onModelChange={selectImageModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setToolTarget(null)}
                        onConfirm={(params) => void runLighting(params)}
                    />
                ) : null}
                {toolTarget?.kind === "material" ? (
                    <CanvasNodeMaterialDialog
                        dataUrl={toolTarget.image.dataUrl}
                        open
                        config={effectiveConfig}
                        model={model}
                        onModelChange={selectImageModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setToolTarget(null)}
                        onConfirm={(params) => void runMaterial(params)}
                    />
                ) : null}
            </Suspense>
            <ResultInfoModal target={detailTarget} open={Boolean(detailTarget)} onClose={() => setDetailTarget(null)} />
        </div>
    );
}

/**
 * 合成卡底部的参数 chips 行（v7.2）：
 * 宽档一行 —— 模型 / 质量·分辨率 / 宽高比 / 张数 / 透明背景 + 积分 + 开始生成；
 * 窄档自动折成两行 —— 五枚 chips 一行、积分与按钮右对齐第二行。
 * 所有控件都复用仓库现成的选择器（ModelPicker / ImageSettingsPanel / ImageAspectSizePicker），
 * 没有新入口、没有新弹层、没有说明文字。
 */
function ComposerBar({
    config,
    model,
    updateConfig,
    openConfigDialog,
    theme,
    count,
    unitPoints,
    totalPoints,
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
    count: number;
    unitPoints: number;
    totalPoints: number;
    creditsEnabled: boolean;
    creditsBalance: number;
    canGenerate: boolean;
    onGenerate: () => void;
}) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [qualityOpen, setQualityOpen] = useState(false);
    const [aspectOpen, setAspectOpen] = useState(false);
    const [countOpen, setCountOpen] = useState(false);
    const customSpec = findCustomImageModelSpec(config.channels, model);
    const showQuality = !customSpec || Boolean(customSpec.qualities?.length);
    const showResolution = !customSpec || Boolean(customSpec.resolutions?.length);
    const showTransparent = !customSpec || Boolean(customSpec.transparentBackground);
    const maxCount = Math.min(4, specImageMaxCount(customSpec, 4));
    const transparent = showTransparent && config.background === "transparent";
    const qualityVal = customSpec ? specImageQualityFor(config.quality, customSpec) || "auto" : config.quality || "auto";
    const resolutionVal = effectiveImageResolution(config, model);
    const quality = imageQualityLabel(qualityVal);
    const resolution = resolutionVal === "auto" ? t("settingsPanels.common.auto") : resolutionVal.toUpperCase();
    const isQualityAuto = (!showQuality || qualityVal === "auto") && (!showResolution || resolutionVal === "auto");
    const rawSize = customSpec ? specImageSizeFor(config.size || "auto", customSpec) : config.size || "auto";
    const isSizeAuto = rawSize === "auto";
    const sizeLabel = isSizeAuto ? t("settingsPanels.common.auto") : imageSizeLabel(rawSize);
    const insufficient = creditsEnabled && totalPoints > 0 && creditsBalance < totalPoints;
    // 窄档 chip：高度 28、水平内边距 6px、gap 3px、字号 11（给画质/比例图标留出位置且不溢出一行）。宽档回到 32/12px/4px/12px。
    // 以工作台容器宽度（@container/wb）为准，确保首页带 232px 侧栏在 644px 窗口（内容区 412px）下也能正确走窄档。
    // 与首页创作 NodeGenComposer 同款的无描边幽灵胶囊：静默透明、悬停与展开浮出柔和胶囊底与微环。
    const chipClass = "inline-flex h-7 shrink-0 cursor-pointer items-center gap-[3px] rounded-full border border-transparent bg-transparent px-1.5 text-[11px] text-neutral-600 transition-colors outline-none hover:bg-black/5 hover:text-neutral-900 data-[state=open]:bg-black/5 data-[state=open]:ring-2 data-[state=open]:ring-ring/20 dark:text-neutral-300 dark:hover:bg-white/10 dark:hover:text-neutral-100 dark:data-[state=open]:bg-white/10 @[640px]/wb:h-8 @[640px]/wb:gap-1 @[640px]/wb:px-2.5 @[640px]/wb:text-xs";

    return (
        <div className="px-3 pb-3 pt-1 @[640px]/wb:px-4 @[640px]/wb:pb-3.5 @[640px]/wb:pt-0.5">
            {/* 外层负责换行：chips 与「积分+按钮」是两个不可再拆的块。
                chips 恒占一行（nowrap + shrink-0），宽度不够时只有「积分+按钮」整块掉到第二行并右对齐（ml-auto）。 */}
            <div className="flex flex-col gap-2 @[640px]/wb:flex-row @[640px]/wb:flex-wrap @[640px]/wb:items-center @[640px]/wb:gap-2">
                {/* 五枚 chips 必须同一行且全部可见：容器 nowrap + shrink-0，不换行也不横向滚动。
                    内嵌页在 644 窗口下内容区实测只有 412px，靠 overflow-x-auto 会把「透明背景」滚出视野且无提示 = 功能消失。 */}
                <div className="flex min-w-0 shrink-0 items-center gap-1 @[640px]/wb:gap-1.5">
                    <ModelPicker
                        config={config}
                        value={model}
                        onChange={(value) => {
                            updateConfig("imageModel", value);
                            const defaults = imageModelDefaults(config.channels, value, {
                                size: config.size,
                                resolution: config.resolution,
                                quality: config.quality,
                                count: config.count,
                                background: config.background,
                            });
                            if (defaults.size) updateConfig("size", defaults.size);
                            if (defaults.resolution) updateConfig("resolution", defaults.resolution);
                            if (defaults.quality) updateConfig("quality", defaults.quality);
                            if (defaults.count) updateConfig("count", String(Math.min(4, Number(defaults.count) || 1)));
                            if (defaults.background !== undefined) updateConfig("background", defaults.background);
                        }}
                        capability="image"
                        modelScope="builtin"
                        plainLabel
                        // shrink-0：窄档下 flex 会把 w-fit 的触发器压成只剩图标（实机复现过），模型名必须留着。
                        // !min-w-0 压掉基类的 min-w-[9rem]，再由 !min-w-[112px] 给出**盒子**的最小宽度：
                        // 上一版只给内部文字加 min-w，盒子没变宽 → 文字溢出盒子、压住后面的「auto·auto」
                        // （2026-12-06 审查员实测重叠 49px，显示成「gpt-aitag.auto」）。
                        // 现在宽度长在盒子上，文字在自己的盒子里 truncate，不会越界；宽档 220px 不变。
                        className="!h-7 !w-auto !min-w-0 !shrink-0 !overflow-hidden !max-w-[148px] !min-w-[112px] !gap-1 !px-2 !text-[11px] @[640px]/wb:!h-8 @[640px]/wb:!max-w-[220px] @[640px]/wb:!min-w-0 @[640px]/wb:!gap-1.5 @[640px]/wb:!px-3 @[640px]/wb:!text-xs"
                        onMissingConfig={() => openConfigDialog(false)}
                    />
                    {showQuality || showResolution ? (
                    <Popover open={qualityOpen} onOpenChange={setQualityOpen}>
                        <PopoverTrigger asChild>
                            <button type="button" className={chipClass} aria-label={t("settingsPanels.image.quality")}>
                                <SlidersHorizontal className="size-3 shrink-0 opacity-60" />
                                {isQualityAuto ? (
                                    <span className="whitespace-nowrap">
                                        <span className="hidden text-neutral-400 @[640px]/wb:inline">{showQuality ? t("imageWorkbench.qualityShort") : t("settingsPanels.image.resolution")} </span>
                                        {showQuality ? quality : resolution}
                                    </span>
                                ) : showQuality && showResolution ? (
                                    <>
                                        <span className="whitespace-nowrap">{quality}</span>
                                        {resolution !== quality ? (
                                            <>
                                                <span className="opacity-30">·</span>
                                                <span className="whitespace-nowrap">{resolution}</span>
                                            </>
                                        ) : null}
                                    </>
                                ) : (
                                    <span className="whitespace-nowrap">{showQuality ? quality : resolution}</span>
                                )}
                                <ChevronDown className="size-2.5 opacity-40 @[640px]/wb:size-3" />
                            </button>
                        </PopoverTrigger>
                        <PopoverContent side="bottom" align="start" sideOffset={6} className="w-[288px] p-3">
                            <ImageSettingsPanel
                                config={config}
                                model={model}
                                onConfigChange={(key, value) => updateConfig(key, value)}
                                theme={theme}
                                showTitle={false}
                                showCount={false}
                                sections={["quality", "resolution"]}
                                dense
                                className="space-y-3"
                            />
                        </PopoverContent>
                    </Popover>
                    ) : null}
                    <Popover open={aspectOpen} onOpenChange={setAspectOpen}>
                        <PopoverTrigger asChild>
                            <button type="button" className={chipClass} aria-label={t("settingsPanels.image.aspectRatio")}>
                                <Ratio className="size-3 shrink-0 opacity-60" />
                                {isSizeAuto ? (
                                    <span className="whitespace-nowrap">
                                        <span className="hidden text-neutral-400 @[640px]/wb:inline">{t("imageWorkbench.aspectShort")} </span>
                                        {sizeLabel}
                                    </span>
                                ) : (
                                    <span className="max-w-[84px] truncate whitespace-nowrap">{sizeLabel}</span>
                                )}
                                <ChevronDown className="size-2.5 opacity-40 @[640px]/wb:size-3" />
                            </button>
                        </PopoverTrigger>
                        <PopoverContent side="bottom" align="start" sideOffset={6} className="w-[320px] p-3">
                            <ImageAspectSizePicker
                                config={config}
                                model={model}
                                theme={theme}
                                dense
                                className="space-y-2.5"
                                onConfigChange={(key, value) => {
                                    updateConfig(key, value);
                                    // 选了固定比例就收起；自定义 W/H 保持展开，方便连着改两个数。
                                    if (!/\d+x\d+/i.test(value)) setAspectOpen(false);
                                }}
                            />
                        </PopoverContent>
                    </Popover>
                    {maxCount > 1 ? (
                    <Popover open={countOpen} onOpenChange={setCountOpen}>
                        <PopoverTrigger asChild>
                            <button type="button" className={chipClass} aria-label={t("settingsPanels.image.count")}>
                                <span className="whitespace-nowrap">× {count}</span>
                                <ChevronDown className="size-3 opacity-40" />
                            </button>
                        </PopoverTrigger>
                        <PopoverContent side="bottom" align="start" sideOffset={6} className="w-auto p-2">
                            <div className="flex items-center gap-1.5">
                                {COUNT_OPTIONS.filter((value) => value <= maxCount).map((value) => (
                                    <button
                                        key={value}
                                        type="button"
                                        className={`h-8 w-9 cursor-pointer rounded-[7px] border text-[13px] tabular-nums transition ${
                                            count === value
                                                ? "border-neutral-400 bg-neutral-200 font-semibold text-neutral-900 dark:border-neutral-400 dark:bg-neutral-700 dark:text-neutral-50"
                                                : "border-neutral-200 bg-transparent text-neutral-600 hover:border-neutral-300 dark:border-neutral-700 dark:text-neutral-300 dark:hover:border-neutral-600"
                                        }`}
                                        onClick={() => {
                                            updateConfig("count", String(value));
                                            setCountOpen(false);
                                        }}
                                    >
                                        {value}
                                    </button>
                                ))}
                            </div>
                        </PopoverContent>
                    </Popover>
                    ) : null}
                    {showTransparent ? (
                    <span
                        role="button"
                        tabIndex={0}
                        aria-pressed={transparent}
                        aria-label={t("settingsPanels.image.transparent")}
                        title={t("settingsPanels.image.transparent")}
                        className={`${chipClass} !px-1.5 @[640px]/wb:!px-3`}
                        onClick={() => updateConfig("background", transparent ? "" : "transparent")}
                        onKeyDown={(event) => {
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            updateConfig("background", transparent ? "" : "transparent");
                        }}
                    >
                        <span onClick={(event) => event.stopPropagation()}>
                            <Switch size="small" checked={transparent} onChange={(checked) => updateConfig("background", checked ? "transparent" : "")} />
                        </span>
                        {/* 窄档只留开关（文字收进 title/aria-label）：五枚要在一行放得下。
                            宽档（@[640px]/wb 以上）恢复文字。 */}
                        <span className="hidden whitespace-nowrap @[640px]/wb:inline">{t("settingsPanels.image.transparent")}</span>
                    </span>
                    ) : null}
                </div>
                {/* 积分+按钮：ml-auto 让它贴右；与 chips 同一行放不下时整块换到第二行并保持右对齐。 */}
                <div className="flex shrink-0 items-center justify-end gap-2.5 @[640px]/wb:ml-auto">
                    {/* 积分直显：默认仅展示图标+总积分，单价×张数详情收进悬停 Tooltip。 */}
                    {creditsEnabled && totalPoints > 0 ? (
                        <Tooltip
                            color={CARD_ICON_TOOLTIP_COLOR}
                            title={
                                <span className="text-white">
                                    {insufficient ? t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance }) : t("workbench.creditsDetail", { points: unitPoints, count })}
                                </span>
                            }
                        >
                            <span className={`inline-flex shrink-0 cursor-default items-center gap-1 whitespace-nowrap text-sm font-semibold tabular-nums ${insufficient ? "text-red-500" : "text-neutral-700 dark:text-neutral-200"}`}>
                                <CreditSymbol className="text-[13px] leading-none opacity-85" />
                                <span>{totalPoints}</span>
                            </span>
                        </Tooltip>
                    ) : null}
                    <button
                        type="button"
                        onClick={onGenerate}
                        disabled={!canGenerate || insufficient}
                        title={insufficient ? t("workbench.creditsInsufficient", { points: totalPoints, balance: creditsBalance }) : undefined}
                        // 非阻塞并发：开始生成按钮始终保持可点（只要有提示词且积分足够），每张生成中卡片右上角独立停止。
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

function ResultImageCard({
    image,
    index,
    caption,
    roundedClass = "rounded-xl",
    onEdit,
    onDownload,
    onSaveAsset,
    onTool,
    onInfo,
    onReuse,
    onDelete,
}: {
    image: GeneratedImage;
    index: number;
    /** 可选底部轻量文案（历史弹窗卡片默认展示提示词，悬停自动隐去让位于操作条）。 */
    caption?: string;
    roundedClass?: string;
    onEdit: (image: GeneratedImage, index: number) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onSaveAsset: (image: GeneratedImage, index: number) => void;
    /** 扩图 / 超分 / 抠图：把这张结果图当输入，弹对应弹窗。 */
    onTool: (kind: ToolKind, image: GeneratedImage) => void;
    /** 打开与画布「节点信息」同款的详情弹窗。 */
    onInfo: () => void;
    /** 复用这条记录的提示词和参数到顶部输入区（不破坏点图放大）。 */
    onReuse?: () => void;
    /** 删掉对应图片/记录。 */
    onDelete?: () => void;
}) {
    const { modal } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const currentUser = useUserStore((state) => state.user);
    const userFeatures = parseUserFeatures(currentUser?.features, currentUser?.serverRole);
    const [menuOpen, setMenuOpen] = useState(false);
    // 卡片自身的悬停态：菜单弹出时保持操作条可见，避免鼠标移入 Portal 菜单后按钮突然消失。
    const [hovered, setHovered] = useState(false);
    const origin = image.meta?.origin;
    const showOverlay = hovered || menuOpen;

    const runMenuTool = (kind: ToolKind) => {
        setMenuOpen(false);
        onTool(kind, image);
    };

    const handleMenuDelete = () => {
        if (!onDelete) return;
        setMenuOpen(false);
        modal.confirm({
            title: t("imageWorkbench.deleteLogTitle"),
            content: t("imageWorkbench.deleteLogDescription"),
            okText: t("common.delete"),
            cancelText: t("common.cancel"),
            okButtonProps: { danger: true },
            centered: true,
            onOk: onDelete,
        });
    };

    const menuButtonClass = "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] font-medium text-neutral-700 transition hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-white/[0.08]";

    // 卡片上零参数文本、零四角动作角标；底部仅在悬停/菜单打开时浮出 4 枚精简按钮，与提示词库/我的资产保持统一。
    const overlay = `pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-end bg-gradient-to-t from-black/55 via-black/15 to-transparent p-2.5 pt-8 transition-opacity duration-200 ${showOverlay ? "opacity-100" : "opacity-100 [@media(hover:hover)]:opacity-0"} [@media(hover:none)]:opacity-100`;
    const actionBarInteraction = showOverlay ? "pointer-events-auto" : "pointer-events-auto [@media(hover:hover)]:pointer-events-none";

    return (
        // 结果区是方形瓦片墙：固定 1:1 + object-cover 居中裁切，混排 16:9 / 9:16 也整齐。
        // 只作用于这个网格的展示，原图本身不裁不压。
        <div
            className={`group @container relative aspect-square overflow-hidden ${roundedClass} border border-black/[0.08] bg-black/[0.03] dark:border-white/[0.08] dark:bg-white/[0.04]`}
            onMouseEnter={() => setHovered(true)}
            onMouseMove={() => {
                if (!hovered) setHovered(true);
            }}
            onMouseLeave={() => setHovered(false)}
        >
            {/* 图片本体用 antd Image：点图=开灯箱看原图，右上角带缩放/旋转/关闭。 */}
            <div className="absolute inset-0">
                <Image
                    src={thumbnailUrl(image.dataUrl, image.storageKey)}
                    alt={t("imageWorkbench.resultAlt", { count: index + 1 })}
                    loading="lazy"
                    decoding="async"
                    className="size-full object-cover"
                    preview={{ mask: null, src: getCachedImageObjectUrl(image.storageKey) || previewImageUrl(image.dataUrl, image.storageKey, image.localOnly) }}
                    styles={{ root: { display: "block", width: "100%", height: "100%" }, image: { width: "100%", height: "100%", objectFit: "cover" } }}
                />
            </div>
            {origin ? (
                <span className="pointer-events-none absolute left-2 top-2 z-10 rounded-full bg-black/55 px-2 py-0.5 text-[10px] font-medium text-white/90 backdrop-blur-sm">
                    {origin}
                </span>
            ) : null}
            {caption ? (
                <span className={`pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/75 via-black/40 to-transparent px-2 pb-1.5 pt-6 text-[10px] leading-tight text-white/90 transition-opacity duration-150 ${showOverlay ? "opacity-0" : "opacity-100"} [@media(hover:none)]:opacity-0`}>
                    {caption}
                </span>
            ) : null}
            <div className={overlay}>
                <div className={`flex items-center gap-2 @[220px]:gap-2.5 ${actionBarInteraction}`}>
                    <Tooltip title={t("imageWorkbench.addReference", { defaultValue: "加入参考图" })} color={CARD_ICON_TOOLTIP_COLOR}>
                        <Button
                            size="small"
                            shape="round"
                            className={CARD_ICON_BUTTON_CLASS}
                            style={CARD_ICON_BUTTON_STYLE}
                            icon={<PenLine className="size-3.5" />}
                            onClick={(event) => {
                                event.stopPropagation();
                                void onEdit(image, index);
                            }}
                            aria-label={t("imageWorkbench.addReference", { defaultValue: "加入参考图" })}
                        />
                    </Tooltip>
                    <Tooltip title={t("common.download")} color={CARD_ICON_TOOLTIP_COLOR}>
                        <Button
                            size="small"
                            shape="round"
                            className={CARD_ICON_BUTTON_CLASS}
                            style={CARD_ICON_BUTTON_STYLE}
                            icon={<Download className="size-3.5" />}
                            onClick={(event) => {
                                event.stopPropagation();
                                onDownload(image, index);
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
                                void onSaveAsset(image, index);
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
                                {userFeatures.imageGen ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("maskEdit")}>
                                        <Brush className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.imageTools.maskTitle", { defaultValue: "局部修改" })}</span>
                                    </button>
                                ) : null}
                                {userFeatures.imageGen ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("layerSplit")}>
                                        <Layers className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.imageTools.layerSplitTitle", { defaultValue: "智能分层" })}</span>
                                    </button>
                                ) : null}
                                {userFeatures.imageGen ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("outpaint")}>
                                        <Maximize2 className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.editors.outpaintTitle", { defaultValue: "自由扩图" })}</span>
                                    </button>
                                ) : null}
                                {userFeatures.upscale ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("upscale")}>
                                        <Sparkles className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.editors.superResolveTitle", { defaultValue: "超清放大" })}</span>
                                    </button>
                                ) : null}
                                {userFeatures.matting ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("matting")}>
                                        <Scissors className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.editors.mattingTitle", { defaultValue: "去除背景" })}</span>
                                    </button>
                                ) : null}
                                {userFeatures.imageGen ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("angle")}>
                                        <Orbit className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.editors.angleTitle", { defaultValue: "多维视角" })}</span>
                                    </button>
                                ) : null}
                                {userFeatures.imageGen ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("lighting")}>
                                        <Sun className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.editors.lightingTitle", { defaultValue: "自由打光" })}</span>
                                    </button>
                                ) : null}
                                {userFeatures.imageGen ? (
                                    <button type="button" className={menuButtonClass} onClick={() => runMenuTool("material")}>
                                        <Gem className="size-3.5 shrink-0 opacity-75" />
                                        <span>{t("canvas.editors.materialTitle", { defaultValue: "材质替换" })}</span>
                                    </button>
                                ) : null}
                                <div className="my-1 h-px bg-neutral-200/75 dark:bg-white/[0.08]" />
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
                                        <span>{t("imageWorkbench.reuseAction", { defaultValue: "复用参数" })}</span>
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
                                    <span>{t("canvas.nodeToolbar.infoTitle")}</span>
                                </button>
                                {onDelete ? (
                                    <>
                                        <div className="my-1 h-px bg-neutral-200/75 dark:bg-white/[0.08]" />
                                        <button
                                            type="button"
                                            className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] font-medium !text-red-500 transition hover:bg-red-50 dark:!text-red-400 dark:hover:bg-red-500/12"
                                            onClick={handleMenuDelete}
                                        >
                                            <Trash2 className="size-3.5 shrink-0 opacity-85" />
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

/** 与画布内「节点信息」同款详情弹窗：展示尺寸、体积、生成日期、使用模型、耗时与完整 JSON。 */
function ResultInfoModal({
    target,
    open,
    onClose,
}: {
    target: { image: GeneratedImage; log?: GenerationLog } | null;
    open: boolean;
    onClose: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const effectiveConfig = useEffectiveConfig();
    const { t } = useTranslation();
    const [view, setView] = useState<"info" | "json">("info");

    useEffect(() => {
        if (open) setView("info");
    }, [target?.image.id, open]);

    const json = useMemo(() => {
        if (!target) return "";
        return JSON.stringify(
            target,
            (key, value) => {
                if (key === "dataUrl" && typeof value === "string" && value.startsWith("data:image/")) {
                    return "[base64 image]";
                }
                return value;
            },
            2,
        );
    }, [target]);

    const image = target?.image;
    const log = target?.log;
    const meta = image?.meta;
    const modelName = meta?.model || log?.model;
    const displayModelName = useMemo(() => nodeModelLabel(effectiveConfig, modelName, t), [effectiveConfig, modelName, t]);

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
        <Modal className="canvas-node-info-modal" title={title} open={open && Boolean(image)} centered footer={null} onCancel={onClose}>
            {image ? (
                <div className="h-[56vh] min-h-[360px] select-text text-sm">
                    {view === "info" ? (
                        <div className="thin-scrollbar h-full space-y-3 overflow-auto pr-1">
                            <ResultInfoRow label="ID" value={image.id} />
                            {log?.title ? <ResultInfoRow label={t("canvas.nodeToolbar.name")} value={log.title} /> : null}
                            <ResultInfoRow label={t("canvas.nodeToolbar.type")} value={t("assets.kinds.image")} />
                            <ResultInfoRow label={t("canvas.nodeToolbar.size")} value={`${image.width} x ${image.height}`} />
                            {meta?.size && meta.size !== "auto" ? <ResultInfoRow label={t("imageWorkbench.aspectShort")} value={meta.size} /> : null}
                            {meta?.resolution && meta.resolution !== "auto" ? <ResultInfoRow label={t("imageWorkbench.qualityShort")} value={meta.resolution.toUpperCase()} /> : null}
                            <ResultInfoRow label={t("canvas.nodeToolbar.status")} value={log?.status || "success"} />
                            {log?.prompt ? <ResultInfoRow label={t("canvas.configNode.prompt")} value={log.prompt} /> : null}
                            {image.bytes ? <ResultInfoRow label={t("canvas.nodeToolbar.imageSize")} value={formatBytes(image.bytes)} /> : null}
                            {log?.createdAt ? <ResultInfoRow label={t("canvas.nodeToolbar.createdAt")} value={formatResultDateTime(log.createdAt)} /> : null}
                            {displayModelName ? <ResultInfoRow label={t("canvas.nodeToolbar.model")} value={displayModelName} /> : null}
                            <ResultInfoRow label={t("canvas.nodeToolbar.generationDuration")} value={`${(image.durationMs / 1000).toFixed(1)}s`} />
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

function ResultInfoRow({ label, value }: { label: string; value: ReactNode }) {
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

function toolJobLabel(kind: ToolKind, t: ReturnType<typeof useTranslation>["t"]) {
    switch (kind) {
        case "maskEdit":
            return t("canvas.imageTools.maskTitle", { defaultValue: "局部修改" });
        case "layerSplit":
            return t("canvas.imageTools.layerSplitTitle", { defaultValue: "智能分层" });
        case "outpaint":
            return t("canvas.editors.outpaintTitle", { defaultValue: "自由扩图" });
        case "upscale":
            return t("canvas.editors.superResolveTitle", { defaultValue: "超清放大" });
        case "matting":
            return t("canvas.editors.mattingTitle", { defaultValue: "去除背景" });
        case "angle":
            return t("canvas.editors.angleTitle", { defaultValue: "多维视角" });
        case "lighting":
            return t("canvas.editors.lightingTitle", { defaultValue: "自由打光" });
        case "material":
            return t("canvas.editors.materialTitle", { defaultValue: "材质替换" });
    }
}

function PendingImageCard({
    startedAt,
    kind = "generate",
    label,
    totalLayers,
    completedLayers,
    onCancel,
}: {
    startedAt?: number;
    kind?: "generate" | "matting" | "superResolve";
    label?: string;
    /** 智能分层：当前进度（已完成/总层数） */
    totalLayers?: number;
    completedLayers?: number;
    onCancel?: () => void;
}) {
    const { t } = useTranslation();
    // 复用画布节点那套生成中动效（点阵呼吸 + 扫光 + 估算百分比胶囊），并在右上角提供与智能工具统一的深色磨砂停止按钮。
    return (
        <div className="relative aspect-square overflow-hidden rounded-xl border border-black/[0.08] bg-black/[0.03] dark:border-white/[0.08] dark:bg-white/[0.04]">
            <CanvasNodeLoadingBackdrop startedAt={startedAt} kind={kind} />
            {label ? (
                <div
                    className="pointer-events-none absolute left-2 top-2 z-10 flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium backdrop-blur-md"
                    style={CARD_ICON_BUTTON_STYLE}
                >
                    <span>{label}</span>
                    {totalLayers ? (
                        <span className="opacity-80">
                            {completedLayers ?? 0}/{totalLayers}
                        </span>
                    ) : null}
                </div>
            ) : null}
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

function FailedImageCard({ error, onRetry, onDismiss }: { error: string; onRetry: () => void; onDismiss?: () => void }) {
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

/**
 * 「最近生成」用的历史图列表：按记录时间倒序摊平成图片，去重掉当前结果卡里已展示的图。
 * 摊平而不是按记录分组，是因为结果区是图片网格 —— 每条记录可能有 1~4 张。
 */
function recentLogImages(logs: GenerationLog[], max = 24, excludeIds?: Set<string>) {
    if (max <= 0) return [];
    return logs
        .flatMap((log) => log.images.filter((image) => !excludeIds?.has(image.id)).map((image) => ({ image, log })))
        .slice(0, max)
        .map((item, index) => ({ ...item, index }));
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

function LogPanel({
    logs,
    onEdit,
    onDownload,
    onSaveAsset,
    onTool,
    onInfo,
    onReuse,
    onDeleteImage,
}: {
    logs: GenerationLog[];
    onEdit: (image: GeneratedImage, index: number) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onSaveAsset: (image: GeneratedImage, index: number) => void;
    onTool: (kind: ToolKind, image: GeneratedImage) => void;
    onInfo: (image: GeneratedImage, log: GenerationLog) => void;
    onReuse: (log: GenerationLog) => void;
    onDeleteImage: (log: GenerationLog, imageId: string) => void;
}) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const dayGroups = useMemo(() => {
        const now = Date.now();
        const todayKey = localDayKey(now);
        const yesterdayKey = localDayKey(now - 86_400_000);
        const groups = new Map<string, Array<{ log: GenerationLog; image: GeneratedImage; index: number; key: string }>>();
        let flatIndex = 0;
        for (const log of logs) {
            if (!log.images.length) continue;
            const dayKey = localDayKey(log.createdAt);
            const bucket = groups.get(dayKey) || [];
            for (const image of log.images) {
                bucket.push({ log, image, index: flatIndex++, key: `${log.id}-${image.id}` });
            }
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

    return (
        <>
            {dayGroups.length ? (
                <Image.PreviewGroup preview={{ zIndex: 1200 }}>
                    <div className="space-y-4 pb-2">
                        {dayGroups.map((group) => (
                            <section key={group.dayKey}>
                                <div className="sticky top-0 z-10 mb-2 py-1.5" style={stickyStyle}>
                                    <span className="text-xs font-semibold tracking-tight text-neutral-700 dark:text-neutral-200">{group.label}</span>
                                </div>
                                <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-5">
                                    {group.items.map(({ log, image, index, key }) => (
                                        <ResultImageCard
                                            key={key}
                                            image={image}
                                            index={index}
                                            caption={log.prompt}
                                            roundedClass="rounded-lg"
                                            onEdit={onEdit}
                                            onDownload={onDownload}
                                            onSaveAsset={onSaveAsset}
                                            onTool={onTool}
                                            onInfo={() => onInfo(image, log)}
                                            onReuse={() => onReuse(log)}
                                            onDelete={() => onDeleteImage(log, image.id)}
                                        />
                                    ))}
                                </div>
                            </section>
                        ))}
                    </div>
                </Image.PreviewGroup>
            ) : (
                <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-neutral-300 text-sm text-neutral-500 dark:border-neutral-700">{t("workbench.noLogs")}</div>
            )}
        </>
    );
}
