import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button, Tooltip } from "antd";
import {
    ArrowUp,
    Bot,
    Check,
    ChevronDown,
    ChevronUp,
    Cpu,
    FileText,
    Gauge,
    Hand,
    Image as ImageIcon,
    ImagePlus,
    Layers,
    LoaderCircle,
    MessagesSquare,
    Paperclip,
    RefreshCw,
    RotateCcw,
    Search,
    ShieldCheck,
    ShieldOff,
    Sparkles,
    Square,
    Video as VideoIcon,
    WandSparkles,
    X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { ModelHealthBadge, ModelIcon } from "@/components/model-picker";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { SlidingTabs, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { CreditSymbol } from "@/constant/credits";
import { listAllSkills, type SkillRecord } from "@/lib/agent/agent-memory";
import { BUILTIN_SKILLS } from "@/lib/agent/builtin-skills";
import { DOC_ACCEPT } from "@/lib/agent/doc-parse";
import { canvasThemes } from "@/lib/canvas-theme";
import { buildCanvasResourceReferences, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { cn } from "@/lib/utils";
import { estimateTextPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { getModelHealthByChannelSnapshot, getModelHealthSnapshot, modelHealthKey, refreshModelHealth, resolveOptionModelHealth, subscribeModelHealth, type ModelHealthEntry } from "@/services/api/model-health";
import { useAgentStore, type AgentBudgetMode, type AgentModel, type AgentPermissionMode, type AgentReasoningEffort } from "@/stores/use-agent-store";
import { requireLogin } from "@/stores/use-auth-modal-store";
import { baseModelName, modelOptionName } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useUserStore } from "@/stores/use-user-store";
import type { AgentChatAttachment } from "./agent-chat-message";
import { AgentChatPromptInput } from "./agent-chat-prompt-input";

export type WebAgentModelOption = { value: string; label: string; disabled?: boolean };
export type ComposerPopoverSide = "top" | "bottom";

const INITIAL_BUILTIN_SKILLS: SkillRecord[] = BUILTIN_SKILLS.map((item) => ({ ...item, updatedAt: 0, builtin: true }));

const RECENT_SKILLS_STORAGE_KEY = "rasgo:agent-recent-skills";
const MAX_RECENT_SKILLS = 4;

function loadRecentSkillNames(): string[] {
    try {
        const raw = localStorage.getItem(RECENT_SKILLS_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, MAX_RECENT_SKILLS)
            : [];
    } catch {
        return [];
    }
}

function recordRecentSkillName(name: string, prev: string[]): string[] {
    const clean = name.trim();
    if (!clean) return prev;
    const next = [clean, ...prev.filter((item) => item !== clean)].slice(0, MAX_RECENT_SKILLS);
    try {
        localStorage.setItem(RECENT_SKILLS_STORAGE_KEY, JSON.stringify(next));
    } catch {
        /* ignore storage quota */
    }
    return next;
}

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|avif|heic|heif)$/i;
function isImageUploadFile(file: File) {
    return file.type.startsWith("image/") || IMAGE_FILE_EXT_RE.test(file.name);
}

// 与首页 NodeGenComposer（图片/视频模式）严格对齐的底栏触发器形态：
// 36px 胶囊、无描边幽灵底、悬停/展开微高亮 + 柔和聚焦环。
const COMPOSER_TRIGGER_CLASS =
    "group inline-flex h-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-sm font-normal transition-colors outline-none disabled:cursor-not-allowed disabled:opacity-45 hover:bg-black/5 dark:hover:bg-white/10 data-[state=open]:bg-black/5 dark:data-[state=open]:bg-white/10 data-[state=open]:ring-2 data-[state=open]:ring-ring/20";

/** 将当前选中的技能包与正文拼装为既有 `$技能名 正文` 协议串（兼容技能中心「使用」、发送解析与持久化）。 */
function composePromptWithSkill(skillName: string | null, body: string): string {
    if (!skillName) return body;
    return body ? `$${skillName} ${body}` : `$${skillName} `;
}

/**
 * 从 prompt 中无损提取最早出现的已知 `$技能名` 标记，供顶部独立技能胶囊展示。
 * 前缀快速路径严格保留正文首尾空白与换行，确保输入法组合及光标位置零跳动。
 */
function extractAttachedSkill(text: string, skills: SkillRecord[]): { skill: SkillRecord | null; body: string } {
    if (!text || !text.includes("$")) return { skill: null, body: text };
    const byLength = skills.filter((item) => Boolean(item.name)).sort((a, b) => b.name.length - a.name.length);
    let best: { skill: SkillRecord; index: number } | null = null;
    for (const skill of byLength) {
        const index = text.indexOf(`$${skill.name}`);
        if (index >= 0 && (!best || index < best.index)) best = { skill, index };
    }
    if (!best) return { skill: null, body: text };
    const marker = `$${best.skill.name}`;
    if (best.index === 0) {
        const after = text.slice(marker.length);
        return { skill: best.skill, body: after.startsWith(" ") ? after.slice(1) : after };
    }
    const before = text.slice(0, best.index);
    const after = text.slice(best.index + marker.length);
    const body = before.endsWith(" ") && after.startsWith(" ") ? `${before}${after.slice(1)}` : `${before}${after}`;
    return { skill: best.skill, body };
}

function splitModelDisplayLabel(label: string): { name: string; channel: string } {
    const trimmed = label.trim();
    const match = /^(.*?)\s*[（(]([^()（）]+)[）)]\s*$/.exec(trimmed);
    if (match && match[1].trim()) {
        return { name: match[1].trim(), channel: match[2].trim() };
    }
    return { name: trimmed, channel: "" };
}

function getComposerPalette(theme: (typeof canvasThemes)[keyof typeof canvasThemes]) {
    const isDark = theme.node.text === "#eceef2";
    return {
        isDark,
        text: isDark ? "#f5f5f5" : "#141414",
        muted: isDark ? "#a3a3a3" : "#525252",
        faint: isDark ? "#737373" : "#737373",
        surface: isDark ? "rgba(255, 255, 255, 0.04)" : "rgba(0, 0, 0, 0.028)",
        surfaceHover: isDark ? "rgba(255, 255, 255, 0.075)" : "rgba(0, 0, 0, 0.055)",
        activeSurface: isDark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.075)",
        chipBg: isDark ? "rgba(255, 255, 255, 0.065)" : "rgba(0, 0, 0, 0.042)",
        chipBorder: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.08)",
        divider: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.075)",
        railBg: isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(0, 0, 0, 0.022)",
        badgeBg: isDark ? "rgba(255, 255, 255, 0.09)" : "rgba(0, 0, 0, 0.06)",
    };
}

function DirectionalChevron({ side, className }: { side: ComposerPopoverSide; className?: string }) {
    const Icon = side === "bottom" ? ChevronDown : ChevronUp;
    return <Icon className={cn("size-3.5 shrink-0 opacity-55 transition-transform duration-150 group-data-[state=open]:rotate-180", className)} />;
}

export function AgentChatComposer({
    prompt,
    attachments = [],
    disabled,
    sending,
    placeholder,
    theme,
    onPromptChange,
    onSubmit,
    onStop,
    onAddFiles,
    onRemoveAttachment,
    onAddDocFiles,
    onRemoveDocAttachment,
    confirmTools,
    onConfirmToolsChange,
    permissionMode,
    onPermissionModeChange,
    webBudgetMode,
    onWebBudgetModeChange,
    engine,
    onEngineChange,
    bridgeEnabled = true,
    modelConfig,
    models,
    model,
    reasoningEffort,
    onModelChange,
    onReasoningEffortChange,
    left,
    borderless,
    mentionReferences,
    hideSelectionCapsule = false,
    popoverSide = "top",
}: {
    prompt: string;
    attachments?: AgentChatAttachment[];
    disabled?: boolean;
    sending?: boolean;
    placeholder: string;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    onPromptChange: (value: string) => void;
    onSubmit: () => void;
    onStop?: () => void;
    onAddFiles?: (files: FileList | File[] | null) => void | Promise<void>;
    onRemoveAttachment?: (id: string) => void;
    /** 读文档功能（2026-10-14）：文档附件选择回调（pdf/docx/md/txt），与图片附件管线独立。 */
    onAddDocFiles?: (files: FileList | File[] | null) => void | Promise<void>;
    onRemoveDocAttachment?: (id: string) => void;
    confirmTools?: boolean;
    onConfirmToolsChange?: (confirmTools: boolean) => void;
    permissionMode?: AgentPermissionMode;
    onPermissionModeChange?: (permissionMode: AgentPermissionMode) => void;
    /** ⑦ 画布模型任务额度档位：standard | long。 */
    webBudgetMode?: AgentBudgetMode;
    onWebBudgetModeChange?: (mode: AgentBudgetMode) => void;
    engine?: "bridge" | "web";
    onEngineChange?: (engine: "bridge" | "web") => void;
    /** 桥接模式开关（配置页偏好设置）：关闭时隐藏桥接引擎选项。 */
    bridgeEnabled?: boolean;
    /** 模型配置：自动/自定义（对话+生图+生视频三类） */
    modelConfig?: AgentModelConfig;
    models?: AgentModel[];
    model?: string;
    reasoningEffort?: AgentReasoningEffort | "";
    onModelChange?: (model: string) => void;
    onReasoningEffortChange?: (effort: AgentReasoningEffort) => void;
    left?: ReactNode;
    borderless?: boolean;
    /** @ 候选由上层给（首页 Agent 模式 = 对话框上传的素材）；不给就维持画布引用作用域。 */
    mentionReferences?: CanvasResourceReference[];
    /** 首页创作框无画布上下文，不展示画布残留的「已选」胶囊。 */
    hideSelectionCapsule?: boolean;
    /** 底栏浮层弹出方向：画布侧栏贴底用 top，首页创作卡居上用 bottom（与图片/视频模式统一）。 */
    popoverSide?: ComposerPopoverSide;
}) {
    const { t } = useTranslation();
    const palette = getComposerPalette(theme);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const [availableSkills, setAvailableSkills] = useState<SkillRecord[]>(INITIAL_BUILTIN_SKILLS);
    const [recentSkillNames, setRecentSkillNames] = useState<string[]>(loadRecentSkillNames);
    const [skillMenuOpen, setSkillMenuOpen] = useState(false);
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const currentUser = useUserStore((state) => state.user);
    const isAuthenticated = Boolean(currentUser);
    const creditsBalance = currentUser?.credits ?? 0;

    useEffect(() => {
        if (!creditsEnabled || !isAuthenticated) {
            setPriceRules([]);
            return;
        }
        void fetchPriceRules().then(setPriceRules).catch(() => {});
    }, [creditsEnabled, isAuthenticated]);

    // 加载全量技能包（内置同步就绪 + 用户自建异步合入），供顶部技能胶囊与技能面板共用
    useEffect(() => {
        if (engine !== "web") return;
        const load = () => void listAllSkills().then(setAvailableSkills).catch(() => setAvailableSkills(INITIAL_BUILTIN_SKILLS));
        load();
        window.addEventListener("agent:skills-changed", load);
        return () => window.removeEventListener("agent:skills-changed", load);
    }, [engine]);

    const { skill: attachedSkill, body: editorBody } = useMemo(
        () => (engine === "web" ? extractAttachedSkill(prompt, availableSkills) : { skill: null, body: prompt }),
        [availableSkills, engine, prompt],
    );
    const editorBodyRef = useRef(editorBody);
    editorBodyRef.current = editorBody;
    const onPromptChangeRef = useRef(onPromptChange);
    onPromptChangeRef.current = onPromptChange;

    // 统一响应外部「插入技能」事件（如侧栏技能包视图点击使用）：直接更新独立技能胶囊，不往正文塞行内硬盒
    useEffect(() => {
        if (engine !== "web") return;
        const handler = (event: Event) => {
            const detail = (event as CustomEvent<{ name: string; coverUrl?: string }>).detail;
            const name = detail?.name;
            if (!name) return;
            setRecentSkillNames((prev) => recordRecentSkillName(name, prev));
            onPromptChangeRef.current(composePromptWithSkill(name, editorBodyRef.current));
        };
        window.addEventListener("agent:insert-skill", handler);
        return () => window.removeEventListener("agent:insert-skill", handler);
    }, [engine]);

    const handleToggleSkill = (skill: SkillRecord) => {
        const nextName = attachedSkill?.name === skill.name ? null : skill.name;
        if (nextName) setRecentSkillNames((prev) => recordRecentSkillName(nextName, prev));
        onPromptChange(composePromptWithSkill(nextName, editorBody));
    };

    const handleClearSkill = () => {
        onPromptChange(editorBody);
    };

    const activeTextModel = modelConfig?.webModel || modelConfig?.defaultLabels?.text || model || "";
    const estimatedPerTurn = useMemo(() => {
        if (!isAuthenticated || !creditsEnabled || !priceRules.length || (engine && engine !== "web")) return null;
        return estimateTextPoints(priceRules, activeTextModel);
    }, [isAuthenticated, creditsEnabled, priceRules, engine, activeTextModel]);
    const creditsInsufficient = isAuthenticated && estimatedPerTurn != null && estimatedPerTurn > 0 && creditsBalance < estimatedPerTurn;
    const canvasReferences = useAgentStore((state) => state.canvasReferences);
    const docAttachments = useAgentStore((state) => state.docAttachments);
    const queuedTurns = useAgentStore((state) => state.queuedTurns);
    const canvasSnapshot = useAgentStore((state) => state.canvasContext?.snapshot);
    const skippedSelectionKey = useAgentStore((state) => state.skippedSelectionKey);
    const dismissedSelectionNodeIds = useAgentStore((state) => state.dismissedSelectionNodeIds);
    const setAgentState = useAgentStore((state) => state.setAgentState);
    // 画布选区自动感知：用户在画布上点选/框选节点且未显式 @ 引用时，在输入框上方以缩略图胶囊形式展示，
    // 发送时自动注入上下文（点单个 × 可剔除该节点，切换选区自动重置）。
    const rawSelectedRefs = useMemo(() => {
        if (mentionReferences || !canvasSnapshot?.selectedNodeIds?.length) return [];
        const selectedSet = new Set(canvasSnapshot.selectedNodeIds);
        const explicitSet = new Set(canvasReferences.map((item) => item.nodeId));
        return buildCanvasResourceReferences(canvasSnapshot.nodes).filter((ref) => selectedSet.has(ref.nodeId) && !explicitSet.has(ref.nodeId));
    }, [canvasReferences, canvasSnapshot, mentionReferences]);
    const rawSelectionKey = useMemo(() => rawSelectedRefs.map((ref) => ref.nodeId).sort().join(","), [rawSelectedRefs]);
    const prevRawSelectionKeyRef = useRef(rawSelectionKey);
    useEffect(() => {
        if (prevRawSelectionKeyRef.current !== rawSelectionKey) {
            prevRawSelectionKeyRef.current = rawSelectionKey;
            if (dismissedSelectionNodeIds.length) setAgentState({ dismissedSelectionNodeIds: [] });
        }
    }, [dismissedSelectionNodeIds.length, rawSelectionKey, setAgentState]);
    const dismissedSet = useMemo(() => new Set(dismissedSelectionNodeIds), [dismissedSelectionNodeIds]);
    const selectedAutoRefs = useMemo(
        () => rawSelectedRefs.filter((ref) => !dismissedSet.has(ref.nodeId)),
        [dismissedSet, rawSelectedRefs],
    );
    const selectionKey = useMemo(() => selectedAutoRefs.map((ref) => ref.nodeId).sort().join(","), [selectedAutoRefs]);
    const showSelectionCapsule = !hideSelectionCapsule && selectedAutoRefs.length > 0 && skippedSelectionKey !== selectionKey;
    const allowQueueWhileBusy = engine === "web";
    const hasDraftPayload = Boolean(prompt.trim() || attachments.length || docAttachments.length || canvasReferences.length);
    const canSubmit = isAuthenticated ? !disabled && (!sending || allowQueueWhileBusy) && hasDraftPayload : !disabled;
    const inputDisabled = disabled || (sending && !allowQueueWhileBusy);

    return (
        <div className="px-2 pb-2 pt-2" onWheelCapture={(event) => event.stopPropagation()}>
            {showSelectionCapsule ? (
                <div
                    className="mb-1.5 flex flex-wrap items-center gap-1.5 rounded-xl border px-2 py-1.5 text-xs"
                    style={{ background: theme.toolbar.panel, borderColor: theme.node.stroke, color: theme.node.muted }}
                >
                    <span className="inline-flex shrink-0 items-center gap-1 px-0.5 text-[11px] opacity-75">
                        <Layers className="size-3" />
                        <span>已选</span>
                    </span>
                    {selectedAutoRefs.slice(0, 5).map((ref) => (
                        <span
                            key={ref.nodeId}
                            className="inline-flex max-w-[140px] items-center gap-1 rounded-lg border px-1.5 py-0.5 text-[11px]"
                            style={{ borderColor: theme.node.stroke, background: theme.node.fill, color: theme.node.text }}
                            title={ref.title || ref.label}
                        >
                            {ref.kind === "image" && ref.previewUrl ? (
                                <img src={thumbnailUrl(ref.previewUrl)} alt="" className="size-4 shrink-0 rounded-[4px] object-cover" />
                            ) : ref.kind === "video" ? (
                                <VideoIcon className="size-3 shrink-0 opacity-70" />
                            ) : (
                                <FileText className="size-3 shrink-0 opacity-70" />
                            )}
                            <span className="truncate">{ref.title || ref.label}</span>
                            <button
                                type="button"
                                className="grid size-3.5 shrink-0 place-items-center rounded-full opacity-55 transition hover:opacity-100"
                                onClick={() =>
                                    setAgentState({
                                        dismissedSelectionNodeIds: [...dismissedSelectionNodeIds, ref.nodeId],
                                    })
                                }
                                aria-label={t("agent.message.close")}
                            >
                                <X className="size-2.5" />
                            </button>
                        </span>
                    ))}
                    {selectedAutoRefs.length > 5 ? (
                        <span className="px-1 text-[11px] opacity-65">+{selectedAutoRefs.length - 5}</span>
                    ) : null}
                </div>
            ) : null}
            {allowQueueWhileBusy && queuedTurns.length ? (
                <div className="mb-1.5 space-y-1 rounded-xl border px-2.5 py-1.5 text-xs" style={{ background: theme.toolbar.panel, borderColor: theme.node.stroke, color: theme.node.muted }}>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span>{t("agent.web.promptQueued")} ({queuedTurns.length}/3)</span>
                        <button type="button" className="opacity-75 transition hover:opacity-100" onClick={() => setAgentState({ queuedTurns: [] })}>
                            {t("agent.message.close")}
                        </button>
                    </div>
                    {queuedTurns.map((item) => (
                        <div key={item.id} className="flex items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate" style={{ color: theme.node.text }}>
                                {item.text || t("agent.chat.turnNoText")}
                            </span>
                            <button
                                type="button"
                                className="grid size-4 shrink-0 place-items-center rounded-full opacity-60 transition hover:opacity-100"
                                onClick={() => setAgentState({ queuedTurns: queuedTurns.filter((q) => q.id !== item.id) })}
                                aria-label={t("agent.message.close")}
                            >
                                <X className="size-3" />
                            </button>
                        </div>
                    ))}
                </div>
            ) : null}
            <div className={`rasgo-create-composer-card rounded-[24px] px-3 pb-3 pt-3 shadow-[0_4px_16px_rgba(0,0,0,0.05)] transition-shadow focus-within:shadow-[0_6px_20px_rgba(0,0,0,0.08)] focus-within:ring-1 focus-within:ring-neutral-400/40 dark:focus-within:ring-neutral-500/40 ${borderless ? "" : "border"}`} style={{ background: theme.toolbar.panel, borderColor: borderless ? "transparent" : theme.node.stroke }}>
                {attachments.length ? (
                    <div className="thin-scrollbar mb-2 flex gap-2 overflow-x-auto pb-1">
                        {attachments.map((item) => (
                            <div key={item.id} className="group relative size-14 shrink-0 overflow-hidden rounded-xl border" style={{ borderColor: theme.node.stroke }} title={item.name}>
                                <img src={thumbnailUrl(item.url)} alt={item.name} decoding="async" className="size-full object-cover" />
                                {onRemoveAttachment ? (
                                    <button
                                        type="button"
                                        className="absolute right-1 top-1 grid size-5 place-items-center rounded-full border opacity-0 shadow-sm backdrop-blur-md transition group-hover:opacity-100"
                                        style={{
                                            backgroundColor: "rgba(18, 18, 20, 0.78)",
                                            borderColor: "rgba(255, 255, 255, 0.18)",
                                            color: "#f5f5f5",
                                        }}
                                        onClick={() => onRemoveAttachment(item.id)}
                                        aria-label={t("agent.composer.removeImage")}
                                    >
                                        <X className="size-3" />
                                    </button>
                                ) : null}
                            </div>
                        ))}
                    </div>
                ) : null}
                {docAttachments.length ? (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                        {docAttachments.map((doc) => {
                            const status = doc.error
                                ? t("agent.doc.chipFailed")
                                : `${t("agent.doc.chipChars", { count: doc.content.length })}${doc.truncated ? ` · ${t("agent.doc.chipTruncated")}` : ""}`;
                            return (
                                <div key={doc.id} className="group flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 text-xs" style={{ borderColor: theme.node.stroke }} title={`${doc.name} · ${status}`}>
                                    <FileText className="size-3.5 shrink-0" style={{ color: theme.node.muted }} />
                                    <span className="min-w-0 max-w-[12rem] truncate">{doc.name}</span>
                                    {onRemoveDocAttachment ? (
                                        <button type="button" className="grid size-4 shrink-0 place-items-center rounded-full opacity-0 transition group-hover:opacity-100" style={{ background: theme.toolbar.panel, color: theme.node.text }} onClick={() => onRemoveDocAttachment(doc.id)} aria-label={t("agent.doc.remove")}>
                                            <X className="size-3" />
                                        </button>
                                    ) : null}
                                </div>
                            );
                        })}
                    </div>
                ) : null}
                {attachedSkill ? (
                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-0.5">
                        <AttachedSkillChip
                            skill={attachedSkill}
                            palette={palette}
                            disabled={inputDisabled}
                            onSwitch={() => setSkillMenuOpen(true)}
                            onRemove={handleClearSkill}
                        />
                    </div>
                ) : null}
                <AgentChatPromptInput
                    value={editorBody}
                    disabled={inputDisabled}
                    placeholder={placeholder}
                    theme={theme}
                    menuPlacement={popoverSide}
                    onChange={(nextBody) => onPromptChange(composePromptWithSkill(attachedSkill?.name ?? null, nextBody))}
                    onSelectSkillPack={engine === "web" ? (pack, nextBody) => {
                        setRecentSkillNames((prev) => recordRecentSkillName(pack.name, prev));
                        onPromptChange(composePromptWithSkill(pack.name, nextBody));
                    } : undefined}
                    onSubmit={() => { if (canSubmit) void onSubmit(); }}
                    onAddFiles={onAddFiles}
                    onAddDocFiles={onAddDocFiles}
                    mentionReferences={mentionReferences}
                />
                <div className="@container mt-2 flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1">
                        {onAddFiles || onAddDocFiles ? (
                            <>
                                <input
                                    ref={fileInputRef}
                                    hidden
                                    type="file"
                                    accept={onAddFiles && onAddDocFiles ? `image/*,${DOC_ACCEPT}` : onAddDocFiles ? DOC_ACCEPT : "image/*"}
                                    multiple
                                    onChange={(event) => {
                                        const picked = Array.from(event.target.files || []);
                                        event.target.value = "";
                                        if (!picked.length) return;
                                        const images = picked.filter(isImageUploadFile);
                                        const docs = picked.filter((file) => !isImageUploadFile(file));
                                        if (images.length && onAddFiles) void onAddFiles(images);
                                        if (docs.length && onAddDocFiles) void onAddDocFiles(docs);
                                        else if (docs.length && !onAddDocFiles && onAddFiles) void onAddFiles(docs);
                                    }}
                                />
                                <Tooltip title={t(onAddFiles && onAddDocFiles ? "agent.composer.uploadAttachment" : onAddDocFiles ? "agent.doc.uploadButton" : "agent.composer.uploadImage")}>
                                    <Button
                                        type="text"
                                        shape="circle"
                                        className="!h-9 !w-9 !min-w-9"
                                        disabled={inputDisabled}
                                        style={{ color: theme.node.muted }}
                                        icon={onAddFiles && onAddDocFiles ? <Paperclip className="size-4" /> : onAddDocFiles ? <FileText className="size-4" /> : <ImagePlus className="size-4" />}
                                        onClick={() => requireLogin(() => fileInputRef.current?.click())}
                                        aria-label={t(onAddFiles && onAddDocFiles ? "agent.composer.uploadAttachment" : onAddDocFiles ? "agent.doc.uploadButton" : "agent.composer.uploadImage")}
                                    />
                                </Tooltip>
                            </>
                        ) : null}
                        {engine && onEngineChange && bridgeEnabled ? <EngineSwitch engine={engine} theme={theme} popoverSide={popoverSide} onChange={onEngineChange} /> : null}
                        {onConfirmToolsChange && engine !== "web" ? <ToolConfirmationMenu confirmTools={Boolean(confirmTools)} theme={theme} popoverSide={popoverSide} onChange={onConfirmToolsChange} /> : null}
                        {permissionMode && onPermissionModeChange && (bridgeEnabled || engine === "web") ? (
                            <PermissionModeMenu
                                permissionMode={permissionMode}
                                theme={theme}
                                popoverSide={popoverSide}
                                onChange={onPermissionModeChange}
                            />
                        ) : null}
                        {engine === "web" ? (
                            <SkillPackMenu
                                theme={theme}
                                disabled={inputDisabled}
                                popoverSide={popoverSide}
                                open={skillMenuOpen}
                                onOpenChange={setSkillMenuOpen}
                                skills={availableSkills}
                                recentSkillNames={recentSkillNames}
                                activeSkillName={attachedSkill?.name ?? null}
                                onToggleSkill={handleToggleSkill}
                            />
                        ) : null}
                        {engine === "web" && modelConfig ? (
                            <ModelConfigMenu
                                theme={theme}
                                disabled={disabled}
                                popoverSide={popoverSide}
                                config={modelConfig}
                            />
                        ) : null}
                        {engine !== "web" && models?.length && model && reasoningEffort && onModelChange && onReasoningEffortChange ? (
                            <AgentModelControls
                                theme={theme}
                                popoverSide={popoverSide}
                                models={models}
                                model={model}
                                reasoningEffort={reasoningEffort}
                                onModelChange={onModelChange}
                                onReasoningEffortChange={onReasoningEffortChange}
                            />
                        ) : null}
                        {left}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                        {estimatedPerTurn != null && !sending ? (
                            <Tooltip
                                placement="top"
                                title={
                                    estimatedPerTurn === 0
                                        ? "当前对话模型免费，调用生图/工具按对应模型计费"
                                        : creditsInsufficient
                                          ? `积分不足：每轮对话约需 ${estimatedPerTurn} 分，当前 ${creditsBalance} 分`
                                          : `每轮对话约消耗 ${estimatedPerTurn} 分，按实际思考轮数与调用生图/工具累计扣费`
                                }
                            >
                                <span
                                    className={`flex shrink-0 items-center gap-0.5 px-1 text-xs font-medium tabular-nums ${creditsInsufficient ? "text-[#dc2626]" : estimatedPerTurn === 0 ? "opacity-55" : ""}`}
                                    style={!creditsInsufficient ? { color: theme.node.muted } : undefined}
                                >
                                    <CreditSymbol className="text-[12px] leading-none" />
                                    {estimatedPerTurn > 0 ? `${estimatedPerTurn}+` : "0"}
                                </span>
                            </Tooltip>
                        ) : null}
                        {sending && allowQueueWhileBusy && hasDraftPayload ? (
                            <Tooltip title={t("agent.composer.send")} placement="top">
                                <Button type="primary" shape="circle" className="!h-9 !w-9 !min-w-9" disabled={!canSubmit || creditsInsufficient} icon={<ArrowUp className="size-4" />} onClick={() => void onSubmit()} aria-label={t("agent.composer.send")} />
                            </Tooltip>
                        ) : null}
                        {sending && onStop ? (
                            <Tooltip title={t("agent.composer.stop")} placement="top"><Button danger shape="circle" className="!h-10 !w-10 !min-w-10" icon={<Square className="size-4" />} onClick={() => void onStop()} aria-label={t("agent.composer.stop")} /></Tooltip>
                        ) : (
                            <Tooltip title={t("agent.composer.send")} placement="top"><Button type="primary" shape="circle" className="!h-10 !w-10 !min-w-10" disabled={!canSubmit || creditsInsufficient} icon={sending ? <LoaderCircle className="size-4 animate-spin" /> : <ArrowUp className="size-4" />} onClick={() => void onSubmit()} aria-label={t("agent.composer.send")} /></Tooltip>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}

/** 顶部独立已选技能胶囊：封面缩略图 + 名称 + 一键移除，点击主体可快速切换技能。 */
function AttachedSkillChip({
    skill,
    palette,
    disabled,
    onSwitch,
    onRemove,
}: {
    skill: SkillRecord;
    palette: ReturnType<typeof getComposerPalette>;
    disabled?: boolean;
    onSwitch: () => void;
    onRemove: () => void;
}) {
    const { t } = useTranslation();
    return (
        <div
            className="group/chip inline-flex max-w-full items-center gap-1 rounded-[10px] border p-1 pr-1.5 transition-colors hover:bg-black/[0.065] dark:hover:bg-white/[0.10]"
            style={{
                backgroundColor: palette.chipBg,
                borderColor: palette.chipBorder,
                color: palette.text,
            }}
            title={skill.description || skill.name}
        >
            <button
                type="button"
                disabled={disabled}
                onClick={onSwitch}
                className="flex min-w-0 cursor-pointer items-center gap-2 rounded-[7px] pr-0.5 text-left outline-none disabled:cursor-not-allowed disabled:opacity-50"
                style={{ fontSize: 12.5, lineHeight: 1 }}
            >
                {skill.coverUrl ? (
                    <img
                        src={skill.coverUrl}
                        alt=""
                        decoding="async"
                        className="size-6 shrink-0 rounded-[6px] object-cover"
                    />
                ) : (
                    <span
                        className="grid size-6 shrink-0 place-items-center rounded-[6px]"
                        style={{ backgroundColor: palette.surfaceHover, color: palette.muted }}
                    >
                        <WandSparkles className="size-3.5" />
                    </span>
                )}
                <span className="max-w-[220px] truncate font-medium" style={{ fontSize: 12.5, lineHeight: 1.2 }}>
                    {skill.name}
                </span>
            </button>
            <button
                type="button"
                disabled={disabled}
                onClick={onRemove}
                aria-label={t("agent.composer.removeSkill")}
                className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-full opacity-55 transition hover:bg-black/10 hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-35 dark:hover:bg-white/15"
                style={{ color: palette.text }}
            >
                <X className="size-3" />
            </button>
        </div>
    );
}

function AgentModelControls({
    theme,
    popoverSide,
    models,
    model,
    reasoningEffort,
    onModelChange,
    onReasoningEffortChange,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    popoverSide: ComposerPopoverSide;
    models: AgentModel[];
    model: string;
    reasoningEffort: AgentReasoningEffort;
    onModelChange: (model: string) => void;
    onReasoningEffortChange: (effort: AgentReasoningEffort) => void;
}) {
    const { t } = useTranslation();
    const current = models.find((item) => item.model === model) || models[0];
    const effortLabel = (effort: AgentReasoningEffort) => t(`agent.composer.effort.${effort}`);
    const [modelOpen, setModelOpen] = useState(false);
    const [reasoningOpen, setReasoningOpen] = useState(false);
    return (
        <div className="flex min-w-0 items-center gap-1">
            <Tooltip title={t("agent.composer.model", { model: current.displayName || current.model })} placement="top" open={modelOpen ? false : undefined}>
                <span className="inline-flex shrink-0">
                    <Select value={model} open={modelOpen} onOpenChange={setModelOpen} onValueChange={onModelChange}>
                        <SelectTrigger hideChevron className="group h-9 w-9 min-w-9 justify-center gap-0 rounded-full border-0 bg-transparent px-0 text-sm font-normal shadow-none hover:bg-black/5 focus:ring-0 data-[state=open]:bg-black/5 data-[state=open]:ring-2 data-[state=open]:ring-ring/20 @min-[480px]:w-auto @min-[480px]:min-w-36 @min-[480px]:max-w-44 @min-[480px]:justify-start @min-[480px]:gap-1.5 @min-[480px]:px-2.5 dark:bg-transparent dark:hover:bg-white/10 dark:data-[state=open]:bg-white/10" aria-label={t("agent.composer.selectModel", { model: current.displayName || current.model })}>
                            <Cpu className="size-4 shrink-0" style={{ color: theme.node.muted }} />
                            <span className="hidden min-w-0 flex-1 truncate text-left @min-[480px]:inline" style={{ color: theme.node.muted }}>{current.displayName || current.model}</span>
                            <DirectionalChevron side={popoverSide} className="hidden @min-[480px]:block" />
                        </SelectTrigger>
                        <SelectContent data-canvas-no-zoom position="popper" side={popoverSide} align="start" sideOffset={6} className="z-[1200] w-64 p-1">
                            {models.map((item) => <SelectItem key={item.model} value={item.model}>{item.displayName || item.model}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </span>
            </Tooltip>
            <Tooltip title={t("agent.composer.reasoning", { effort: effortLabel(reasoningEffort) })} placement="top" open={reasoningOpen ? false : undefined}>
                <span className="inline-flex shrink-0">
                    <Select value={reasoningEffort} open={reasoningOpen} onOpenChange={setReasoningOpen} onValueChange={(value) => onReasoningEffortChange(value as AgentReasoningEffort)}>
                        <SelectTrigger hideChevron className="group h-9 w-9 min-w-9 justify-center gap-0 rounded-full border-0 bg-transparent px-0 text-sm font-normal shadow-none hover:bg-black/5 focus:ring-0 data-[state=open]:bg-black/5 data-[state=open]:ring-2 data-[state=open]:ring-ring/20 @min-[480px]:w-auto @min-[480px]:min-w-[4.5rem] @min-[480px]:justify-start @min-[480px]:gap-1.5 @min-[480px]:px-2.5 dark:bg-transparent dark:hover:bg-white/10 dark:data-[state=open]:bg-white/10" aria-label={t("agent.composer.selectReasoning", { effort: effortLabel(reasoningEffort) })}>
                            <Gauge className="size-4 shrink-0" style={{ color: theme.node.muted }} />
                            <span className="hidden @min-[480px]:inline" style={{ color: theme.node.muted }}>{effortLabel(reasoningEffort)}</span>
                            <DirectionalChevron side={popoverSide} className="hidden @min-[480px]:block" />
                        </SelectTrigger>
                        <SelectContent data-canvas-no-zoom position="popper" side={popoverSide} align="start" sideOffset={6} className="z-[1200] min-w-32 p-1">
                            {current.supportedReasoningEfforts.map((item) => <SelectItem key={item.reasoningEffort} value={item.reasoningEffort}>{effortLabel(item.reasoningEffort)}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </span>
            </Tooltip>
        </div>
    );
}

// 调用方只在 bridgeEnabled 时才渲染本组件（桥接模式关闭 = 只有画布模型一种引擎，无需切换）
function EngineSwitch({
    engine,
    theme,
    popoverSide,
    onChange,
}: {
    engine: "bridge" | "web";
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    popoverSide: ComposerPopoverSide;
    onChange: (engine: "bridge" | "web") => void;
}) {
    const { t } = useTranslation();
    const palette = getComposerPalette(theme);
    const [open, setOpen] = useState(false);
    const options: Array<{ key: "bridge" | "web"; title: string; description: string; icon: ReactNode }> = [
        { key: "web", title: t("agent.composer.engine.web"), description: t("agent.composer.engine.webDescription"), icon: <Sparkles className="size-4" /> },
        { key: "bridge", title: t("agent.composer.engine.bridge"), description: t("agent.composer.engine.bridgeDescription"), icon: <Bot className="size-4" /> },
    ];
    const current = options.find((item) => item.key === engine) || options[0];
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <Tooltip title={current.title} placement="top" open={open ? false : undefined}>
                <PopoverTrigger asChild>
                    <button
                        type="button"
                        className={cn(COMPOSER_TRIGGER_CLASS, "w-9 shrink-0 px-0")}
                        style={{ color: theme.node.muted, fontSize: 13.5, lineHeight: 1 }}
                        aria-label={t("agent.composer.engine.select", { engine: current.title })}
                    >
                        {current.icon}
                    </button>
                </PopoverTrigger>
            </Tooltip>
            <PopoverContent
                side={popoverSide}
                align="start"
                sideOffset={6}
                className="w-[272px] p-1.5"
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="space-y-0.5">
                    {options.map((item) => (
                        <OptionCardRow
                            key={item.key}
                            icon={item.icon}
                            title={item.title}
                            description={item.description}
                            selected={engine === item.key}
                            palette={palette}
                            onClick={() => {
                                onChange(item.key);
                                setOpen(false);
                            }}
                        />
                    ))}
                </div>
            </PopoverContent>
        </Popover>
    );
}

/** 模型配置：三类模型各自可直接指定；下拉默认值即管理员配置的默认模型，不改则跟随默认。 */
export type AgentModelConfig = {
    webModel: string;
    imageModel: string;
    videoModel: string;
    textModels: WebAgentModelOption[];
    imageModels: WebAgentModelOption[];
    videoModels: WebAgentModelOption[];
    defaultLabels: { text: string; image: string; video: string };
    onChange: (patch: Partial<Pick<AgentModelConfig, "webModel" | "imageModel" | "videoModel">>) => void;
};

/**
 * 行内右侧文字。已自定义 → 该条目的显示名：优先取下拉里同一条目的 label，
 * 取不到（渠道已删、被管理员隐藏、老数据）就剥掉 `渠道id::` 路由前缀，绝不把内部渠道 id 给用户看；
 * 未自定义 → 跟随管理员配的默认模型。
 */
function rowModelLabel(value: string, options: WebAgentModelOption[], fallback: string) {
    if (!value) return fallback;
    return options.find((option) => option.value === value)?.label || modelOptionName(value);
}

/** 触发器紧凑展示只留模型名：剥掉尾部「（渠道名）」/(渠道名) 后缀，完整名留给 title 与列表。 */
function shortModelName(label: string) {
    return baseModelName(label).replace(/\s*\([^()]*\)\s*$/, "").trim() || label;
}

function ModelConfigMenu({
    theme,
    disabled,
    popoverSide,
    config,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    disabled?: boolean;
    popoverSide: ComposerPopoverSide;
    config: AgentModelConfig;
}) {
    const { t } = useTranslation();
    const palette = getComposerPalette(theme);
    const [open, setOpen] = useState(false);
    const [activeCategory, setActiveCategory] = useState<"text" | "image" | "video">("text");
    const health = useSyncExternalStore(subscribeModelHealth, getModelHealthSnapshot, getModelHealthSnapshot);
    const healthByChannel = useSyncExternalStore(subscribeModelHealth, getModelHealthByChannelSnapshot, getModelHealthByChannelSnapshot);

    useEffect(() => {
        if (open) refreshModelHealth();
    }, [open]);

    const rows: Array<{
        key: "text" | "image" | "video";
        label: string;
        icon: ReactNode;
        custom: string;
        shown: string;
        fallback: string;
        options: WebAgentModelOption[];
        onPick: (value: string) => void;
    }> = [
        {
            key: "text",
            label: t("agent.composer.modelText"),
            icon: <MessagesSquare className="size-3.5" />,
            custom: config.webModel || "",
            shown: rowModelLabel(config.webModel || "", config.textModels, config.defaultLabels.text),
            fallback: config.defaultLabels.text,
            options: config.textModels,
            onPick: (value) => config.onChange({ webModel: value }),
        },
        {
            key: "image",
            label: t("agent.composer.modelImage"),
            icon: <ImageIcon className="size-3.5" />,
            custom: config.imageModel || "",
            shown: rowModelLabel(config.imageModel || "", config.imageModels, config.defaultLabels.image),
            fallback: config.defaultLabels.image,
            options: config.imageModels,
            onPick: (value) => config.onChange({ imageModel: value }),
        },
        {
            key: "video",
            label: t("agent.composer.modelVideo"),
            icon: <VideoIcon className="size-3.5" />,
            custom: config.videoModel || "",
            shown: rowModelLabel(config.videoModel || "", config.videoModels, config.defaultLabels.video),
            fallback: config.defaultLabels.video,
            options: config.videoModels,
            onPick: (value) => config.onChange({ videoModel: value }),
        },
    ];

    const currentRow = rows.find((row) => row.key === activeCategory) || rows[0];
    const textRow = rows[0];
    const customizedCount = rows.filter((row) => Boolean(row.custom)).length;
    const compactTextLabel = shortModelName(textRow.shown);
    const triggerModelValue = config.webModel || textRow.shown;

    // 避免默认模型与下方候选列表同名重复出现：若列表中存在同标签可用条目，归并到顶部默认行展示
    const defaultMatchedOption = currentRow.options.find(
        (option) => !option.disabled && option.label === currentRow.fallback,
    );
    const isDefaultSelected = !currentRow.custom || (defaultMatchedOption != null && currentRow.custom === defaultMatchedOption.value);
    const catalogOptions = defaultMatchedOption
        ? currentRow.options.filter((option) => option.value !== defaultMatchedOption.value)
        : currentRow.options;

    const tabItems: SlidingTabItem<"text" | "image" | "video">[] = rows.map((row) => ({
        key: row.key,
        icon: row.icon,
        label: row.label,
    }));

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <Tooltip title={`${t("agent.composer.modelConfig")} · ${textRow.shown}`} placement="top" open={open ? false : undefined}>
                <PopoverTrigger asChild>
                    <button
                        type="button"
                        disabled={disabled}
                        className={cn(COMPOSER_TRIGGER_CLASS, "min-w-0 max-w-[260px] shrink gap-1.5 px-2.5")}
                        style={{ color: theme.node.muted, fontSize: 13.5, lineHeight: 1 }}
                        aria-label={t("agent.composer.modelConfig")}
                    >
                        <span className="inline-flex shrink-0 [&_img]:grayscale [&_img]:opacity-65">
                            <ModelIcon model={triggerModelValue} />
                        </span>
                        <span className="min-w-0 truncate">{compactTextLabel}</span>
                        <DirectionalChevron side={popoverSide} />
                    </button>
                </PopoverTrigger>
            </Tooltip>
            <PopoverContent
                side={popoverSide}
                align="start"
                sideOffset={6}
                style={{ maxHeight: "min(440px, calc(var(--radix-popover-content-available-height) - 12px))" }}
                className="flex w-[388px] max-w-[calc(100vw-24px)] flex-col p-2"
                onMouseDown={(event) => event.stopPropagation()}
            >
                <SlidingTabs
                    size="sm"
                    fullWidth
                    items={tabItems}
                    value={activeCategory}
                    onChange={setActiveCategory}
                    className="shrink-0"
                />
                <div className="thin-scrollbar mt-1.5 min-h-0 flex-1 overflow-y-auto pr-0.5">
                    <ModelOptionRow
                        modelValue={defaultMatchedOption?.value || currentRow.fallback}
                        label={currentRow.fallback}
                        badge={t("agent.composer.modelDefaultBadge")}
                        selected={isDefaultSelected}
                        showHealth
                        healthEntry={health ? resolveOptionModelHealth(health, healthByChannel, modelOptionName(defaultMatchedOption?.value || currentRow.fallback), {
                            allowModelFallback: catalogOptions.filter((opt) => modelHealthKey(modelOptionName(opt.value || opt.label)) === modelHealthKey(modelOptionName(defaultMatchedOption?.value || currentRow.fallback))).length <= 1,
                        }) : undefined}
                        palette={palette}
                        onClick={() => currentRow.onPick("")}
                    />
                    {catalogOptions.length > 0 ? (
                        <div className="mx-1 my-1 h-px" style={{ backgroundColor: palette.divider }} />
                    ) : null}
                    <div className="space-y-0.5">
                        {catalogOptions.map((option) => (
                            <ModelOptionRow
                                key={option.value}
                                modelValue={option.value || option.label}
                                label={option.label}
                                disabled={option.disabled}
                                selected={Boolean(currentRow.custom) && currentRow.custom === option.value}
                                showHealth
                                healthEntry={health ? resolveOptionModelHealth(health, healthByChannel, modelOptionName(option.value || option.label), {
                                    allowModelFallback: catalogOptions.filter((item) => modelHealthKey(modelOptionName(item.value || item.label)) === modelHealthKey(modelOptionName(option.value || option.label))).length <= 1,
                                }) : undefined}
                                palette={palette}
                                onClick={() => currentRow.onPick(option.value)}
                            />
                        ))}
                    </div>
                </div>
                {customizedCount > 0 ? (
                    <div className="shrink-0">
                        <div className="my-1.5 h-px" style={{ backgroundColor: palette.divider }} />
                        <button
                            type="button"
                            className="flex h-7 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[6px] px-2 font-medium transition-colors hover:bg-black/[0.045] dark:hover:bg-white/[0.07]"
                            style={{ color: palette.muted, fontSize: 12, lineHeight: 1 }}
                            onClick={() => config.onChange({ webModel: "", imageModel: "", videoModel: "" })}
                        >
                            <RotateCcw className="size-3" />
                            <span>{t("agent.composer.modelReset")}</span>
                        </button>
                    </div>
                ) : null}
            </PopoverContent>
        </Popover>
    );
}

function ModelOptionRow({
    modelValue,
    label,
    badge,
    selected,
    disabled,
    showHealth,
    healthEntry,
    palette,
    onClick,
}: {
    modelValue: string;
    label: string;
    badge?: string;
    selected: boolean;
    disabled?: boolean;
    showHealth?: boolean;
    healthEntry?: ModelHealthEntry;
    palette: ReturnType<typeof getComposerPalette>;
    onClick: () => void;
}) {
    const { t } = useTranslation();
    const { name, channel } = splitModelDisplayLabel(label);
    return (
        <button
            type="button"
            disabled={disabled}
            className={cn(
                "flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-left transition-colors outline-none disabled:cursor-not-allowed disabled:opacity-45",
                !selected && "hover:bg-black/[0.04] dark:hover:bg-white/[0.065]",
            )}
            style={{
                backgroundColor: selected ? palette.activeSurface : undefined,
                color: palette.text,
                fontSize: 13,
                lineHeight: 1.2,
            }}
            onClick={onClick}
            title={label}
        >
            <ModelIcon model={modelValue} className={cn("size-4 shrink-0", disabled && "opacity-50")} />
            <span
                className={cn("min-w-0 flex-1 truncate", selected ? "font-medium" : "font-normal")}
                style={{ fontSize: 13, lineHeight: 1.25 }}
            >
                {name}
            </span>
            {channel && !disabled ? (
                <span className="max-w-[68px] shrink-0 truncate" style={{ color: palette.faint, fontSize: 11, lineHeight: 1 }}>
                    {channel}
                </span>
            ) : null}
            {disabled ? (
                <span
                    className="shrink-0 rounded-[5px] px-1.5 py-[3px] font-medium"
                    style={{ backgroundColor: palette.badgeBg, color: palette.muted, fontSize: 10.5, lineHeight: 1 }}
                    title={t("agent.composer.webModelUnsupported")}
                >
                    {t("agent.composer.unsupportedShort")}
                </span>
            ) : badge ? (
                <span
                    className="shrink-0 rounded-[5px] px-1.5 py-[3px] font-medium"
                    style={{ backgroundColor: palette.badgeBg, color: palette.muted, fontSize: 10.5, lineHeight: 1 }}
                >
                    {badge}
                </span>
            ) : null}
            {showHealth && !disabled ? (
                <ModelHealthBadge entry={healthEntry} />
            ) : selected ? (
                <Check className="size-3.5 shrink-0" style={{ color: palette.text }} />
            ) : null}
        </button>
    );
}

/** 底栏「技能」选择弹层（web 引擎专属）：方案 A 左类右列双栏紧凑清单，选中后以顶部独立胶囊挂载。 */
function SkillPackMenu({
    theme,
    disabled,
    popoverSide,
    open,
    onOpenChange,
    skills,
    recentSkillNames,
    activeSkillName,
    onToggleSkill,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    disabled?: boolean;
    popoverSide: ComposerPopoverSide;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    skills: SkillRecord[];
    recentSkillNames: string[];
    activeSkillName: string | null;
    onToggleSkill: (skill: SkillRecord) => void;
}) {
    const { t, i18n } = useTranslation();
    const isEn = i18n.language === "en-US";
    const palette = getComposerPalette(theme);
    const [cat, setCat] = useState<string>("all");
    const [keyword, setKeyword] = useState("");
    const [focusIdx, setFocusIdx] = useState(0);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const activeSkillRowRef = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
        if (!open) {
            setKeyword("");
            setFocusIdx(0);
            return;
        }
        const timer = window.setTimeout(() => searchInputRef.current?.focus(), 30);
        return () => window.clearTimeout(timer);
    }, [open]);

    const categories = useMemo(
        () => [
            { key: "all", label: isEn ? "All" : "全部" },
            { key: "portrait", label: isEn ? "Portrait" : "人像" },
            { key: "poster", label: isEn ? "Poster" : "海报" },
            { key: "product", label: isEn ? "Product" : "产品" },
            { key: "workflow", label: isEn ? "Flow" : "分镜" },
            { key: "aesthetic", label: isEn ? "Style" : "美学" },
            { key: "custom", label: isEn ? "Mine" : "自建" },
        ],
        [isEn],
    );

    const categoryCounts = useMemo(() => {
        const counts: Record<string, number> = { all: skills.length, custom: 0 };
        for (const skill of skills) {
            if (!skill.builtin) counts.custom = (counts.custom || 0) + 1;
            if (skill.category) counts[skill.category] = (counts[skill.category] || 0) + 1;
        }
        return counts;
    }, [skills]);

    const filtered = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        return skills.filter((skill) => {
            if (cat === "custom") {
                if (skill.builtin) return false;
            } else if (cat !== "all" && skill.category !== cat) {
                return false;
            }
            if (!kw) return true;
            return [skill.name, skill.description || "", skill.content].some((field) => field.toLowerCase().includes(kw));
        });
    }, [cat, keyword, skills]);

    // 「全部」无搜索词时置顶「最近使用」分组，且下方全部列表中去重，键盘上下键与视觉顺序 1:1 对齐
    const showRecentSection = cat === "all" && !keyword.trim();
    const { recentSkills, restSkills, orderedSkills } = useMemo(() => {
        if (!showRecentSection || !recentSkillNames.length) {
            return { recentSkills: [] as SkillRecord[], restSkills: filtered, orderedSkills: filtered };
        }
        const byName = new Map(filtered.map((item) => [item.name, item]));
        const recent: SkillRecord[] = [];
        const recentSet = new Set<string>();
        for (const name of recentSkillNames) {
            const hit = byName.get(name);
            if (hit && !recentSet.has(hit.name)) {
                recent.push(hit);
                recentSet.add(hit.name);
            }
        }
        if (!recent.length) {
            return { recentSkills: [] as SkillRecord[], restSkills: filtered, orderedSkills: filtered };
        }
        const rest = filtered.filter((item) => !recentSet.has(item.name));
        return { recentSkills: recent, restSkills: rest, orderedSkills: [...recent, ...rest] };
    }, [filtered, recentSkillNames, showRecentSection]);

    const globalMatchesCount = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        if (!kw || cat === "all") return 0;
        return skills.filter((skill) =>
            [skill.name, skill.description || "", skill.content].some((field) => field.toLowerCase().includes(kw)),
        ).length;
    }, [cat, keyword, skills]);

    useEffect(() => {
        setFocusIdx(0);
    }, [cat, keyword]);

    useEffect(() => {
        if (open) activeSkillRowRef.current?.scrollIntoView({ block: "nearest" });
    }, [focusIdx, open]);

    const safeFocusIdx = orderedSkills.length ? Math.min(focusIdx, orderedSkills.length - 1) : -1;

    const renderSkillRow = (skill: SkillRecord, index: number) => {
        const selected = activeSkillName === skill.name;
        const keyboardFocused = index === safeFocusIdx && Boolean(keyword.trim() || focusIdx > 0);
        const desc = skill.description || t("agent.skillPack.fallbackLabel", { count: skill.content.length });
        return (
            <button
                key={skill.name}
                ref={index === safeFocusIdx ? activeSkillRowRef : undefined}
                type="button"
                title={`${skill.name} · ${desc}`}
                className={cn(
                    "flex w-full cursor-pointer items-center gap-2.5 rounded-[7px] px-2 py-1.5 text-left transition-colors outline-none",
                    !selected && !keyboardFocused && "hover:bg-black/[0.045] dark:hover:bg-white/[0.065]",
                )}
                style={{
                    backgroundColor: selected
                        ? palette.activeSurface
                        : keyboardFocused
                          ? palette.surfaceHover
                          : undefined,
                    color: palette.text,
                    fontSize: 12.5,
                    lineHeight: 1.25,
                }}
                onMouseEnter={() => setFocusIdx(index)}
                onClick={() => {
                    onToggleSkill(skill);
                    onOpenChange(false);
                }}
            >
                {skill.coverUrl ? (
                    <img
                        src={skill.coverUrl}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="size-7 shrink-0 rounded-[6px] object-cover"
                    />
                ) : (
                    <span
                        className="grid size-7 shrink-0 place-items-center rounded-[6px]"
                        style={{ backgroundColor: palette.surfaceHover, color: palette.muted }}
                    >
                        <WandSparkles className="size-3.5" />
                    </span>
                )}
                <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium" style={{ fontSize: 12.5, lineHeight: 1.3 }}>
                        {skill.name}
                    </span>
                    <span
                        className="mt-0.5 block truncate"
                        style={{ color: palette.muted, fontSize: 11, lineHeight: 1.3 }}
                    >
                        {desc}
                    </span>
                </span>
                {selected ? (
                    <Check className="size-3.5 shrink-0" style={{ color: palette.text }} />
                ) : null}
            </button>
        );
    };

    return (
        <Popover open={open} onOpenChange={onOpenChange}>
            <Tooltip title={t("agent.composer.insertSkill")} placement="top" open={open ? false : undefined}>
                <PopoverTrigger asChild>
                    <button
                        type="button"
                        disabled={disabled}
                        className={cn(COMPOSER_TRIGGER_CLASS, "w-9 shrink-0 px-0")}
                        style={{ color: activeSkillName ? palette.text : theme.node.muted, fontSize: 13.5, lineHeight: 1 }}
                        aria-label={t("agent.composer.insertSkill")}
                    >
                        <WandSparkles className="size-4 shrink-0" />
                    </button>
                </PopoverTrigger>
            </Tooltip>
            <PopoverContent
                side={popoverSide}
                align="start"
                sideOffset={6}
                style={{
                    height: "min(336px, calc(var(--radix-popover-content-available-height) - 12px))",
                }}
                className="flex w-[384px] max-w-[calc(100vw-24px)] overflow-hidden p-0"
                onMouseDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                    if (!orderedSkills.length) return;
                    if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setFocusIdx((idx) => (idx + 1) % orderedSkills.length);
                    } else if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setFocusIdx((idx) => (idx - 1 + orderedSkills.length) % orderedSkills.length);
                    } else if (event.key === "Enter" && safeFocusIdx >= 0) {
                        event.preventDefault();
                        onToggleSkill(orderedSkills[safeFocusIdx]);
                        onOpenChange(false);
                    }
                }}
            >
                {/* 左侧极窄竖排分类栏（显式内联字号/行高，防止 antd/dist/reset.css 覆盖） */}
                <div
                    className="thin-scrollbar flex w-[84px] shrink-0 flex-col gap-0.5 overflow-y-auto p-1.5"
                    style={{ backgroundColor: palette.railBg, borderRight: `1px solid ${palette.divider}` }}
                >
                    {categories.map((item) => {
                        const active = cat === item.key;
                        const count = categoryCounts[item.key] ?? 0;
                        return (
                            <button
                                key={item.key}
                                type="button"
                                onClick={() => setCat(item.key)}
                                className={cn(
                                    "flex h-7 w-full shrink-0 cursor-pointer items-center justify-between gap-1 rounded-[6px] px-2 text-left transition-colors outline-none",
                                    !active && "hover:bg-black/[0.04] dark:hover:bg-white/[0.055]",
                                )}
                                style={{
                                    backgroundColor: active ? palette.activeSurface : undefined,
                                    color: active ? palette.text : palette.muted,
                                    fontWeight: active ? 600 : 400,
                                    fontSize: 12,
                                    lineHeight: 1,
                                }}
                            >
                                <span className="truncate">{item.label}</span>
                                <span className="shrink-0 tabular-nums opacity-45" style={{ fontSize: 11, lineHeight: 1 }}>{count}</span>
                            </button>
                        );
                    })}
                </div>
                {/* 右侧：无框紧凑短搜索 + 高密度单列清单 */}
                <div className="flex min-w-0 flex-1 flex-col">
                    <div
                        className="flex h-9 shrink-0 items-center gap-2 px-2.5"
                        style={{ borderBottom: `1px solid ${palette.divider}` }}
                    >
                        <Search className="size-3.5 shrink-0" style={{ color: palette.faint }} />
                        <input
                            ref={searchInputRef}
                            type="text"
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value)}
                            placeholder={isEn ? "Filter skills..." : "筛选技能…"}
                            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-neutral-400 dark:placeholder:text-neutral-500"
                            style={{ color: palette.text, fontSize: 12.5, lineHeight: 1.25 }}
                        />
                        {keyword ? (
                            <button
                                type="button"
                                onClick={() => {
                                    setKeyword("");
                                    searchInputRef.current?.focus();
                                }}
                                aria-label="Clear"
                                className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full opacity-60 transition hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/15"
                                style={{ color: palette.text, fontSize: 12, lineHeight: 1 }}
                            >
                                <X className="size-2.5" />
                            </button>
                        ) : null}
                    </div>
                    <div className="thin-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
                        {orderedSkills.length ? (
                            recentSkills.length > 0 ? (
                                <>
                                    <div
                                        className="px-2 pb-0.5 pt-0.5 font-medium"
                                        style={{ color: palette.faint, fontSize: 11, lineHeight: 1.2 }}
                                    >
                                        {isEn ? "Recent" : "最近使用"}
                                    </div>
                                    {recentSkills.map((skill, idx) => renderSkillRow(skill, idx))}
                                    {restSkills.length > 0 ? (
                                        <>
                                            <div className="mx-1.5 my-1.5 h-px" style={{ backgroundColor: palette.divider }} />
                                            <div
                                                className="px-2 pb-0.5 font-medium"
                                                style={{ color: palette.faint, fontSize: 11, lineHeight: 1.2 }}
                                            >
                                                {isEn ? "All" : "全部"}
                                            </div>
                                            {restSkills.map((skill, idx) => renderSkillRow(skill, recentSkills.length + idx))}
                                        </>
                                    ) : null}
                                </>
                            ) : (
                                orderedSkills.map((skill, idx) => renderSkillRow(skill, idx))
                            )
                        ) : (
                            <div className="flex flex-col items-center justify-center gap-2 px-3 py-10 text-center" style={{ color: palette.muted, fontSize: 12, lineHeight: 1.4 }}>
                                <span>{keyword ? (isEn ? "No matching skills" : "当前分类下无匹配技能") : t("agent.skillPack.empty")}</span>
                                {globalMatchesCount > 0 ? (
                                    <button
                                        type="button"
                                        onClick={() => setCat("all")}
                                        className="cursor-pointer rounded-[6px] px-2.5 py-1.5 font-medium transition-colors"
                                        style={{ backgroundColor: palette.surfaceHover, color: palette.text, fontSize: 11.5, lineHeight: 1 }}
                                    >
                                        {isEn ? `View ${globalMatchesCount} in All` : `在「全部」中查看 ${globalMatchesCount} 项`}
                                    </button>
                                ) : null}
                            </div>
                        )}
                    </div>
                </div>
            </PopoverContent>
        </Popover>
    );
}

function PermissionModeMenu({
    permissionMode,
    theme,
    popoverSide,
    onChange,
}: {
    permissionMode: AgentPermissionMode;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    popoverSide: ComposerPopoverSide;
    onChange: (permissionMode: AgentPermissionMode) => void;
}) {
    const { t } = useTranslation();
    const palette = getComposerPalette(theme);
    const permissionOptions: Array<{
        key: AgentPermissionMode;
        title: string;
        shortTitle: string;
        description: string;
        icon: ReactNode;
        accent?: "warn";
    }> = [
        {
            key: "automatic",
            title: t("agent.composer.permission.automatic"),
            shortTitle: t("agent.composer.permission.automatic"),
            description: t("agent.composer.permission.automaticDescription"),
            icon: <ShieldCheck className="size-4" />,
        },
        {
            key: "full",
            title: t("agent.composer.permission.full"),
            shortTitle: t("agent.composer.permission.fullShort"),
            description: t("agent.composer.permission.fullDescription"),
            icon: <ShieldOff className="size-4" />,
            accent: "warn",
        },
    ];
    const current = permissionOptions.find((item) => item.key === permissionMode) || permissionOptions[0];
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <Tooltip title={current.shortTitle} placement="top" open={open ? false : undefined}>
                <PopoverTrigger asChild>
                    <button
                        type="button"
                        className={cn(COMPOSER_TRIGGER_CLASS, "w-9 shrink-0 px-0")}
                        style={{ color: permissionMode === "full" ? "#ea580c" : theme.node.muted, fontSize: 13.5, lineHeight: 1 }}
                        aria-label={t("agent.composer.selectPermission", { mode: current.title })}
                    >
                        {current.icon}
                    </button>
                </PopoverTrigger>
            </Tooltip>
            <PopoverContent
                side={popoverSide}
                align="start"
                sideOffset={6}
                className="w-[272px] p-1.5"
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="space-y-0.5">
                    {permissionOptions.map((item) => (
                        <OptionCardRow
                            key={item.key}
                            icon={item.icon}
                            title={item.title}
                            description={item.description}
                            selected={permissionMode === item.key}
                            accent={item.accent}
                            palette={palette}
                            onClick={() => {
                                onChange(item.key);
                                setOpen(false);
                            }}
                        />
                    ))}
                </div>
            </PopoverContent>
        </Popover>
    );
}

function ToolConfirmationMenu({
    confirmTools,
    theme,
    popoverSide,
    onChange,
}: {
    confirmTools: boolean;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    popoverSide: ComposerPopoverSide;
    onChange: (confirmTools: boolean) => void;
}) {
    const { t } = useTranslation();
    const palette = getComposerPalette(theme);
    const [open, setOpen] = useState(false);
    const mode = t(confirmTools ? "agent.composer.tools.manual" : "agent.composer.tools.automatic");
    const items = [
        {
            key: "manual",
            icon: <Hand className="size-4" />,
            title: t("agent.composer.tools.manual"),
            description: t("agent.composer.tools.manualDescription"),
            selected: confirmTools,
            value: true,
        },
        {
            key: "automatic",
            icon: <RefreshCw className="size-4" />,
            title: t("agent.composer.tools.automatic"),
            description: t("agent.composer.tools.automaticDescription"),
            selected: !confirmTools,
            value: false,
        },
    ];
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <Tooltip title={mode} placement="top" open={open ? false : undefined}>
                <PopoverTrigger asChild>
                    <button
                        type="button"
                        className={cn(COMPOSER_TRIGGER_CLASS, "w-9 shrink-0 px-0")}
                        style={{ color: theme.node.muted, fontSize: 13.5, lineHeight: 1 }}
                        aria-label={t("agent.composer.tools.select", { mode })}
                    >
                        {confirmTools ? <Hand className="size-4" /> : <RefreshCw className="size-4" />}
                    </button>
                </PopoverTrigger>
            </Tooltip>
            <PopoverContent
                side={popoverSide}
                align="start"
                sideOffset={6}
                className="w-[272px] p-1.5"
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="space-y-0.5">
                    {items.map((item) => (
                        <OptionCardRow
                            key={item.key}
                            icon={item.icon}
                            title={item.title}
                            description={item.description}
                            selected={item.selected}
                            palette={palette}
                            onClick={() => {
                                onChange(item.value);
                                setOpen(false);
                            }}
                        />
                    ))}
                </div>
            </PopoverContent>
        </Popover>
    );
}

function OptionCardRow({
    icon,
    title,
    description,
    selected,
    accent,
    palette,
    onClick,
}: {
    icon: ReactNode;
    title: string;
    description: string;
    selected: boolean;
    accent?: "warn";
    palette: ReturnType<typeof getComposerPalette>;
    onClick: () => void;
}) {
    const isWarn = accent === "warn";
    return (
        <button
            type="button"
            className={cn(
                "flex w-full cursor-pointer items-start gap-2.5 rounded-[7px] px-2 py-1.5 text-left transition-colors outline-none",
                !selected && "hover:bg-black/[0.04] dark:hover:bg-white/[0.065]",
            )}
            style={{
                backgroundColor: selected ? palette.activeSurface : undefined,
                color: palette.text,
                fontSize: 12.5,
                lineHeight: 1.3,
            }}
            onClick={onClick}
        >
            <span
                className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-[7px]"
                style={{
                    backgroundColor: isWarn ? "rgba(234, 88, 12, 0.12)" : palette.surfaceHover,
                    color: isWarn ? "#ea580c" : palette.text,
                }}
            >
                {icon}
            </span>
            <span className="min-w-0 flex-1">
                <span className="block font-medium" style={{ color: isWarn && selected ? "#ea580c" : palette.text, fontSize: 12.5, lineHeight: 1.3 }}>
                    {title}
                </span>
                <span className="mt-0.5 block" style={{ color: palette.muted, fontSize: 11, lineHeight: 1.35 }}>
                    {description}
                </span>
            </span>
            {selected ? (
                <Check className="mt-1 size-3.5 shrink-0" style={{ color: isWarn ? "#ea580c" : palette.text }} />
            ) : null}
        </button>
    );
}
