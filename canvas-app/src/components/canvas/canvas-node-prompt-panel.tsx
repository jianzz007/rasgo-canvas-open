import { useEffect, useState } from "react";
import { ArrowUp, LoaderCircle, Maximize2, Square } from "lucide-react";
import { Button, Modal, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { ModelPicker } from "@/components/model-picker";
import { estimateAudioPoints, estimatePoints, estimateTextPoints, estimateVideoPoints, fetchPriceRules, videoEstimateFormulaLines, type PriceRule } from "@/services/api/credits";
import { CreditSymbol } from "@/constant/credits";
import { useUserStore } from "@/stores/use-user-store";
import { defaultConfig, effectiveImageResolution, resolveModelForCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { nodeModelOverride } from "@/lib/canvas/canvas-node-factory";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { CanvasPromptLibrary } from "./canvas-prompt-library";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasPromptChipInput } from "./canvas-prompt-chip-input";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import { CanvasNodeType, type CanvasGenerationMode, type CanvasNodeData } from "@/types/canvas";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { CanvasPanelUploads, PANEL_UPLOAD_LIMIT, type PanelUploadedImage } from "./canvas-panel-uploads";
import { isKlingPreviewVideoModel } from "@/lib/video/vendorA-video";
import { findCustomImageModelSpec, imageModelDefaults, specImageMaxCountForRole } from "@/lib/image/image-model-spec";
import { isAdminUser } from "@/services/api/auth";
import { resolvedVideoDurationSeconds, videoModelDefaults } from "@/lib/video/video-model-defaults";

export type CanvasNodeGenerationMode = CanvasGenerationMode;

/**
 * 面板模式：生成模式 + 两个 UI 专用的变体。
 *
 * - `reverse`：**反推卡片**。指令写在卡片本体上（双击可改），所以藏掉输入框 ——
 *   面板里再放一个会让人以为要在这里写指令，而实际生效的是卡片上的内容。
 * - `reverseResult`：**反推结果卡片**。内容就是反推出来的提示词，同样不需要输入框；
 *   面板给的是「生图模型 + 生图尺寸 + 生图」，点一下直接出图，不用再经生成配置节点。
 */
export type CanvasNodePanelMode = CanvasGenerationMode | "reverse" | "reverseResult";

type CanvasNodePromptPanelProps = {
    node: CanvasNodeData;
    isRunning: boolean;
    onPromptChange: (nodeId: string, prompt: string) => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => void;
    onGenerate: (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => void;
    onStop: (nodeId: string) => void;
    mentionReferences?: CanvasResourceReference[];
    onImageSettingsOpenChange?: (open: boolean) => void;
    modeOverride?: CanvasNodePanelMode; // Plugin nodes set their generation type through useBuiltinPanel.mode; reverse cards pass "reverse".
    /** 上游参考视频总时长（秒）：用于「参考视频 积分/秒」附加费的预计积分，与提交时 query 里的 refVideoSeconds 同源。 */
    referenceVideoSeconds?: number;
};

export function CanvasNodePromptPanel({ node, isRunning, onPromptChange, onConfigChange, onGenerate, onStop, mentionReferences = [], onImageSettingsOpenChange, modeOverride, referenceVideoSeconds = 0 }: CanvasNodePromptPanelProps) {
    const { t } = useTranslation();
    const globalConfig = useEffectiveConfig();
    // 积分预计消耗（2026-11-13 一期）：定价表只拉一次（模块级缓存），模型/分辨率变化时重算。
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);
    useEffect(() => {
        void loadPriceRules().then(setPriceRules);
    }, []);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const panelMode: CanvasNodePanelMode = modeOverride ?? defaultMode(node.type);
    const isReverse = panelMode === "reverse";
    const isReverseResult = panelMode === "reverseResult";
    // 两个变体都走 text 生成（反推本身 / 卡片内容就是提示词），只有 reverseResult 的面板
    // 把控件换成了「生图」那一套 —— 那是另一条生成链路，见 submit。
    const mode: CanvasNodeGenerationMode = isReverse || isReverseResult ? "text" : panelMode;
    // 控件配置按「实际要做什么」解析：反推结果卡片的面板是生图控件，模型得按 image 能力解析，
    // 否则下拉里显示的是文本模型、点生图又按 image 能力另取一个 —— 两边对不上。
    const config = buildNodeConfig(globalConfig, node, isReverseResult ? "image" : mode);
    const hasTextContent = node.type === CanvasNodeType.Text && Boolean(node.metadata?.content?.trim());
    const hasImageContent = node.type === CanvasNodeType.Image && Boolean(node.metadata?.content);
    const isEditingExistingContent = hasTextContent || hasImageContent;
    const uploadedImages = node.metadata?.uploadedImages || [];
    const [prompt, setPrompt] = useState(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
    const [expanded, setExpanded] = useState(false);
    // 连线文字节点可充当提示词（2026-10-25）：图片/视频节点自身没写 prompt 时，用上游文字直接生图/生视频。
    // 只放开内建的图片/视频节点 —— 文本/音频节点维持原样；插件节点（writeBackToSelf）要求自带 prompt，
    // 放开会出现「按钮亮着但点了没反应」。
    const canUseUpstreamPrompt = node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video;
    const upstreamPrompt = canUseUpstreamPrompt
        ? mentionReferences
              .filter((reference) => reference.kind === "text" && reference.text?.trim())
              .map((reference) => reference.text!.trim())
              .join("\n\n")
        : "";
    const hasUpstreamPrompt = Boolean(upstreamPrompt);

    // 预计消耗（2026-11-13 一期；2026-11-22 三改视频、六改音频、七改文本）：生图按张计、视频按秒计、
    // 文本/音频按次计。**免费（漏配/0 分）返回 0 并照样亮徽标**（用户拍板：⚡0 表示免费生成）。
    // 生图批量按张数乘价（2026-11-22 P1-5：服务端扣费已乘 n，预估同步乘）。
    // 真正扣费以服务端为准，这里只做提示。
    const isAdmin = useUserStore((state) => isAdminUser(state.user));
    const imageMaxCount = mode === "image" ? specImageMaxCountForRole(findCustomImageModelSpec(config.channels, config.model), isAdmin, 8) : 8;
    const imageBatchCount = Math.max(1, Math.min(imageMaxCount, Number(node.metadata?.count || (mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count)) || 1));
    const estimatedPoints =
        mode === "image" && priceRules.length
            ? estimatePoints(priceRules, config.model || "", (effectiveImageResolution(config, config.model) !== "auto" ? effectiveImageResolution(config, config.model) : undefined) || config.size) * imageBatchCount
            : mode === "video" && priceRules.length
                ? estimateVideoPoints(priceRules, config.model || "", config.vquality || config.size, resolvedVideoDurationSeconds(config.channels, config.model || "", config.videoSeconds), referenceVideoSeconds)
                : mode === "audio" && priceRules.length
                    ? estimateAudioPoints(priceRules, config.model || config.audioModel || "")
                    : mode === "text" && priceRules.length
                        ? estimateTextPoints(priceRules, config.model || "")
                        : null;
    const insufficient = estimatedPoints != null && estimatedPoints > 0 && creditsBalance < estimatedPoints;
    // 视频预估悬停算式（口径同 estimateVideoPoints；有参考视频加价且本次挂了参考视频时多一行）。
    const videoEstimateLines =
        mode === "video" && priceRules.length
            ? videoEstimateFormulaLines(priceRules, config.model || "", config.vquality || config.size, resolvedVideoDurationSeconds(config.channels, config.model || "", config.videoSeconds), referenceVideoSeconds)
            : [];
    const estimateTitle =
        estimatedPoints === 0
            ? "该模型未配置价格，当前免费生成"
            : estimatedPoints == null
              ? ""
              : [
                    ...(insufficient ? [`积分不足：本次约需 ${estimatedPoints} 分，当前 ${creditsBalance} 分`] : []),
                    ...(videoEstimateLines.length ? videoEstimateLines : insufficient ? [] : [`本次约消耗 ${estimatedPoints} 分`]),
                ].join("\n");

    // Restore prompts only when switching nodes; preserve the current input after generation on the same node.
    useEffect(() => {
        setPrompt(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [node.id]);

    const updatePrompt = (value: string) => {
        setPrompt(value);
        if (isEditingExistingContent) onConfigChange(node.id, { composerContent: value });
        else onPromptChange(node.id, value);
    };

    const updateUploadedImages = (images: PanelUploadedImage[]) => {
        onConfigChange(node.id, { uploadedImages: images });
    };

    const submit = () => {
        // 两个变体都没输入框：反推卡片拿「指令」，反推结果拿「提示词」，都读 content。
        const text = (isReverse || isReverseResult ? node.metadata?.content || "" : prompt).trim();
        if ((!text && !hasUpstreamPrompt) || isRunning) return;
        // 反推结果卡片点的是「生图」——走 image 模式；其余按面板模式走。
        // 本地没写 prompt 时把空串原样传下去：handleGenerateNode 里 buildNodeGenerationContext 会把
        // 连线文字拼进 prompt。这里不要替它拼 —— 拼了会被那边再追加一遍，同一段话出现两次。
        onGenerate(node.id, isReverseResult ? "image" : mode, text);
    };

    const openExpandedEditor = () => {
        setExpanded(true);
    };

    return (
        <div
            data-canvas-no-zoom
            className="rounded-2xl border p-3 shadow-2xl backdrop-blur"
            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            {isReverse ? (
                // 反推：指令在卡片上，这里只说明这一点，不放输入框（放了会让人以为要在这里写指令）。
                <div className="mb-2 rounded-xl border px-3 py-2 text-xs leading-5" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}>
                    {t("canvas.promptPanel.reverseHint")}
                </div>
            ) : !prompt.trim() && hasUpstreamPrompt ? (
                // 连线文字充当提示词：输入框还空着但按钮已可用，得告诉用户点下去会用什么，否则像误放开。
                <div className="mb-2 rounded-xl border px-3 py-2 text-xs leading-5" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}>
                    {t("canvas.promptPanel.upstreamPromptHint")}
                </div>
            ) : null}
            {!isReverse && !isReverseResult && (mode === "image" || mode === "video" || mode === "text") ? (
                <div className="mb-2">
                    <CanvasPanelUploads
                        images={uploadedImages}
                        onChange={updateUploadedImages}
                        disabled={isRunning}
                        limit={mode === "video" && isKlingPreviewVideoModel(config.model || "") ? 2 : PANEL_UPLOAD_LIMIT}
                    />
                </div>
            ) : null}
            {isReverse || isReverseResult ? null : (
                <CanvasPromptChipInput
                    value={prompt}
                    references={mentionReferences}
                    onChange={updatePrompt}
                    onSubmit={submit}
                    className="thin-scrollbar h-40 w-full cursor-text resize-none rounded-xl py-2 pr-3 pl-0.5 text-sm leading-5 outline-none"
                    style={{ background: "transparent", color: theme.node.text }}
                    placeholder={t(`canvas.promptPanel.${mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode}`)}
                />
            )}

            <div className="mt-2 flex min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                    {isReverse || isReverseResult ? null : (
                        <>
                            <Tooltip title={t("canvas.promptPanel.expandEditor")}>
                                <Button type="text" className="!h-8 !w-8 !min-w-8 shrink-0 !rounded-full !bg-transparent !p-0" style={{ color: theme.node.text }} icon={<Maximize2 className="size-3.5" />} onClick={openExpandedEditor} aria-label={t("canvas.promptPanel.expandEditor")} />
                            </Tooltip>
                            <CanvasPromptLibrary onSelect={updatePrompt} />
                        </>
                    )}
                    {isReverseResult || mode === "image" ? (
                        // 反推结果卡片的面板就是生图控件（配置落在卡片自己的 metadata 上：
                        // model / size / quality / count，与图片节点同一套字段）。
                        <>
                            <ModelPicker
                                modelScope="builtin"
                                config={config}
                                value={config.model}
                                onChange={(model) => {
                                    const defaults = imageModelDefaults(config.channels, model, {
                                        size: config.size,
                                        resolution: config.resolution,
                                        quality: config.quality,
                                        count: node.metadata?.count ?? config.count,
                                        background: config.background,
                                    });
                                    onConfigChange(node.id, {
                                        model,
                                        modelExplicit: true,
                                        ...(defaults.size ? { size: defaults.size } : {}),
                                        ...(defaults.resolution ? { resolution: defaults.resolution } : {}),
                                        ...(defaults.quality ? { quality: defaults.quality } : {}),
                                        ...(defaults.count ? { count: Number(defaults.count) || 1 } : {}),
                                        ...(defaults.background !== undefined ? { background: defaults.background } : {}),
                                    });
                                }}
                                capability="image"
                                onMissingConfig={() => openConfigDialog(true)}
                                className="max-w-[190px]"
                            />
                            <CanvasImageSettingsPopover
                                config={config}
                                placement="bottomLeft"
                                buttonClassName="h-8 max-w-[180px]"
                                onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value })}
                                onMissingConfig={() => openConfigDialog(true)}
                                onOpenChange={onImageSettingsOpenChange}
                            />
                        </>
                    ) : mode === "video" ? (
                        <>
                            <ModelPicker
                                modelScope="builtin"
                                config={config}
                                value={config.model}
                                onChange={(model) => {
                                    const defaults = videoModelDefaults(config.channels, model);
                                    onConfigChange(node.id, {
                                        model,
                                        modelExplicit: true,
                                        ...(defaults.videoSeconds ? { seconds: defaults.videoSeconds } : {}),
                                        ...(defaults.vquality ? { vquality: defaults.vquality } : {}),
                                        ...(defaults.videoRefMode ? { videoRefMode: defaults.videoRefMode } : {}),
                                        ...(defaults.videoGenerateAudio ? { generateAudio: defaults.videoGenerateAudio } : {}),
                                    });
                                }}
                                capability="video"
                                onMissingConfig={() => openConfigDialog(true)}
                                className="max-w-[190px]"
                            />
                            <CanvasVideoSettingsPopover config={config} buttonClassName="h-8 max-w-[180px]" onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                        </>
                    ) : mode === "audio" ? (
                        <>
                            <ModelPicker modelScope="builtin" config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model, modelExplicit: true })} capability="audio" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasAudioSettingsPopover config={config} buttonClassName="h-8 max-w-[180px]" onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value))} />
                        </>
                    ) : (
                        <>
                            <ModelPicker modelScope="builtin" config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model, modelExplicit: true })} capability="text" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasTextSettingsPopover config={config} count={node.metadata?.textCount || 1} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} />
                        </>
                    )}
                </div>
                {estimatedPoints != null && !isRunning ? (
                    <Tooltip title={<span className="whitespace-pre-line">{estimateTitle}</span>}>
                        <span className={`flex shrink-0 items-center gap-0.5 text-[11px] font-medium tabular-nums ${insufficient ? "text-[#dc2626]" : estimatedPoints === 0 ? "opacity-55" : ""}`}>
                            <CreditSymbol className="text-[11px] leading-none" />
                            {estimatedPoints}
                        </span>
                    </Tooltip>
                ) : null}
                {isRunning && mode === "video" ? (
                    <Tooltip title={t("canvas.promptPanel.videoCancelDisabledTip")}>
                        <Button
                            type="primary"
                            className="!h-10 !min-w-16 shrink-0 !rounded-full !px-3"
                            disabled
                            aria-label={t("canvas.promptPanel.generating")}
                        >
                            <span className="flex items-center gap-1.5">
                                <LoaderCircle className="size-4 animate-spin" />
                                <span className="text-xs font-medium">{t("canvas.promptPanel.generating")}</span>
                            </span>
                        </Button>
                    </Tooltip>
                ) : (
                    <Button
                        type="primary"
                        className="!h-10 !min-w-16 shrink-0 !rounded-full !px-3"
                        danger={isRunning}
                        disabled={!isRunning && (insufficient || !(isReverse || isReverseResult ? node.metadata?.content || "" : prompt.trim() || upstreamPrompt).trim())}
                        onClick={() => (isRunning ? onStop(node.id) : submit())}
                        aria-label={t(isRunning ? "canvas.promptPanel.stopGeneration" : isReverseResult ? "canvas.promptPanel.generate" : isReverse ? "canvas.promptPanel.reverseAction" : "canvas.promptPanel.generate")}
                    >
                        <span className="flex items-center gap-1.5">
                            {isRunning ? (
                                <>
                                    <LoaderCircle className="size-4 animate-spin" />
                                    <Square className="size-3.5 fill-current" />
                                    <span className="text-xs font-medium">{t("canvas.promptPanel.stop")}</span>
                                </>
                            ) : (
                                <>
                                    <ArrowUp className="size-4" />
                                    {isReverse ? <span className="text-xs font-medium">{t("canvas.promptPanel.reverseAction")}</span> : null}
                                </>
                            )}
                        </span>
                    </Button>
                )}
            </div>
            <Modal title={t("canvas.promptPanel.editorTitle")} open={expanded} centered width={760} footer={null} onCancel={() => setExpanded(false)} destroyOnHidden>
                <div data-canvas-no-zoom className="pt-2" onWheelCapture={(event) => event.stopPropagation()}>
                    <CanvasPromptChipInput
                        value={prompt}
                        references={mentionReferences}
                        onChange={updatePrompt}
                        className="thin-scrollbar h-[52dvh] min-h-80 w-full cursor-text overflow-y-auto rounded-xl border p-4 text-[15px] leading-6 outline-none"
                        style={{ background: "transparent", borderColor: theme.toolbar.border, color: theme.node.text }}
                        placeholder={t(`canvas.promptPanel.${mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode}`)}
                    />
                </div>
            </Modal>
        </div>
    );
}

function defaultMode(type: CanvasNodeData["type"]): CanvasNodeGenerationMode {
    return type === CanvasNodeType.Text ? "text" : type === CanvasNodeType.Video ? "video" : type === CanvasNodeType.Audio ? "audio" : "image";
}

function buildNodeConfig(globalConfig: AiConfig, node: CanvasNodeData, mode: CanvasNodeGenerationMode): AiConfig {
    // 节点模型优先级见 nodeModelOverride：用户手动选过 > 生成产物记录的模型 > 偏好设置默认。
    const nodeModel = nodeModelOverride(node);
    return {
        ...globalConfig,
        model: resolveModelForCapability(globalConfig, nodeModel, mode),
        reasoningEffort: node.metadata?.reasoningEffort || globalConfig.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node.metadata?.quality || globalConfig.quality || defaultConfig.quality,
        resolution: node.metadata?.resolution || globalConfig.resolution || defaultConfig.resolution,
        size: node.metadata?.size || globalConfig.size || defaultConfig.size,
        background: node.metadata?.background ?? globalConfig.background ?? defaultConfig.background,
        videoSeconds: node.metadata?.seconds || globalConfig.videoSeconds || defaultConfig.videoSeconds,
        vquality: node.metadata?.vquality || globalConfig.vquality || defaultConfig.vquality,
        videoGenerateAudio: node.metadata?.generateAudio || globalConfig.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node.metadata?.watermark || globalConfig.videoWatermark || defaultConfig.videoWatermark,
        videoVeda: node.metadata?.videoVeda || globalConfig.videoVeda || defaultConfig.videoVeda,
        videoTier: node.metadata?.videoTier || globalConfig.videoTier || defaultConfig.videoTier,
        videoSeed: node.metadata?.videoSeed || globalConfig.videoSeed || defaultConfig.videoSeed,
        videoRefMode: node.metadata?.videoRefMode || globalConfig.videoRefMode || defaultConfig.videoRefMode,
        videoMartialArts: node.metadata?.videoMartialArts || globalConfig.videoMartialArts || defaultConfig.videoMartialArts,
        videoMotionSpeed: node.metadata?.videoMotionSpeed || globalConfig.videoMotionSpeed || defaultConfig.videoMotionSpeed,
        audioVoice: node.metadata?.audioVoice || globalConfig.audioVoice || defaultConfig.audioVoice,
        audioFormat: node.metadata?.audioFormat || globalConfig.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node.metadata?.audioSpeed || globalConfig.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node.metadata?.audioInstructions || globalConfig.audioInstructions || defaultConfig.audioInstructions,
        audioLyrics: node.metadata?.audioLyrics || globalConfig.audioLyrics || defaultConfig.audioLyrics,
        audioSeconds: node.metadata?.audioSeconds || globalConfig.audioSeconds || defaultConfig.audioSeconds,
        audioSeed: node.metadata?.audioSeed || globalConfig.audioSeed || defaultConfig.audioSeed,
        count: String(node.metadata?.count || (mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count) || defaultConfig.count),
    };
}

function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    return { [key]: value };
}

function audioConfigPatch(key: CanvasAudioSettingKey, value: string) {
    if (key === "audioVoice") return { audioVoice: value };
    if (key === "audioFormat") return { audioFormat: value };
    if (key === "audioSpeed") return { audioSpeed: value };
    return { audioInstructions: value };
}

/**
 * 定价规则模块级缓存（2026-11-13 一期）：画布上每个节点面板都会挂载，
 * 每个都拉一次 /api/credits/prices 就是 N 次请求。规则很少变，进程内缓存一份即可。
 * 2026-11-22 加 60s TTL：管理员改价后画布上「预计 X 分」最迟一分钟自愈（扣费端本来就是即时现查）。
 */
const PRICE_RULES_TTL = 60_000;
let priceRulesCache: PriceRule[] | null = null;
let priceRulesCacheAt = 0;
let priceRulesPromise: Promise<PriceRule[]> | null = null;
function loadPriceRules(): Promise<PriceRule[]> {
    if (priceRulesCache && Date.now() - priceRulesCacheAt < PRICE_RULES_TTL) return Promise.resolve(priceRulesCache);
    if (!priceRulesPromise) {
        priceRulesPromise = fetchPriceRules()
            .then((rules) => {
                priceRulesCache = rules;
                priceRulesCacheAt = Date.now();
                return rules;
            })
            .catch(() => [])
            .finally(() => {
                priceRulesPromise = null;
            });
    }
    return priceRulesPromise;
}
