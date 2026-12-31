import { useEffect, useRef, useState, useMemo } from "react";
import { App, Button, Tooltip } from "antd";
import { ArrowUp, ImagePlus, LoaderCircle, SlidersHorizontal, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { AgentChatPromptInput } from "@/components/agent/agent-chat-prompt-input";
import { ImageSettingsPanel, imageSizeLabel } from "@/components/image-settings-panel";
import { findCustomImageModelSpec, imageModelDefaults, specImageMaxCount, specImageQualityFor, specImageSizeFor } from "@/lib/image/image-model-spec";
import { ModelPicker } from "@/components/model-picker";
import { VideoSettingsPanel, videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@/components/video-settings-panel";
import { PANEL_UPLOAD_LIMIT, type PanelUploadedImage } from "@/components/canvas/canvas-panel-uploads";
import { isKlingPreviewVideoModel } from "@/lib/video/vendorA-video";
import { maybeMigrateLegacyVideoSeconds, resolvedVideoDurationSeconds, videoModelDefaults } from "@/lib/video/video-model-defaults";
import { CreditSymbol } from "@/constant/credits";
import { buildComposerUploadReferences } from "@/lib/canvas/canvas-resource-references";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { type PendingNodeGenKind, type PendingNodeGenPayload } from "@/lib/canvas/pending-node-gen";
import { canvasThemes } from "@/lib/canvas-theme";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { estimatePoints, estimateVideoPoints, fetchPriceRules, videoEstimateFormulaLines, type PriceRule } from "@/services/api/credits";
import { uploadImage } from "@/services/image-storage";
import { useAuthModalStore } from "@/stores/use-auth-modal-store";
import { useConfigStore, useEffectiveConfig, effectiveImageResolution } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { cn } from "@/lib/utils";
import { nanoid } from "nanoid";
import type { CanvasNodeMetadata } from "@/types/canvas";

/**
 * 首页（Dashboard 创作页）「图片 / 视频」模式的生成输入卡。
 *
 * 结构与 `AgentChatComposer` 同款（rounded-[24px] 卡 + PromptInput + 底栏），底栏从左到右：
 * 参考图上传（与画布节点面板同一条 uploadedImages 链路）、ModelPicker（画布节点面板同款列表）、
 * 参数摘要按钮（Popover 内嵌 ImageSettingsPanel / VideoSettingsPanel 完整面板）、
 * 张数直选（仅图片，1-4 固定档）、生成按钮。
 *
 * 模型/参数/张数三个控件都是 Radix 系（ModelPicker=ui/select、参数=ui/popover、张数=ui/select），
 * 悬停/展开态/出入场动效共用同一套 class（见下方 TRIGGER_HOVER），弹层框体与 SelectContent 同款。
 *
 * 模型与参数直接写 config store（与 /image /video 工作台同款绑定，跨访问持久）；
 * 提交只组装 `PendingNodeGenPayload` 交给上层（Dashboard 负责建项目 + 写 sessionStorage + 跳画布），
 * 真正的生成由画布既有 handleGenerateNode 管线执行 —— 这里不碰任何生成请求。
 */

// 三个控件的统一悬停/展开态：与 ui/select 触发器的观感对齐（!important 压基类的 dark:bg-input/30 等）。
const TRIGGER_HOVER =
    "hover:bg-black/5! dark:hover:bg-white/10! data-[state=open]:bg-black/5! dark:data-[state=open]:bg-white/10! data-[state=open]:ring-2! data-[state=open]:ring-ring/20!";

export function NodeGenComposer({
    kind,
    onSubmit,
    externalPrompt,
    onExternalPromptConsumed,
}: {
    kind: PendingNodeGenKind;
    onSubmit: (payload: PendingNodeGenPayload) => void;
    externalPrompt?: { text: string; nonce: number } | null;
    /** 外部回填已被本卡消费（应用或用户取消）后回调，父层据此清空 externalPrompt，防止重挂载时重复回填。 */
    onExternalPromptConsumed?: (nonce: number) => void;
}) {
    const { t } = useTranslation();
    const { message, modal } = App.useApp();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const config = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [prompt, setPrompt] = useState("");
    const [references, setReferences] = useState<PanelUploadedImage[]>([]);
    const [uploadingCount, setUploadingCount] = useState(0);

    // 外部回填（创作页「灵感」区 → 本卡）：
    // - 框里为空（或内容相同）直接填；已有用户文本先确认再替换，不静默覆盖；
    // - 已上传的参考图一律保留，并在提示里告知数量（用户可自行移除）；
    // - 消费后通知父层清空 externalPrompt（从 Agent 切回时本卡重挂载、nonce ref 归零也不会再填一次）。
    const lastExternalNonceRef = useRef<number>(0);
    const promptRef = useRef(prompt);
    promptRef.current = prompt;
    const referenceCountRef = useRef(references.length);
    referenceCountRef.current = references.length;
    useEffect(() => {
        if (!externalPrompt || externalPrompt.nonce === lastExternalNonceRef.current) return;
        const { text, nonce } = externalPrompt;
        lastExternalNonceRef.current = nonce;
        const filledText = kind === "video" ? t("dashboard.inspirationFilledVideo") : t("dashboard.inspirationFilledImage");
        const apply = () => {
            setPrompt(text);
            const refCount = referenceCountRef.current;
            message.success(refCount ? t("dashboard.inspirationFilledWithRefs", { target: filledText, count: refCount }) : filledText);
        };
        const current = promptRef.current.trim();
        if (!current || current === text.trim()) {
            apply();
        } else {
            modal.confirm({
                title: t("dashboard.inspirationReplaceTitle"),
                content: t("dashboard.inspirationReplaceContent"),
                okText: t("dashboard.inspirationReplaceOk"),
                onOk: apply,
            });
        }
        onExternalPromptConsumed?.(nonce);
    }, [externalPrompt, kind, message, modal, onExternalPromptConsumed, t]);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const currentUser = useUserStore((state) => state.user);
    const isAuthenticated = Boolean(currentUser);
    const creditsBalance = currentUser?.credits ?? 0;
    const openLoginModal = useAuthModalStore((state) => state.openLoginModal);
    const fileInputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (!creditsEnabled || !isAuthenticated) {
            setPriceRules([]);
            return;
        }
        void fetchPriceRules().then(setPriceRules).catch(() => {});
    }, [creditsEnabled, isAuthenticated]);

    const isVideo = kind === "video";
    const model = (isVideo ? config.videoModel : config.imageModel) || config.model;
    // 可灵 V4.5 Preview 仅支持文生视频/首帧/首尾帧，参考图上限 2 张。
    const uploadLimit = isVideo && isKlingPreviewVideoModel(model || "") ? 2 : PANEL_UPLOAD_LIMIT;

    // 老配置里 videoSeconds 仍是出厂值 "6" 时，按当前视频模型的规格默认值补一次（与 /video 页一致）。
    const videoDefaultsSyncedRef = useRef(false);
    useEffect(() => {
        if (!isVideo || videoDefaultsSyncedRef.current) return;
        videoDefaultsSyncedRef.current = true;
        const stored = useConfigStore.getState().config;
        if (String(stored.videoSeconds || "").trim() !== "6") return;
        const defaults = videoModelDefaults(stored.channels, stored.videoModel || stored.model);
        if (defaults.videoSeconds && defaults.videoSeconds !== "6") updateConfig("videoSeconds", defaults.videoSeconds);
    }, [isVideo, updateConfig]);

    useEffect(() => {
        if (!isVideo || !isKlingPreviewVideoModel(model || "") || references.length <= 2) return;
        setReferences((value) => value.slice(0, 2));
        message.warning(t("videoWorkbench.referencesTrimmed", { max: 2 }));
    }, [isVideo, model, references.length, message, t]);
    // @ 候选 = 本卡上传的参考图（编号与 uploadedImages 的发送顺序一致）。首页没有画布，
    // 用画布快照给候选列出来的是上一次那张画布的节点，选中后解析不到字节。
    const mentionReferences = useMemo(() => buildComposerUploadReferences(references), [references]);
    const imageCustomSpec = isVideo ? null : findCustomImageModelSpec(config.channels, model);
    const maxComposerCount = imageCustomSpec ? Math.min(4, specImageMaxCount(imageCustomSpec, 4)) : 4;
    const count = Math.min(maxComposerCount, Math.max(1, Math.floor(Number(config.count) || 1)));
    useEffect(() => {
        if (!isVideo) return;
        maybeMigrateLegacyVideoSeconds(config, (value) => updateConfig("videoSeconds", value));
    }, [isVideo, config.channels, config.videoSeconds, config.videoModel, config.model, updateConfig]);
    const estimatedPoints = useMemo(() => {
        if (!isAuthenticated || !creditsEnabled || !priceRules.length) return null;
        return isVideo
            ? estimateVideoPoints(priceRules, model || "", config.vquality || config.size, resolvedVideoDurationSeconds(config.channels, model || "", config.videoSeconds))
            : estimatePoints(priceRules, model || "", (effectiveImageResolution(config, model) !== "auto" ? effectiveImageResolution(config, model) : undefined) || config.size) * count;
    }, [isAuthenticated, creditsEnabled, priceRules, isVideo, model, config.vquality, config.size, config.channels, config.videoSeconds, config.resolution, count]);
    const videoEstimateLines = useMemo(() => {
        if (!isVideo || !isAuthenticated || !creditsEnabled || !priceRules.length) return [];
        return videoEstimateFormulaLines(
            priceRules,
            model || "",
            config.vquality || config.size,
            resolvedVideoDurationSeconds(config.channels, model || "", config.videoSeconds),
        );
    }, [isVideo, isAuthenticated, creditsEnabled, priceRules, model, config.vquality, config.size, config.channels, config.videoSeconds]);
    const insufficient = isAuthenticated && estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;
    const canSubmit = isAuthenticated ? Boolean(prompt.trim()) && uploadingCount === 0 && !insufficient : true;

    const addReferenceFiles = async (files?: FileList | File[] | null) => {
        const picked = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        if (!picked.length) return;
        if (!isAuthenticated) {
            openLoginModal();
            return;
        }
        const room = Math.max(0, uploadLimit - references.length - uploadingCount);
        if (!room) {
            message.warning(t("imageWorkbench.referencesFull", { max: uploadLimit }));
            return;
        }
        const imageFiles = picked.slice(0, room);
        if (imageFiles.length < picked.length) message.warning(t("imageWorkbench.referencesFull", { max: uploadLimit }));
        setUploadingCount((value) => value + imageFiles.length);
        try {
            const next: PanelUploadedImage[] = [];
            for (const [index, file] of imageFiles.entries()) {
                // 与画布节点面板同规格：用户上传的参考图默认压缩（生成产物不走这里，不受影响）。
                const image = await uploadImage(file);
                next.push({ id: nanoid(), label: imageReferenceLabel(references.length + index), url: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType });
            }
            setReferences((value) => [...value, ...next]);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("canvas.promptPanel.uploads.uploadFailed"));
        } finally {
            setUploadingCount((value) => Math.max(0, value - imageFiles.length));
        }
    };

    // 移除后按剩余顺序重排编号（图片1..N），与画布面板 CanvasPanelUploads 同一约定。
    const removeReference = (id: string) => {
        setReferences((value) => value.filter((item) => item.id !== id).map((item, index) => ({ ...item, label: imageReferenceLabel(index) })));
    };

    const submit = () => {
        if (!isAuthenticated) {
            openLoginModal();
            return;
        }
        const text = prompt.trim();
        if (!text || uploadingCount) return;
        const uploadedImages = references.length ? references : undefined;
        // metadata 直接落画布键（buildGenerationConfig 原样消费）；写全当前面板值，
        // 与「用户在画布节点面板上把参数过一遍再点生成」落节点的内容一致。
        const metadata: CanvasNodeMetadata = isVideo
            ? {
                  size: config.size || "auto",
                  vquality: config.vquality || "720",
                  seconds: config.videoSeconds || "6",
                  generateAudio: config.videoGenerateAudio || "true",
                  watermark: config.videoWatermark || "false",
                  videoTier: config.videoTier || "speed",
                  videoVeda: config.videoVeda || "true",
                  videoSeed: config.videoSeed || "-1",
                  videoRefMode: config.videoRefMode === "fl" ? "fl" : "ref",
                  ...(uploadedImages ? { uploadedImages } : {}),
              }
            : {
                  quality: imageCustomSpec ? specImageQualityFor(config.quality, imageCustomSpec) || "auto" : config.quality || "auto",
                  resolution: effectiveImageResolution(config, model),
                  size: imageCustomSpec ? specImageSizeFor(config.size, imageCustomSpec) : config.size || "auto",
                  ...((!imageCustomSpec || imageCustomSpec.transparentBackground) && config.background ? { background: config.background } : {}),
                  count,
                  ...(uploadedImages ? { uploadedImages } : {}),
              };
        onSubmit({ kind, prompt: text, ...(model ? { model } : {}), metadata });
    };

    const imageResolution = isVideo ? "auto" : effectiveImageResolution(config, model);
    const showImageResolution = !isVideo && (!imageCustomSpec || Boolean(imageCustomSpec.resolutions?.length));
    const resolutionSummary = isVideo ? videoResolutionLabel(config.vquality, model || "") : imageResolution === "auto" ? t("settingsPanels.common.auto") : imageResolution.toUpperCase();
    const displayImageSize = imageCustomSpec ? specImageSizeFor(config.size, imageCustomSpec) : config.size;
    // 张数已独立成底栏下拉（用户拍板），摘要里不再重复
    const summary = isVideo
        ? `${resolutionSummary} · ${videoSizeLabel(config.size, model || "")} · ${videoSecondsLabel(config.videoSeconds, model || "")}`
        : showImageResolution
          ? `${imageSizeLabel(displayImageSize)} · ${resolutionSummary}`
          : imageSizeLabel(displayImageSize);

    return (
        <div className="px-2 pb-2 pt-2">
            <div
                className="rasgo-create-composer-card rounded-[24px] px-3 pb-3 pt-3 shadow-[0_4px_16px_rgba(0,0,0,0.05)] transition-shadow focus-within:shadow-[0_6px_20px_rgba(0,0,0,0.08)] focus-within:ring-1 focus-within:ring-neutral-400/40 dark:focus-within:ring-neutral-500/40"
                style={{ background: theme.toolbar.panel }}
            >
                {references.length ? (
                    <div className="thin-scrollbar mb-2 flex gap-2 overflow-x-auto pb-1">
                        {references.map((item) => (
                            <div key={item.id} className="group relative size-14 shrink-0 overflow-hidden rounded-xl border" style={{ borderColor: theme.node.stroke }} title={item.label}>
                                <img src={item.url} alt={item.label} className="size-full object-cover" />
                                <span className="absolute left-1 top-1 rounded bg-black/60 px-1 text-[10px] leading-4 text-white">{item.label}</span>
                                <button
                                    type="button"
                                    className="absolute right-1 top-1 grid size-5 place-items-center rounded-full border opacity-0 shadow-sm backdrop-blur-md transition group-hover:opacity-100"
                                    style={{
                                        backgroundColor: "rgba(18, 18, 20, 0.78)",
                                        borderColor: "rgba(255, 255, 255, 0.18)",
                                        color: "#f5f5f5",
                                    }}
                                    onClick={() => removeReference(item.id)}
                                    aria-label={t("canvas.promptPanel.uploads.remove")}
                                >
                                    <X className="size-3" />
                                </button>
                            </div>
                        ))}
                    </div>
                ) : null}
                <AgentChatPromptInput
                    value={prompt}
                    placeholder={t(isVideo ? "canvas.promptPanel.video" : "canvas.promptPanel.image")}
                    theme={theme}
                    onChange={setPrompt}
                    // 粘贴/拖拽图片 → 参考图（与「+ 参考」同一条 uploadedImages 链路）
                    onAddFiles={(files) => void addReferenceFiles(files)}
                    mentionReferences={mentionReferences}
                    onSubmit={() => {
                        if (canSubmit) submit();
                    }}
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                    <div className="hide-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                        <input
                            ref={fileInputRef}
                            hidden
                            type="file"
                            accept="image/*"
                            multiple
                            onChange={(event) => {
                                void addReferenceFiles(event.target.files);
                                event.target.value = "";
                            }}
                        />
                        <Tooltip title={t("canvas.promptPanel.uploads.upload")}>
                            <Button
                                type="text"
                                shape="circle"
                                className="!h-9 !w-9 !min-w-9"
                                disabled={uploadingCount > 0 || references.length >= uploadLimit}
                                style={{ color: theme.node.muted }}
                                icon={uploadingCount ? <LoaderCircle className="size-4 animate-spin" /> : <ImagePlus className="size-4" />}
                                onClick={() => {
                                    if (!isAuthenticated) {
                                        openLoginModal();
                                        return;
                                    }
                                    fileInputRef.current?.click();
                                }}
                                aria-label={t("canvas.promptPanel.uploads.upload")}
                            />
                        </Tooltip>
                        {/* 模型下拉：ui/select 同款；文字/图标统一 muted 色（vendor logo 经 grayscale+opacity 压成灰调，
                            与 agent 模式的模型配置齿轮同亮度——用户拍板全卡图标一色）。
                            ⚠️ 外层 span 必须可收缩（min-w-0，不能 shrink-0）：触发器是 w-auto 撑到内容自然宽，
                            外层压不住时内部 truncate 永不触发，长模型名会一路盖到右边的参数/张数上（2026-11-23 报障）。 */}
                        <span
                            className="inline-flex min-w-0 [&_img]:grayscale [&_img]:opacity-60 dark:[&_img]:opacity-60"
                            style={{ color: theme.node.muted }}
                        ><ModelPicker
                                config={config}
                                value={isAuthenticated ? model : ""}
                                placeholder={isAuthenticated ? undefined : "无可用模型"}
                                onChange={(value) => {
                                    updateConfig(isVideo ? "videoModel" : "imageModel", value);
                                    if (isVideo) {
                                        const defaults = videoModelDefaults(config.channels, value);
                                        if (defaults.videoSeconds) updateConfig("videoSeconds", defaults.videoSeconds);
                                        if (defaults.vquality) updateConfig("vquality", defaults.vquality);
                                        if (defaults.videoRefMode) updateConfig("videoRefMode", defaults.videoRefMode);
                                        if (defaults.videoGenerateAudio) updateConfig("videoGenerateAudio", defaults.videoGenerateAudio);
                                    } else {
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
                                        if (defaults.count) updateConfig("count", defaults.count);
                                        if (defaults.background !== undefined) updateConfig("background", defaults.background);
                                    }
                                }}
                                capability={isVideo ? "video" : "image"}
                                modelScope="builtin"
                                plainLabel
                                onMissingConfig={() => {
                                    if (!isAuthenticated) {
                                        openLoginModal();
                                        return;
                                    }
                                    openConfigDialog(false);
                                }}
                                className={cn(
                                    "h-9! w-auto! min-w-9! border-transparent! bg-transparent! shadow-none! rounded-full!",
                                    TRIGGER_HOVER,
                                )}
                            />
                        </span>
                        {/* 参数弹层：ui/popover（与 ui/select 同族），触发器点击可开可收，动效/框体一致 */}
                        <Popover>
                            <PopoverTrigger asChild>
                                <button
                                    type="button"
                                    className={cn(
                                        "flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-sm font-normal transition-colors outline-none",
                                        TRIGGER_HOVER,
                                    )}
                                    style={{ color: theme.node.muted }}
                                    aria-label={t("dashboard.nodeGen.params")}
                                >
                                    <SlidersHorizontal className="size-4 shrink-0" />
                                    <span className="min-w-0 max-w-[132px] truncate sm:max-w-[240px]">{summary}</span>
                                </button>
                            </PopoverTrigger>
                            <PopoverContent
                                align="start"
                                // 面板比窗口高时内部滚动：限高用 Radix 给的「触发点到视口边」可用高度
                                style={{ maxHeight: "min(540px, calc(var(--radix-popover-content-available-height) - 12px))" }}
                                className="thin-scrollbar w-[332px] max-w-[calc(100vw-24px)] overflow-y-auto p-3"
                            >
                                {isVideo ? (
                                    <VideoSettingsPanel config={config} model={model} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} className="space-y-3" />
                                ) : (
                                    <ImageSettingsPanel config={config} model={model} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} showCount={false} className="space-y-3" />
                                )}
                            </PopoverContent>
                        </Popover>
                        {/* 张数直选（仅图片模式）：紧靠参数按钮，1-4 固定档 */}
                        {!isVideo && maxComposerCount > 1 ? (
                            <Select value={String(count)} onValueChange={(value) => updateConfig("count", value)}>
                                <SelectTrigger
                                    aria-label={t("dashboard.nodeGen.count")}
                                    className={cn(
                                        "h-9! w-auto! gap-1! rounded-full! border-transparent! bg-transparent! px-2.5! shadow-none! text-sm! font-normal!",
                                        TRIGGER_HOVER,
                                    )}
                                    style={{ color: theme.node.muted }}
                                >
                                    <span>{t("settingsPanels.image.images", { count })}</span>
                                </SelectTrigger>
                                <SelectContent position="popper" align="start" className="z-[1200] w-28 rounded-xl border border-border/70 bg-popover p-1 shadow-xl">
                                    {[1, 2, 3, 4].filter((value) => value <= maxComposerCount).map((value) => (
                                        <SelectItem key={value} value={String(value)}>
                                            {t("settingsPanels.image.images", { count: value })}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                        {estimatedPoints != null ? (
                            <Tooltip
                                title={
                                    estimatedPoints === 0 ? (
                                        "该模型未配置价格，当前免费生成"
                                    ) : (
                                        <span className="whitespace-pre-line">
                                            {[
                                                ...(insufficient ? [`积分不足：本次约需 ${estimatedPoints} 分，当前 ${creditsBalance} 分`] : []),
                                                ...(videoEstimateLines.length ? videoEstimateLines : insufficient ? [] : [`本次约消耗 ${estimatedPoints} 分`]),
                                            ].join("\n")}
                                        </span>
                                    )
                                }
                            >
                                <span
                                    className={cn(
                                        "flex shrink-0 items-center gap-0.5 px-1 text-xs font-medium tabular-nums",
                                        insufficient ? "text-[#dc2626]" : estimatedPoints === 0 ? "opacity-55" : "",
                                    )}
                                    style={!insufficient ? { color: theme.node.muted } : undefined}
                                >
                                    <CreditSymbol className="text-[12px] leading-none" />
                                    {estimatedPoints}
                                </span>
                            </Tooltip>
                        ) : null}
                        <Tooltip title={t("dashboard.nodeGen.generate")}>
                            <Button type="primary" shape="circle" className="!h-10 !w-10 !min-w-10" disabled={!canSubmit} icon={<ArrowUp className="size-4" />} onClick={submit} aria-label={t("dashboard.nodeGen.generate")} />
                        </Tooltip>
                    </div>
                </div>
            </div>
        </div>
    );
}
