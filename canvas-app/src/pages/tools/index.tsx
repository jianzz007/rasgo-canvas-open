import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useNavigate } from "react-router-dom";
import { nanoid } from "nanoid";
import { App, Button, Image, Modal, Tooltip } from "antd";
import { ClipboardPaste, FolderPlus, History, LoaderCircle, Plus, Upload, X, ZoomIn } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { CanvasLayerSplitParams } from "@/components/canvas/canvas-node-layer-split-dialog";
import type { SvgEditorApplyPayload, SvgExportedLayer, SvgLayeringGenerateRequest } from "@/components/canvas/canvas-node-svg-editor-dialog";
import type { CanvasImageLightingParams } from "@/components/canvas/canvas-node-lighting-dialog";
import type { CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import type { CanvasImageMaterialParams } from "@/components/canvas/canvas-node-material-dialog";
import type { CanvasImageMattingParams } from "@/components/canvas/canvas-node-matting-dialog";
import type { CanvasImageSuperResolveParams } from "@/components/canvas/canvas-node-super-resolve-dialog";
import type { CanvasOutpaintParams } from "@/components/canvas/canvas-outpaint-dialog";
import { ToolResultGallery } from "@/components/tools/tool-result-gallery";
import { ModelSetupBanner } from "@/components/layout/model-setup-guide";
import { SMART_TOOL_IMAGE_MIME, ToolShowcaseCard } from "@/components/tools/tool-showcase-card";
import { writePendingToolsToCanvas } from "@/lib/canvas/pending-tools-to-canvas";
import { readImageMeta } from "@/lib/image-utils";
import { readSmartToolPrefs, resolvePreferredImageModel } from "@/lib/tools/smart-tools-prefs";
import {
    isSmartToolAllowed,
    SMART_TOOLS,
    SMART_TOOL_BY_ID,
    type SmartToolId,
    type SmartToolMeta,
} from "@/lib/tools/smart-tools-registry";
import {
    runAngleTool,
    runLayerSplitTool,
    runLightingTool,
    runMaskEditTool,
    runMaterialTool,
    runMattingTool,
    runOutpaintTool,
    runSuperResolveTool,
    type SmartToolImageRef,
    type SmartToolOutputImage,
} from "@/lib/tools/smart-tools-runner";
import { SMART_TOOLS_HANDOFF_EVENT, type SmartToolsHandoffDetail } from "@/lib/workbench-handoff";
import { parseUserFeatures } from "@/services/api/auth";
import { uploadImage } from "@/services/image-storage";
import { syncSmartToolsHistoryNow } from "@/services/user-data-sync";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { requireLogin } from "@/stores/use-auth-modal-store";
import { canvasModelsByCapability, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { generateNonNativeLayeredSvg } from "@/lib/canvas/canvas-svg-non-native";
import { fetchSvgText, requestSvgLayering, saveEditedSvg, type SvgLayeringResolution } from "@/services/api/svg-tools";
import { useSmartToolsStore, type SmartToolHistoryRecord } from "@/stores/use-smart-tools-store";
import { useUserStore } from "@/stores/use-user-store";

const AssetPickerModal = lazy(() =>
    import("@/components/canvas/asset-picker-modal").then((m) => ({ default: m.AssetPickerModal })),
);
const CanvasNodeMaskEditDialog = lazy(() =>
    import("@/components/canvas/canvas-node-mask-edit-dialog").then((m) => ({ default: m.CanvasNodeMaskEditDialog })),
);
const CanvasNodeLayerSplitDialog = lazy(() =>
    import("@/components/canvas/canvas-node-layer-split-dialog").then((m) => ({ default: m.CanvasNodeLayerSplitDialog })),
);
const CanvasNodeSvgEditorDialog = lazy(() =>
    import("@/components/canvas/canvas-node-svg-editor-dialog").then((m) => ({ default: m.CanvasNodeSvgEditorDialog })),
);
const CanvasOutpaintDialog = lazy(() =>
    import("@/components/canvas/canvas-outpaint-dialog").then((m) => ({ default: m.CanvasOutpaintDialog })),
);
const CanvasNodeSuperResolveDialog = lazy(() =>
    import("@/components/canvas/canvas-node-super-resolve-dialog").then((m) => ({ default: m.CanvasNodeSuperResolveDialog })),
);
const CanvasNodeMattingDialog = lazy(() =>
    import("@/components/canvas/canvas-node-matting-dialog").then((m) => ({ default: m.CanvasNodeMattingDialog })),
);
const CanvasNodeAngleDialog = lazy(() =>
    import("@/components/canvas/canvas-node-angle-dialog").then((m) => ({ default: m.CanvasNodeAngleDialog })),
);
const CanvasNodeLightingDialog = lazy(() =>
    import("@/components/canvas/canvas-node-lighting-dialog").then((m) => ({ default: m.CanvasNodeLightingDialog })),
);
const CanvasNodeMaterialDialog = lazy(() =>
    import("@/components/canvas/canvas-node-material-dialog").then((m) => ({ default: m.CanvasNodeMaterialDialog })),
);

type ActiveToolSession = {
    toolId: SmartToolId;
    image: SmartToolImageRef;
};

/**
 * 首页「智能工具」左窄右宽工作台（宽屏独立双栏滚动，窄屏自动回退上下单滚动）：
 * - 左侧固定窄栏：置顶紧凑工作图胶囊 + 2 列自适应工具画廊（全部工具直达不折叠，后续新增工具自然向下滚动）；
 * - 右侧全高画廊：「最近处理」自适应多列网格（独立滚动，支持直接把成品拖拽到左侧工具卡接力）。
 */
export default function SmartToolsPage() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const { i18n, t } = useTranslation();
    const isEn = i18n.language === "en-US";

    const isReady = useUserStore((state) => state.isReady);
    const currentUser = useUserStore((state) => state.user);
    const userFeatures = useMemo(
        () => parseUserFeatures(currentUser?.features, currentUser?.serverRole),
        [currentUser?.features, currentUser?.serverRole],
    );
    const allowedToolIds = useMemo(
        () => SMART_TOOLS.filter((tool) => isSmartToolAllowed(tool.id, userFeatures)).map((tool) => tool.id),
        [userFeatures],
    );

    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const canvasCreateProject = useCanvasStore((state) => state.createProject);

    const workingImage = useSmartToolsStore((state) => state.workingImage);
    const setWorkingImage = useSmartToolsStore((state) => state.setWorkingImage);
    const runningJobs = useSmartToolsStore((state) => state.runningJobs);
    const history = useSmartToolsStore((state) => state.history);
    const hydrateHistory = useSmartToolsStore((state) => state.hydrateHistory);
    const resetForLogout = useSmartToolsStore((state) => state.resetForLogout);
    const startJob = useSmartToolsStore((state) => state.startJob);
    const cancelJob = useSmartToolsStore((state) => state.cancelJob);
    const removeHistoryItem = useSmartToolsStore((state) => state.removeHistoryItem);

    const [dockDragOver, setDockDragOver] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [logsOpen, setLogsOpen] = useState(false);
    const [workingPreviewOpen, setWorkingPreviewOpen] = useState(false);
    const [activeSession, setActiveSession] = useState<ActiveToolSession | null>(null);
    const [dialogModel, setDialogModel] = useState("");

    const recentHistory = useMemo(() => history.slice(0, 24), [history]);

    const dockDragDepthRef = useRef(0);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const pendingToolAfterPickRef = useRef<SmartToolId | null>(null);

    const userId = currentUser?.id || null;
    useEffect(() => {
        if (!isReady) return;
        if (!userId) {
            resetForLogout();
            return;
        }
        void hydrateHistory(userId);
        void syncSmartToolsHistoryNow();
    }, [hydrateHistory, isReady, resetForLogout, userId]);

    // 切回浏览器标签/窗口时静默拉取一次云端最新历史（跨设备无刷新同步）
    useEffect(() => {
        if (!isReady || !userId) return;
        const onWake = () => {
            if (document.visibilityState === "hidden") return;
            void syncSmartToolsHistoryNow();
        };
        window.addEventListener("focus", onWake);
        document.addEventListener("visibilitychange", onWake);
        return () => {
            window.removeEventListener("focus", onWake);
            document.removeEventListener("visibilitychange", onWake);
        };
    }, [isReady, userId]);

    const openToolWithImage = useCallback(
        (toolId: SmartToolId, image: SmartToolImageRef) => {
            const fallbackModel = effectiveConfig.imageModel || effectiveConfig.model || "";
            const availableImageModels = canvasModelsByCapability(effectiveConfig, "image");
            const savedModel = readSmartToolPrefs(toolId).model;
            setDialogModel(resolvePreferredImageModel(savedModel, availableImageModels, fallbackModel));
            setActiveSession({ toolId, image });
        },
        [effectiveConfig],
    );

    const uploadAndApply = useCallback(
        async (file: File, openToolId?: SmartToolId | null) => {
            if (!file.type.startsWith("image/")) {
                message.warning(isEn ? "Please choose an image file" : "请选择图片文件");
                return;
            }
            setUploading(true);
            try {
                const uploaded = await uploadImage(file, { compress: true });
                const ref: SmartToolImageRef = {
                    url: uploaded.url,
                    storageKey: uploaded.storageKey,
                    width: uploaded.width,
                    height: uploaded.height,
                    mimeType: uploaded.mimeType,
                    name: file.name,
                };
                setWorkingImage(ref);
                if (openToolId) {
                    openToolWithImage(openToolId, ref);
                }
            } catch (err) {
                message.error(err instanceof Error ? err.message : isEn ? "Upload failed" : "图片上传失败");
            } finally {
                setUploading(false);
            }
        },
        [isEn, message, openToolWithImage, setWorkingImage],
    );

    // 全局 Ctrl+V 粘贴图片直接落入工作图槽（弹窗打开时不抢焦点）
    useEffect(() => {
        if (activeSession || assetPickerOpen) return;
        const onPaste = (event: ClipboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("input,textarea,[contenteditable='true']")) return;
            const items = Array.from(event.clipboardData?.items || []);
            const imgItem = items.find((item) => item.type.startsWith("image/"));
            const file = imgItem?.getAsFile();
            if (!file) return;
            event.preventDefault();
            requireLogin(() => {
                void uploadAndApply(file, null);
            });
        };
        window.addEventListener("paste", onPaste);
        return () => window.removeEventListener("paste", onPaste);
    }, [activeSession, assetPickerOpen, uploadAndApply]);

    // 监听跨页面快捷交接事件
    useEffect(() => {
        const onHandoff = (event: Event) => {
            const detail = (event as CustomEvent<SmartToolsHandoffDetail>).detail;
            if (!detail?.image?.url) return;
            setWorkingImage(detail.image);
            if (detail.toolId && SMART_TOOL_BY_ID[detail.toolId]) {
                requireLogin(() => {
                    openToolWithImage(detail.toolId!, detail.image);
                });
            }
        };
        window.addEventListener(SMART_TOOLS_HANDOFF_EVENT, onHandoff);
        return () => window.removeEventListener(SMART_TOOLS_HANDOFF_EVENT, onHandoff);
    }, [openToolWithImage, setWorkingImage]);

    // 点击工具卡：有工作图 1 步直开工具；无工作图直唤系统文件选择器（不弹中间选图弹窗），选完即直开该工具
    const handleSelectTool = useCallback(
        (tool: SmartToolMeta) => {
            requireLogin(() => {
                if (workingImage?.url) {
                    openToolWithImage(tool.id, workingImage);
                } else {
                    pendingToolAfterPickRef.current = tool.id;
                    fileInputRef.current?.click();
                }
            });
        },
        [openToolWithImage, workingImage],
    );

    const handleDropFileOnTool = useCallback(
        (tool: SmartToolMeta, file: File) => {
            requireLogin(() => {
                void uploadAndApply(file, tool.id);
            });
        },
        [uploadAndApply],
    );

    const handleDropImageRefOnTool = useCallback(
        (tool: SmartToolMeta, image: SmartToolImageRef) => {
            requireLogin(() => {
                setWorkingImage(image);
                openToolWithImage(tool.id, image);
            });
        },
        [openToolWithImage, setWorkingImage],
    );

    const addWorkingFromClipboard = async () => {
        if (!requireLogin()) return;
        if (!window.isSecureContext || !navigator.clipboard?.read) {
            message.info(t("imageWorkbench.clipboardInsecure"));
            return;
        }
        try {
            const items = await navigator.clipboard.read();
            for (const item of items) {
                const imgType = item.types.find((type) => type.startsWith("image/"));
                if (imgType) {
                    const blob = await item.getType(imgType);
                    const file = new File([blob], "clipboard.png", { type: imgType });
                    await uploadAndApply(file, null);
                    return;
                }
            }
            message.error(t("imageWorkbench.clipboardEmpty"));
        } catch {
            message.error(t("imageWorkbench.clipboardEmpty"));
        }
    };

    const handleDockDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        dockDragDepthRef.current = 0;
        setDockDragOver(false);
        const internalRaw = event.dataTransfer.getData(SMART_TOOL_IMAGE_MIME);
        if (internalRaw) {
            try {
                const parsed = JSON.parse(internalRaw) as SmartToolImageRef;
                if (parsed?.url) {
                    setWorkingImage(parsed);
                    return;
                }
            } catch {
                /* ignore */
            }
        }
        const file = Array.from(event.dataTransfer.files || []).find((f) => f.type.startsWith("image/"));
        if (file) {
            requireLogin(() => {
                void uploadAndApply(file, null);
            });
        }
    };

    const handleAssetInsert = async (payload: InsertAssetPayload) => {
        setAssetPickerOpen(false);
        if (payload.kind !== "image" && payload.kind !== "character") {
            message.warning(isEn ? "Please choose an image asset" : "请选择图片资产");
            return;
        }
        const url = payload.dataUrl || "";
        if (!url) return;
        const meta = await readImageMeta(url).catch(() => null);
        setWorkingImage({
            url,
            storageKey: payload.storageKey,
            width: meta?.width,
            height: meta?.height,
            name: payload.title,
        });
    };

    const checkImageGenReady = useCallback(
        (modelOverride?: string) => {
            const cfg = modelOverride ? { ...effectiveConfig, model: modelOverride } : effectiveConfig;
            if (!isAiConfigReady(cfg, cfg.model)) {
                openConfigDialog(true);
                return false;
            }
            return true;
        },
        [effectiveConfig, isAiConfigReady, openConfigDialog],
    );

    const notifyDone = useCallback(
        (toolId: SmartToolId) => {
            const meta = SMART_TOOL_BY_ID[toolId];
            const label = meta ? (isEn ? meta.titleEn : meta.titleZh) : "";
            message.success(isEn ? `${label} completed` : `${label}完成`);
        },
        [isEn, message],
    );

    const notifyFail = useCallback(
        (error: Error) => {
            message.error(error.message || (isEn ? "Processing failed" : "处理失败，请重试"));
        },
        [isEn, message],
    );

    // ── 7 项工具提交处理（非阻塞：立刻关弹窗，右侧实时浮现进度卡） ──
    const handleConfirmMaskEdit = (payload: CanvasImageMaskEditPayload) => {
        if (!activeSession) return;
        if (!checkImageGenReady(payload.model)) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "maskEdit",
            source,
            ({ signal }) => runMaskEditTool(source, payload, effectiveConfig, signal),
            { onSuccess: () => notifyDone("maskEdit"), onError: notifyFail },
        );
    };

    const handleConfirmLayerSplit = (params: CanvasLayerSplitParams) => {
        if (!activeSession) return;
        if (!checkImageGenReady(params.model)) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "layerSplit",
            source,
            ({ signal, onLayerProgress }) =>
                runLayerSplitTool(source, params, effectiveConfig, {
                    signal,
                    onProgress: onLayerProgress,
                }),
            {
                totalLayers: params.count,
                onSuccess: (record) => {
                    if (record.cancelled) message.warning(isEn ? `Cancelled: ${record.outputs.length} layers done, credits for unfinished layers refunded` : `已取消：已出 ${record.outputs.length} 层，未出层积分已退回`);
                    else notifyDone("layerSplit");
                },
                onCancelled: () => message.warning(isEn ? "Cancelled: no layers generated, all credits refunded" : "已取消：本次未出图，积分已全额退回"),
                onError: notifyFail,
            },
        );
    };

    const handleConfirmOutpaint = (params: CanvasOutpaintParams) => {
        if (!activeSession) return;
        if (!checkImageGenReady(params.model)) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "outpaint",
            source,
            ({ signal }) => runOutpaintTool(source, params, effectiveConfig, signal),
            { onSuccess: () => notifyDone("outpaint"), onError: notifyFail },
        );
    };

    const handleConfirmSuperResolve = (params: CanvasImageSuperResolveParams) => {
        if (!activeSession) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "superResolve",
            source,
            ({ signal }) => runSuperResolveTool(source, params, signal),
            { onSuccess: () => notifyDone("superResolve"), onError: notifyFail },
        );
    };

    const handleConfirmMatting = (params: CanvasImageMattingParams) => {
        if (!activeSession) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "matting",
            source,
            ({ signal }) => runMattingTool(source, params, signal),
            { onSuccess: () => notifyDone("matting"), onError: notifyFail },
        );
    };

    const handleConfirmAngle = (params: CanvasImageAngleParams) => {
        if (!activeSession) return;
        if (!checkImageGenReady(params.model)) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "angle",
            source,
            ({ signal }) => runAngleTool(source, params, effectiveConfig, signal),
            { onSuccess: () => notifyDone("angle"), onError: notifyFail },
        );
    };

    const handleConfirmLighting = (params: CanvasImageLightingParams) => {
        if (!activeSession) return;
        if (!checkImageGenReady(params.model)) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "lighting",
            source,
            ({ signal }) => runLightingTool(source, params, effectiveConfig, signal),
            { onSuccess: () => notifyDone("lighting"), onError: notifyFail },
        );
    };

    const handleConfirmMaterial = (params: CanvasImageMaterialParams) => {
        if (!activeSession) return;
        if (!checkImageGenReady(params.model)) return;
        const source = activeSession.image;
        setActiveSession(null);
        startJob(
            "material",
            source,
            ({ signal }) => runMaterialTool(source, params, effectiveConfig, signal),
            { onSuccess: () => notifyDone("material"), onError: notifyFail },
        );
    };

    const handleChainTool = useCallback(
        (toolId: SmartToolId, image: SmartToolImageRef) => {
            if (!isSmartToolAllowed(toolId, userFeatures)) {
                message.warning(isEn ? "This tool is disabled for your account" : "当前账号暂未开通该工具");
                return;
            }
            requireLogin(() => {
                setWorkingImage(image);
                openToolWithImage(toolId, image);
            });
        },
        [isEn, message, openToolWithImage, setWorkingImage, userFeatures],
    );

    const handleEditSvgFromHistory = useCallback(
        (record: SmartToolHistoryRecord, output: SmartToolOutputImage) => {
            if (!output.svgUrl) return;
            const target: SmartToolImageRef = {
                url: output.url || record.source.url,
                storageKey: output.storageKey,
                width: output.width,
                height: output.height,
                mimeType: output.mimeType,
                name: output.label || record.source.name || (isEn ? "Vector edit" : "矢量编辑"),
                svgUrl: output.svgUrl,
                svgStorageKey: output.svgStorageKey,
            };
            setWorkingImage(target);
            setActiveSession({ toolId: "svgLayering", image: target });
        },
        [isEn, setWorkingImage],
    );

    const handleStartSvgGenerate = useCallback(
        (req: SvgLayeringGenerateRequest) => {
            const source = activeSession?.image;
            if (!source) return;
            // 点击生成即刻收起弹窗，转入右侧「最近生成」后台任务队列展示进度并落库
            setActiveSession(null);
            startJob(
                "svgLayering",
                source,
                async ({ signal }) => {
                    let svgUrl = "";
                    let svgStorageKey = "";
                    let previewDataUrl: string | null = null;
                    if (req.isNative && req.nativeChannel) {
                        const resUpper = (req.resolution === "auto" ? "1K" : req.resolution.toUpperCase()) as SvgLayeringResolution;
                        const nativeModelRef = `${req.nativeChannel.model}（${req.nativeChannel.name}）`;
                        const res = await requestSvgLayering(
                            {
                                image: source.url,
                                prompt: req.prompt || undefined,
                                model: nativeModelRef,
                                resolution: resUpper,
                                size: "auto",
                                name: req.nodeTitle || source.name || "layered",
                            },
                            signal,
                        );
                        svgUrl = res.svgUrl;
                        svgStorageKey = res.svgStorageKey;
                        previewDataUrl = res.previewDataUrl || null;
                    } else {
                        const nonNative = await generateNonNativeLayeredSvg({
                            config: effectiveConfig,
                            imageUrl: source.url,
                            imageModel: req.effectiveModel,
                            visionModel: req.effectiveVisionModel,
                            resolution: req.resolution,
                            userHint: req.prompt || undefined,
                            signal,
                        });
                        const saved = await saveEditedSvg({ svgText: nonNative.svgText, name: req.nodeTitle || source.name || "layered" }, signal);
                        svgUrl = saved.svgUrl;
                        svgStorageKey = saved.svgStorageKey;
                    }

                    // 尽量把 SVG 栅格化为 PNG 缩略图供「最近生成」卡片预览；失败则回退到上游预览或原图
                    let thumbUrl = previewDataUrl || source.url;
                    let thumbStorageKey = previewDataUrl ? undefined : source.storageKey;
                    let thumbWidth = source.width || 1024;
                    let thumbHeight = source.height || 1024;
                    let thumbMime = source.mimeType || "image/png";
                    try {
                        const [rawXml, dialogMod] = await Promise.all([
                            fetchSvgText(svgUrl, signal),
                            import("@/components/canvas/canvas-node-svg-editor-dialog"),
                        ]);
                        const rendered = await dialogMod.rasterizeSvgXmlToPng(rawXml);
                        const uploaded = await uploadImage(rendered.pngDataUrl, { compress: false });
                        thumbUrl = uploaded.url;
                        thumbStorageKey = uploaded.storageKey;
                        thumbWidth = uploaded.width || rendered.width || thumbWidth;
                        thumbHeight = uploaded.height || rendered.height || thumbHeight;
                        thumbMime = uploaded.mimeType || "image/png";
                    } catch {
                        if (previewDataUrl) {
                            try {
                                const uploaded = await uploadImage(previewDataUrl, { compress: false });
                                thumbUrl = uploaded.url;
                                thumbStorageKey = uploaded.storageKey;
                                thumbWidth = uploaded.width || thumbWidth;
                                thumbHeight = uploaded.height || thumbHeight;
                                thumbMime = uploaded.mimeType || "image/png";
                            } catch {
                                /* 回退原图展示，SVG 文件仍已落库可编辑 */
                            }
                        }
                    }

                    setWorkingImage({ ...source, svgUrl, svgStorageKey });
                    return {
                        source,
                        outputs: [
                            {
                                id: nanoid(),
                                url: thumbUrl,
                                storageKey: thumbStorageKey,
                                width: thumbWidth,
                                height: thumbHeight,
                                mimeType: thumbMime,
                                label: isEn ? "Vector edit" : "矢量编辑",
                                svgUrl,
                                svgStorageKey,
                            },
                        ],
                        summary: "SVG",
                    };
                },
                { onSuccess: () => notifyDone("svgLayering"), onError: notifyFail },
            );
        },
        [activeSession?.image, effectiveConfig, isEn, notifyDone, notifyFail, setWorkingImage, startJob],
    );

    const handleOpenInCanvas = useCallback(
        (record: SmartToolHistoryRecord) => {
            requireLogin(async () => {
                if (!useCanvasStore.getState().hydrated) {
                    await useCanvasStore.getState().syncProjects();
                }
                const meta = SMART_TOOL_BY_ID[record.toolId];
                const title = meta ? (isEn ? meta.titleEn : meta.titleZh) : "智能工具";
                writePendingToolsToCanvas({
                    toolId: record.toolId,
                    title,
                    source: record.source,
                    outputs: record.outputs,
                    model: record.model,
                });
                const id = canvasCreateProject(title);
                navigate(`/canvas/${id}?mode=tools`);
            });
        },
        [canvasCreateProject, isEn, navigate],
    );

    return (
        <div className="@container/wb thin-scrollbar flex h-full min-h-0 flex-col overflow-y-auto bg-[#f7f7f7] text-[#171717] @[820px]/wb:overflow-hidden dark:bg-[#101114] dark:text-[#f5f5f5]">
            {/* 隐藏文件输入：无图点工具卡时直唤系统选图，选完直接进入工具，零二次弹窗 */}
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    const targetTool = pendingToolAfterPickRef.current;
                    pendingToolAfterPickRef.current = null;
                    if (file) void uploadAndApply(file, targetTool);
                }}
            />

            <ModelSetupBanner />
            <div className="flex flex-col gap-3 p-3 @[640px]/wb:gap-4 @[640px]/wb:p-4 @[820px]/wb:min-h-0 @[820px]/wb:flex-1 @[820px]/wb:flex-row">
                {/* ── 左侧工具栏：保持 2 列布局，2K 宽屏相比 1080p 适度加宽让封面更大更清晰 ── */}
                <section className="flex shrink-0 flex-col rounded-[12px] border border-black/[0.07] bg-white @[820px]/wb:min-h-0 @[820px]/wb:w-[348px] @[820px]/wb:overflow-hidden @[1120px]/wb:w-[384px] @[1480px]/wb:w-[448px] @[1840px]/wb:w-[488px] dark:border-white/[0.08] dark:bg-[#18191e]">
                    <div className="shrink-0 p-3 pb-2.5 @[1480px]/wb:p-4 @[1480px]/wb:pb-3">
                        <div className="flex items-center gap-2">
                            <div
                                onDragEnter={(e) => {
                                    e.preventDefault();
                                    dockDragDepthRef.current += 1;
                                    setDockDragOver(true);
                                }}
                                onDragOver={(e) => {
                                    e.preventDefault();
                                    e.dataTransfer.dropEffect = "copy";
                                }}
                                onDragLeave={(e) => {
                                    e.preventDefault();
                                    dockDragDepthRef.current = Math.max(0, dockDragDepthRef.current - 1);
                                    if (!dockDragDepthRef.current) setDockDragOver(false);
                                }}
                                onDrop={handleDockDrop}
                                className={`flex w-full min-w-0 items-center justify-between gap-2 rounded-[10px] border px-2 py-1.5 transition-colors @[1480px]/wb:min-h-[54px] @[1480px]/wb:px-3 @[1480px]/wb:py-2.5 ${
                                    dockDragOver
                                        ? "border-dashed border-neutral-900 bg-black/[0.04] dark:border-neutral-100 dark:bg-white/[0.07]"
                                        : workingImage
                                          ? "border-black/[0.08] bg-black/[0.025] dark:border-white/[0.09] dark:bg-white/[0.04]"
                                          : "border-black/[0.08] bg-black/[0.025] @[1480px]/wb:border-dashed @[1480px]/wb:border-black/[0.14] dark:border-white/[0.09] dark:bg-white/[0.04] dark:@[1480px]/wb:border-white/[0.16]"
                                }`}
                            >
                                {workingImage ? (
                                    <div className="flex min-w-0 flex-1 items-center gap-2">
                                        <button
                                            type="button"
                                            onClick={() => setWorkingPreviewOpen(true)}
                                            aria-label={isEn ? "Preview" : "查看大图"}
                                            className="group relative size-7 shrink-0 cursor-zoom-in overflow-hidden rounded-[6px] border border-black/[0.08] bg-black/[0.03] @[1480px]/wb:size-9 dark:border-white/[0.1] dark:bg-white/[0.04]"
                                        >
                                            <img
                                                src={workingImage.url}
                                                alt={workingImage.name || ""}
                                                className="h-full w-full object-cover"
                                            />
                                            <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/45 text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                                                <ZoomIn className="size-3" />
                                            </span>
                                        </button>
                                        <span className="min-w-0 flex-1 truncate text-xs font-medium">
                                            {workingImage.name || (isEn ? "Image" : "已选图片")}
                                        </span>
                                        {workingImage.width && workingImage.height ? (
                                            <span className="inline-flex h-5 shrink-0 items-center rounded border border-black/[0.08] bg-black/[0.03] px-1.5 text-[11px] tabular-nums text-neutral-500 dark:border-white/[0.09] dark:bg-white/[0.05] dark:text-neutral-400">
                                                {workingImage.width} × {workingImage.height}
                                            </span>
                                        ) : null}
                                    </div>
                                ) : (
                                    <button
                                        type="button"
                                        disabled={uploading}
                                        onClick={() => {
                                            requireLogin(() => {
                                                pendingToolAfterPickRef.current = null;
                                                fileInputRef.current?.click();
                                            });
                                        }}
                                        className="group inline-flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[6px] px-1 py-0.5 text-left text-xs font-medium text-neutral-600 transition hover:bg-black/[0.04] hover:text-neutral-900 disabled:cursor-wait @[1480px]/wb:gap-2.5 @[1480px]/wb:text-[13px] dark:text-neutral-300 dark:hover:bg-white/[0.07] dark:hover:text-neutral-100"
                                    >
                                        <span className="grid size-6 shrink-0 place-items-center rounded-[6px] border border-dashed border-black/[0.2] text-neutral-400 transition group-hover:border-neutral-500 group-hover:text-neutral-700 @[1480px]/wb:size-7 dark:border-white/[0.22] dark:group-hover:border-white/40 dark:group-hover:text-neutral-200">
                                            {uploading ? (
                                                <LoaderCircle className="size-3.5 animate-spin" />
                                            ) : (
                                                <Plus className="size-3.5" strokeWidth={1.75} />
                                            )}
                                        </span>
                                        <span className="truncate">
                                            {uploading
                                                ? isEn
                                                    ? "Uploading…"
                                                    : "上传中…"
                                                : isEn
                                                  ? "Upload or drop image"
                                                  : "上传或拖入图片"}
                                        </span>
                                    </button>
                                )}

                                <span
                                    aria-hidden="true"
                                    className="h-3.5 w-px shrink-0 bg-black/[0.08] dark:bg-white/[0.1]"
                                />

                                <div className="flex shrink-0 items-center gap-0.5">
                                    <Tooltip title={t("workbench.clipboard")}>
                                        <Button
                                            type="text"
                                            size="small"
                                            aria-label={t("workbench.clipboard")}
                                            className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500 hover:!text-neutral-900 dark:text-neutral-400 dark:hover:!text-neutral-100"
                                            icon={<ClipboardPaste className="size-3.5" />}
                                            onClick={() => void addWorkingFromClipboard()}
                                        />
                                    </Tooltip>
                                    {workingImage ? (
                                        <Tooltip title={t("workbench.upload")}>
                                            <Button
                                                type="text"
                                                size="small"
                                                disabled={uploading}
                                                aria-label={t("workbench.upload")}
                                                className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500 hover:!text-neutral-900 dark:text-neutral-400 dark:hover:!text-neutral-100"
                                                icon={<Upload className="size-3.5" />}
                                                onClick={() => {
                                                    requireLogin(() => {
                                                        pendingToolAfterPickRef.current = null;
                                                        fileInputRef.current?.click();
                                                    });
                                                }}
                                            />
                                        </Tooltip>
                                    ) : null}
                                    <Tooltip title={t("workbench.viewAssets")}>
                                        <Button
                                            type="text"
                                            size="small"
                                            aria-label={t("workbench.viewAssets")}
                                            className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-500 hover:!text-neutral-900 dark:text-neutral-400 dark:hover:!text-neutral-100"
                                            icon={<FolderPlus className="size-3.5" />}
                                            onClick={() => requireLogin(() => setAssetPickerOpen(true))}
                                        />
                                    </Tooltip>
                                    {workingImage ? (
                                        <Tooltip title={isEn ? "Clear" : "清除"}>
                                            <Button
                                                type="text"
                                                size="small"
                                                aria-label={isEn ? "Clear" : "清除"}
                                                className="!h-6 !w-6 !min-w-6 !p-0 text-neutral-400 hover:!text-neutral-900 dark:hover:!text-neutral-100"
                                                icon={<X className="size-3.5" />}
                                                onClick={() => setWorkingImage(null)}
                                            />
                                        </Tooltip>
                                    ) : null}
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* 工具画廊：宽屏左栏 2 列（2K 下随加宽栏同步放大），窄屏自适应 2→4 列 */}
                    <div className="thin-scrollbar p-3 pt-0.5 @[820px]/wb:min-h-0 @[820px]/wb:flex-1 @[820px]/wb:overflow-y-auto @[1480px]/wb:px-4 @[1480px]/wb:pb-4">
                        <div className="grid grid-cols-2 gap-2.5 @[640px]/wb:grid-cols-4 @[820px]/wb:grid-cols-2 @[1480px]/wb:gap-3">
                            {SMART_TOOLS.map((tool) => {
                                const allowed = isSmartToolAllowed(tool.id, userFeatures);
                                return (
                                    <ToolShowcaseCard
                                        key={tool.id}
                                        tool={tool}
                                        isEn={isEn}
                                        disabled={!allowed}
                                        disabledReason={
                                            allowed
                                                ? undefined
                                                : isEn
                                                  ? "Disabled by workspace admin"
                                                  : "当前账号暂未开通此工具"
                                        }
                                        onSelect={handleSelectTool}
                                        onDropFile={handleDropFileOnTool}
                                        onDropImageRef={handleDropImageRefOnTool}
                                    />
                                );
                            })}
                        </div>
                    </div>
                </section>

                {/* ── 右侧结果画廊大卡：从顶部常驻可见，独立滚动 ── */}
                <section className="flex min-w-0 flex-1 flex-col rounded-[12px] border border-black/[0.07] bg-white @[820px]/wb:min-h-0 @[820px]/wb:overflow-hidden dark:border-white/[0.08] dark:bg-[#18191e]">
                    <div className="flex shrink-0 items-center justify-between gap-3 px-4 pb-1 pt-3.5">
                        <h2 className="!m-0 min-w-0 truncate text-sm font-semibold">{t("workbench.recent")}</h2>
                        <button
                            type="button"
                            onClick={() => setLogsOpen(true)}
                            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-black/[0.03] px-2.5 text-xs font-medium text-neutral-700 transition hover:bg-black/[0.06] hover:text-neutral-900 active:scale-[0.98] dark:border-white/[0.09] dark:bg-white/[0.055] dark:text-neutral-300 dark:hover:bg-white/[0.10] dark:hover:text-neutral-100"
                        >
                            <History className="size-3.5 shrink-0 opacity-70" />
                            <span className="whitespace-nowrap">{t("workbench.viewAll")}</span>
                            {history.length ? (
                                <span className="rounded-full bg-black/[0.06] px-1.5 py-px text-[11px] font-semibold leading-4 tabular-nums text-neutral-600 dark:bg-white/[0.1] dark:text-neutral-300">
                                    {history.length}
                                </span>
                            ) : null}
                        </button>
                    </div>

                    <div className="thin-scrollbar p-4 pt-2.5 @[820px]/wb:min-h-0 @[820px]/wb:flex-1 @[820px]/wb:overflow-y-auto">
                        <ToolResultGallery
                            isEn={isEn}
                            allowedToolIds={allowedToolIds}
                            runningJobs={runningJobs}
                            history={recentHistory}
                            onCancelJob={cancelJob}
                            onSetWorkingImage={setWorkingImage}
                            onChainTool={handleChainTool}
                            onOpenInCanvas={handleOpenInCanvas}
                            onDeleteRecord={(id) => void removeHistoryItem(id)}
                            onEditSvg={handleEditSvgFromHistory}
                        />
                    </div>
                </section>
            </div>

            {/* 全部记录弹窗（按日期分组，交互对齐生图 / 视频工作台） */}
            <Modal
                title={t("workbench.logs")}
                open={logsOpen}
                onCancel={() => setLogsOpen(false)}
                footer={null}
                width={880}
                centered
            >
                <div className="thin-scrollbar h-[62dvh] overflow-y-auto pr-1">
                    <ToolLogsPanel
                        isEn={isEn}
                        allowedToolIds={allowedToolIds}
                        history={history}
                        onSetWorkingImage={(img) => {
                            setWorkingImage(img);
                            setLogsOpen(false);
                        }}
                        onChainTool={(toolId, img) => {
                            setLogsOpen(false);
                            handleChainTool(toolId, img);
                        }}
                        onOpenInCanvas={(rec) => {
                            setLogsOpen(false);
                            handleOpenInCanvas(rec);
                        }}
                        onDeleteRecord={(id) => void removeHistoryItem(id)}
                    />
                </div>
            </Modal>

            {/* 工作图点击全屏放大预览（包在 hidden 容器内零占位） */}
            {workingImage ? (
                <div className="hidden">
                    <Image
                        src={workingImage.url}
                        alt=""
                        preview={{
                            open: workingPreviewOpen,
                            onOpenChange: (visible) => setWorkingPreviewOpen(visible),
                        }}
                    />
                </div>
            ) : null}

            {/* 资产选择弹窗（复用全站统一 AssetPickerModal） */}
            {assetPickerOpen ? (
                <Suspense fallback={null}>
                    <AssetPickerModal
                        open={assetPickerOpen}
                        onClose={() => setAssetPickerOpen(false)}
                        onInsert={(payload) => void handleAssetInsert(payload)}
                    />
                </Suspense>
            ) : null}

            {/* 7 个统一对齐智能分层规范的工具弹窗按需懒加载 */}
            <Suspense fallback={null}>
                {activeSession?.toolId === "maskEdit" ? (
                    <CanvasNodeMaskEditDialog
                        dataUrl={activeSession.image.url}
                        open
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmMaskEdit}
                        config={effectiveConfig}
                        model={dialogModel}
                        onModelChange={setDialogModel}
                        onMissingConfig={() => openConfigDialog(true)}
                    />
                ) : null}

                {activeSession?.toolId === "layerSplit" ? (
                    <CanvasNodeLayerSplitDialog
                        dataUrl={activeSession.image.url}
                        open
                        config={effectiveConfig}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmLayerSplit}
                    />
                ) : null}

                {activeSession?.toolId === "svgLayering" ? (
                    <CanvasNodeSvgEditorDialog
                        dataUrl={activeSession.image.url}
                        existingSvgUrl={activeSession.image.svgUrl}
                        nodeTitle={activeSession.image.name}
                        config={effectiveConfig}
                        onMissingConfig={() => openConfigDialog(true)}
                        open
                        onClose={() => setActiveSession(null)}
                        onSvgGenerated={(meta) => {
                            const updated = { ...activeSession.image, svgUrl: meta.svgUrl, svgStorageKey: meta.svgStorageKey };
                            setWorkingImage(updated);
                            setActiveSession((prev) => (prev ? { ...prev, image: updated } : null));
                        }}
                        onStartGenerate={handleStartSvgGenerate}
                        onApply={async (payload: SvgEditorApplyPayload) => {
                            const source = activeSession.image;
                            const uploaded = await uploadImage(payload.pngDataUrl, { compress: false });
                            setActiveSession(null);
                            startJob(
                                "svgLayering",
                                source,
                                async () => ({
                                    source,
                                    outputs: [
                                        {
                                            id: nanoid(),
                                            url: uploaded.url,
                                            storageKey: uploaded.storageKey,
                                            width: uploaded.width || payload.width || source.width || 1024,
                                            height: uploaded.height || payload.height || source.height || 1024,
                                            mimeType: uploaded.mimeType || "image/png",
                                            label: isEn ? "Vector edit" : "矢量编辑",
                                            svgUrl: payload.svgUrl,
                                            svgStorageKey: payload.svgStorageKey,
                                        },
                                    ],
                                    summary: "SVG",
                                }),
                                { onSuccess: () => notifyDone("svgLayering"), onError: notifyFail },
                            );
                        }}
                        onExportLayers={async (exportedLayers: SvgExportedLayer[]) => {
                            const source = activeSession.image;
                            const uploadedList = await Promise.all(
                                exportedLayers.map(async (layer) => ({
                                    layer,
                                    uploaded: await uploadImage(layer.pngDataUrl, { compress: false }),
                                })),
                            );
                            setActiveSession(null);
                            startJob(
                                "svgLayering",
                                source,
                                async () => ({
                                    source,
                                    outputs: uploadedList.map(({ layer, uploaded }) => ({
                                        id: nanoid(),
                                        url: uploaded.url,
                                        storageKey: uploaded.storageKey,
                                        width: uploaded.width || layer.width || source.width || 1024,
                                        height: uploaded.height || layer.height || source.height || 1024,
                                        mimeType: uploaded.mimeType || "image/png",
                                        label: `L${layer.index} · ${layer.label}`,
                                        isBackground: layer.isBackground,
                                    })),
                                    summary: `${uploadedList.length} 层`,
                                }),
                                { onSuccess: () => notifyDone("svgLayering"), onError: notifyFail },
                            );
                        }}
                    />
                ) : null}

                {activeSession?.toolId === "outpaint" ? (
                    <CanvasOutpaintDialog
                        dataUrl={activeSession.image.url}
                        open
                        config={effectiveConfig}
                        model={dialogModel}
                        onModelChange={setDialogModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmOutpaint}
                    />
                ) : null}

                {activeSession?.toolId === "superResolve" ? (
                    <CanvasNodeSuperResolveDialog
                        dataUrl={activeSession.image.url}
                        open
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmSuperResolve}
                    />
                ) : null}

                {activeSession?.toolId === "matting" ? (
                    <CanvasNodeMattingDialog
                        dataUrl={activeSession.image.url}
                        open
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmMatting}
                    />
                ) : null}

                {activeSession?.toolId === "angle" ? (
                    <CanvasNodeAngleDialog
                        dataUrl={activeSession.image.url}
                        open
                        config={effectiveConfig}
                        model={dialogModel}
                        onModelChange={setDialogModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmAngle}
                    />
                ) : null}

                {activeSession?.toolId === "lighting" ? (
                    <CanvasNodeLightingDialog
                        dataUrl={activeSession.image.url}
                        open
                        config={effectiveConfig}
                        model={dialogModel}
                        onModelChange={setDialogModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmLighting}
                    />
                ) : null}

                {activeSession?.toolId === "material" ? (
                    <CanvasNodeMaterialDialog
                        dataUrl={activeSession.image.url}
                        open
                        config={effectiveConfig}
                        model={dialogModel}
                        onModelChange={setDialogModel}
                        onMissingConfig={() => openConfigDialog(true)}
                        onClose={() => setActiveSession(null)}
                        onConfirm={handleConfirmMaterial}
                    />
                ) : null}
            </Suspense>
        </div>
    );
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

function ToolLogsPanel({
    isEn,
    allowedToolIds,
    history,
    onSetWorkingImage,
    onChainTool,
    onOpenInCanvas,
    onDeleteRecord,
}: {
    isEn: boolean;
    allowedToolIds: SmartToolId[];
    history: SmartToolHistoryRecord[];
    onSetWorkingImage: (image: SmartToolImageRef) => void;
    onChainTool: (toolId: SmartToolId, image: SmartToolImageRef) => void;
    onOpenInCanvas: (record: SmartToolHistoryRecord) => void;
    onDeleteRecord: (id: string) => void;
}) {
    const { t } = useTranslation();

    const dayGroups = useMemo(() => {
        const now = Date.now();
        const todayKey = localDayKey(now);
        const yesterdayKey = localDayKey(now - 86_400_000);
        const groups = new Map<string, SmartToolHistoryRecord[]>();
        for (const rec of history) {
            if (!rec.outputs.length) continue;
            const dayKey = localDayKey(rec.createdAt);
            const bucket = groups.get(dayKey) || [];
            bucket.push(rec);
            groups.set(dayKey, bucket);
        }
        return Array.from(groups.entries())
            .sort((a, b) => b[0].localeCompare(a[0]))
            .map(([dayKey, items]) => ({
                dayKey,
                label: formatDayGroupLabel(dayKey, todayKey, yesterdayKey, t),
                items,
            }));
    }, [history, t]);

    if (!dayGroups.length) {
        return (
            <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-neutral-300 text-sm text-neutral-500 dark:border-neutral-700">
                {t("workbench.noLogs")}
            </div>
        );
    }

    return (
        <div className="space-y-4 pb-2">
            {dayGroups.map((group) => (
                <section key={group.dayKey}>
                    <div className="sticky top-0 z-10 mb-2 bg-white py-1.5 dark:bg-[#18191e]">
                        <span className="text-xs font-semibold tracking-tight text-neutral-700 dark:text-neutral-200">
                            {group.label}
                        </span>
                    </div>
                    <ToolResultGallery
                        isEn={isEn}
                        allowedToolIds={allowedToolIds}
                        runningJobs={[]}
                        history={group.items}
                        gridClassName="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4"
                        onCancelJob={() => {}}
                        onSetWorkingImage={onSetWorkingImage}
                        onChainTool={onChainTool}
                        onOpenInCanvas={onOpenInCanvas}
                        onDeleteRecord={onDeleteRecord}
                    />
                </section>
            ))}
        </div>
    );
}
