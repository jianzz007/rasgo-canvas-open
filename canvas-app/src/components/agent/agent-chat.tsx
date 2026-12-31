import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Tooltip } from "antd";
import { motion, useSpring, useTransform } from "motion/react";
import { ChevronDown, Film, Gauge, Lightbulb, Pencil } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { summarizeCanvasAgentOps } from "@/lib/canvas/canvas-agent-ops";
import { extractVideoConfirmParams, extractVideoConfirmRefCounts, type VideoConfirmOverrides, type VideoConfirmRefCounts } from "@/lib/agent/media-aspect-inherit";
import { appendProposalPrefsToPrompt, resolveProposalMediaType, type ProposalExecutionPrefs } from "@/lib/agent/proposal-recovery";
import { grokPreviewDurationOptions, isGrokImagineVideoModel, isGrokPreviewVideoModel } from "@/lib/grok-video";
import { isSeedanceFastModel, isSeedanceVideoConfig, seedanceDurationOptions, seedanceRatioOptions, seedanceResolutionOptions } from "@/lib/seedance-video";
import { isVendorCH3VideoModel, VENDORC_H3_LIMITS } from "@/lib/video/vendorC-h3-video";
import {
    getVendorAModelSpec,
    isVendorASpecVideoModel,
    vendorADurationFor,
    vendorARatioFor,
} from "@/lib/video/vendorA-video";
import {
    vendorBDurationFor,
    vendorBRatioFor,
    getVendorBModelSpec,
    isVendorBSpecVideoModel,
} from "@/lib/video/vendorB-video";
import { findCustomImageModelSpec, formatImageResolutionLabel } from "@/lib/image/image-model-spec";
import {
    findCustomVideoModelSpec,
    specDurationFor,
    specRatioFor,
    specResolutionFor,
} from "@/lib/video/video-model-spec";
import { resolvedVideoDurationSeconds } from "@/lib/video/video-model-defaults";
import { normalizeVideoResolutionValue } from "@/components/video-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import {
    SettingsAspectTile,
    SettingsNumberBox,
    SettingsOptionTile,
    SettingsSection,
    SettingsSegmented,
    useSettingsPalette,
} from "@/components/settings-panel-primitives";
import { useAgentStore, type AgentChatItem, type AgentPendingApproval, type AgentPendingToolCall, type AgentTokenUsage } from "@/stores/use-agent-store";
import { isLocalComfyVideo, modelOptionLabel, modelOptionName, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useUserStore } from "@/stores/use-user-store";
import { AgentApprovalCard, AgentChatMessage, AgentCommandGroup, AgentPendingToolCard, AgentToolCard, AgentWorkingMessage } from "./agent-chat-message";
import { agentMessageToChatMessage, currentPlanMessage, isPlanMessage, latestPlanMessage, toolCallDetail, toolName, workingActivity } from "./agent-event-formatters";
import { AgentScrollToBottom } from "./agent-scroll-to-bottom";
import { estimateVideoPoints, fetchPriceRulesCached, videoEstimateFormulaLines, type PriceRule } from "@/services/api/credits";

const SCROLL_BOTTOM_THRESHOLD = 48;
// 注意：这里曾用 content-visibility:auto + contain-intrinsic-size:0 80px 做「历史消息懒渲染」，
// 但对高度差异极大的消息体（Think 区块 / Streamdown 表格 / 图片附件）尺寸估算严重失真，
// 会导致相邻消息在布局中互相叠压（用户消息被助手气泡盖住、看起来「没显示」）。
// 侧栏消息量可控且已由 memo + ResizeObserver 承担性能，故取消该优化。
const historyMessageStyle = undefined;

export function AgentChatTimeline({
    theme,
    pendingTool,
    pendingApprovals,
    sending,
    waiting,
    onRejectTool,
    onApproveTool,
    onApprovalDecision,
    alwaysAllowAvailable,
    budgetPrompt,
    onBudgetContinue,
    onBudgetWrapup,
    onRetryTurn,
    onCiteToCanvas,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    pendingTool: AgentPendingToolCall | null;
    pendingApprovals: AgentPendingApproval[];
    sending: boolean;
    waiting: boolean;
    onRejectTool: () => void;
    onApproveTool: (options?: { alwaysAllow?: boolean; videoOverrides?: VideoConfirmOverrides }) => void;
    onApprovalDecision: (approval: AgentPendingApproval, decision: "accept" | "acceptForSession" | "decline") => void;
    /** ⑤ 本会话总是允许（web 模式 request/automatic 档）：显示在待确认卡片底部。 */
    alwaysAllowAvailable?: boolean;
    /** ⑦ 工具额度双闸触顶询问：非 null 时弹「继续跑 / 收尾总结」卡片。 */
    budgetPrompt?: { rounds: number; contextChars: number; kind: "rounds" | "context" } | null;
    onBudgetContinue?: () => void;
    onBudgetWrapup?: () => void;
    /** ① hover 工具条：用该条 user 原文重发（最简重试语义）。 */
    onRetryTurn?: (item: AgentChatItem) => void;
    /** ① hover 工具条：把该条消息的画布引用/产物附件重新挂到输入框。 */
    onCiteToCanvas?: (item: AgentChatItem) => void;
}) {
    const { t } = useTranslation();
    const messages = useAgentStore((state) => state.messages);
    const bootstrapStatus = useAgentStore((state) => state.bootstrapStatus);
    const mcpStartupStatuses = useAgentStore((state) => state.mcpStartupStatuses);
    const timeline = useMemo(() => groupTimelineMessages(messages), [messages]);
    const listRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const followMessagesRef = useRef(true);
    const lastScrollTopRef = useRef(0);
    const [showScrollToBottom, setShowScrollToBottom] = useState(false);
    // 左缘轮次导航（对标 ZCode）：一列细横条 = 各轮用户提问，悬停出简介卡，点击跳转该轮。
    const wrapRef = useRef<HTMLDivElement>(null);
    const peekRef = useRef<HTMLDivElement>(null);
    const peekTimerRef = useRef(0);
    const [activeTurnId, setActiveTurnId] = useState("");
    const [peek, setPeek] = useState<{ turnId: string; top: number } | null>(null);
    const streaming = messages.some((message) => message.streamId);
    const showBootstrap = Boolean(bootstrapStatus && !messages.some((message) => message.role === "user" || message.role === "assistant"));
    const working = showBootstrap ? bootstrapStatus! : workingActivity(messages.at(-1));
    // 每条 user 消息 = 一轮；简介卡摘录取该轮后面第一条非空助手正文（plan/工具卡不算）。
    const turns = useMemo(() => {
        const list: { id: string; q: string; a: string }[] = [];
        messages.forEach((item) => {
            if (item.role === "user") list.push({ id: item.id, q: item.text || (item.attachments?.length ? t("agent.chat.turnNoText") : ""), a: "" });
            else if (item.role === "assistant" && !isPlanMessage(item) && list.length && !list[list.length - 1].a && item.text) list[list.length - 1].a = item.text;
        });
        return list;
    }, [messages, t]);
    const peekTurn = peek ? turns.find((turn) => turn.id === peek.turnId) : null;
    const peekIndex = peekTurn ? turns.indexOf(peekTurn) : -1;
    const showPeek = useCallback((turnId: string, barElement: HTMLElement) => {
        window.clearTimeout(peekTimerRef.current);
        const wrap = wrapRef.current;
        if (!wrap) return;
        const top = barElement.getBoundingClientRect().top - wrap.getBoundingClientRect().top - 8;
        setPeek({ turnId, top: Math.max(8, top) });
    }, []);
    const schedulePeekHide = useCallback(() => {
        window.clearTimeout(peekTimerRef.current);
        peekTimerRef.current = window.setTimeout(() => setPeek(null), 120);
    }, []);
    const cancelPeekHide = useCallback(() => window.clearTimeout(peekTimerRef.current), []);
    useEffect(() => () => window.clearTimeout(peekTimerRef.current), []);
    // 简介卡按真实高度做下边界收拢（估算高度在内容行数变化时不准）。
    useEffect(() => {
        if (!peek || !peekRef.current || !wrapRef.current) return;
        const maxTop = wrapRef.current.clientHeight - peekRef.current.offsetHeight - 8;
        setPeek((current) => (current && current.top > maxTop ? { ...current, top: Math.max(8, maxTop) } : current));
    }, [peek]);
    const jumpToTurn = useCallback((turnId: string) => {
        const list = listRef.current;
        const el = contentRef.current?.querySelector<HTMLElement>(`[data-agent-turn="${CSS.escape(turnId)}"]`);
        if (!list || !el) return;
        // 主动跳转 = 用户在翻历史，关掉底部跟随（落点接近底部时 updateScrollState 会自动恢复）。
        followMessagesRef.current = false;
        const delta = el.getBoundingClientRect().top - list.getBoundingClientRect().top;
        list.scrollTo({ top: Math.max(0, list.scrollTop + delta - 10), behavior: "smooth" });
        setActiveTurnId(turnId);
        setPeek(null);
    }, []);
    const updateScrollState = useCallback(() => {
        const list = listRef.current;
        if (!list) return;
        const currentTop = list.scrollTop;
        const atBottom = list.scrollHeight - currentTop - list.clientHeight <= SCROLL_BOTTOM_THRESHOLD;
        // 覆盖拖动滚动条与键盘 PageUp/ArrowUp：只要 scrollTop 明确变小且不在底部，即关闭自动跟随，防止被流式抢夺。
        if (!atBottom && currentTop < lastScrollTopRef.current - 2) {
            followMessagesRef.current = false;
        } else if (atBottom) {
            followMessagesRef.current = true;
        }
        lastScrollTopRef.current = currentTop;
        setShowScrollToBottom(!atBottom);
        // 轮次导航高亮跟随：视口顶部 80px 内最近的一轮视为当前轮。
        const content = contentRef.current;
        if (content) {
            const listTop = list.getBoundingClientRect().top;
            let current = "";
            content.querySelectorAll<HTMLElement>("[data-agent-turn]").forEach((el) => {
                if (el.getBoundingClientRect().top - listTop <= 80) current = el.dataset.agentTurn || "";
            });
            setActiveTurnId(current);
        }
    }, []);
    useEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const markUserScroll = (event: WheelEvent) => {
            // 只有向上滚动（查看历史）才关跟随；向下滚视为「追最新内容」，
            // 靠近底部时由 updateScrollState 自动恢复跟随。
            if (event.deltaY < 0) followMessagesRef.current = false;
        };
        // 触摸端难以区分意图（上滑/下滑手歧义大），保持「滚动即暂停，点按钮或滚回底部恢复」。
        const markUserScrollTouch = () => {
            followMessagesRef.current = false;
        };
        list.addEventListener("wheel", markUserScroll, { passive: true });
        list.addEventListener("touchmove", markUserScrollTouch, { passive: true });
        return () => {
            list.removeEventListener("wheel", markUserScroll);
            list.removeEventListener("touchmove", markUserScrollTouch);
        };
    }, []);
    const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
        const list = listRef.current;
        if (!list) return;
        followMessagesRef.current = true;
        list.scrollTo({ top: list.scrollHeight, behavior });
        lastScrollTopRef.current = list.scrollHeight;
        setShowScrollToBottom(false);
    }, []);
    useEffect(() => {
        const frame = requestAnimationFrame(() => (followMessagesRef.current ? scrollToBottom("auto") : updateScrollState()));
        return () => cancelAnimationFrame(frame);
    }, [messages, pendingApprovals, pendingTool, scrollToBottom, updateScrollState, waiting]);
    useEffect(() => {
        const content = contentRef.current;
        if (!content) return;
        let frame = 0;
        const observer = new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => (followMessagesRef.current ? scrollToBottom("auto") : updateScrollState()));
        });
        observer.observe(content);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [scrollToBottom, updateScrollState]);
    return (
        <div ref={wrapRef} className="relative min-h-0 flex-1">
            <div ref={listRef} className="thin-scrollbar h-full select-text overflow-y-auto" onScroll={updateScrollState}>
                <div ref={contentRef} className="space-y-5 pb-4 pl-4 pt-4" style={{ paddingRight: turns.length >= 2 ? 26 : 16 }}>
                    {timeline.map((entry) => entry.type === "commands"
                        ? <AgentCommandGroupRow key={entry.id} items={entry.items} theme={theme} />
                        : entry.type === "tools"
                            ? (
                                // 执行时间线：连续工具卡共享一条左竖线，组内间距收紧——
                                // 表达「这是一轮里的执行序列」而不是 N 张并列卡片。
                                <div key={entry.id} className="ml-1.5 space-y-2 border-l pl-3" style={{ borderColor: theme.node.stroke }}>
                                    {entry.items.map((item) => <AgentChatMessageRow key={item.id} item={item} theme={theme} />)}
                                </div>
                            )
                            : <AgentChatMessageRow key={entry.item.id} item={entry.item} theme={theme} onRetryTurn={onRetryTurn} onCiteToCanvas={onCiteToCanvas} />)}
                    {pendingTool ? (
                        <AgentPendingToolCardHost
                            pendingTool={pendingTool}
                            theme={theme}
                            alwaysAllowAvailable={alwaysAllowAvailable}
                            onRejectTool={onRejectTool}
                            onApproveTool={onApproveTool}
                        />
                    ) : null}
                    {pendingApprovals.map((approval) => <AgentApprovalCard key={approval.requestId} approval={approval} theme={theme} onDecision={(decision) => onApprovalDecision(approval, decision)} />)}
                    {budgetPrompt ? (
                        <div className="min-w-0 rounded-xl border px-3 py-3" style={{ borderColor: "rgba(37,99,235,.32)", background: "rgba(37,99,235,.035)", color: theme.node.text }}>
                            <div className="flex items-start gap-2.5">
                                <Gauge className="mt-0.5 size-4 shrink-0 text-blue-600" />
                                <div className="min-w-0 flex-1">
                                    <div className="text-sm font-medium">{t("agent.message.budgetReached")}</div>
                                    <div className="mt-1 text-xs leading-5" style={{ color: theme.node.muted }}>
                                        {budgetPrompt.kind === "rounds"
                                            ? t("agent.message.budgetRoundsDetail", { rounds: budgetPrompt.rounds })
                                            : t("agent.message.budgetContextDetail", { chars: Math.round(budgetPrompt.contextChars / 1000) })}
                                    </div>
                                </div>
                            </div>
                            <div className="mt-3 flex justify-end gap-2 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                                <Button type="text" className="!h-8" onClick={() => onBudgetWrapup?.()}>{t("agent.message.budgetWrapup")}</Button>
                                <Button type="primary" className="!h-8" onClick={() => onBudgetContinue?.()}>{t("agent.message.budgetContinue")}</Button>
                            </div>
                        </div>
                    ) : null}
                    <AgentProposalCard theme={theme} />
                    {(sending || waiting || showBootstrap) && !streaming && !pendingTool && !pendingApprovals.length ? <AgentWorkingMessage text={working.text} detail={"detail" in working && typeof working.detail === "string" ? working.detail : undefined} status={showBootstrap ? bootstrapStatus?.status : undefined} mcpStatuses={showBootstrap ? Object.entries(mcpStartupStatuses).map(([name, item]) => ({ name, ...item })) : []} activityKey={working.key} theme={theme} /> : null}
                </div>
            </div>
            {turns.length >= 2 ? (
                // 轮次导航轨：细横条轻叠右缘，悬停显清晰态并弹出预览卡，尽量把宽度留给正文与产物图。
                <div role="navigation" aria-label={t("agent.chat.turnRail")} className="absolute inset-y-0 right-1 z-20 flex w-[22px] flex-col opacity-55 transition-opacity hover:opacity-100" onMouseLeave={schedulePeekHide}>
                    <div className="thin-scrollbar my-auto flex max-h-full flex-col items-end gap-[9px] overflow-y-auto py-2 pl-0.5 pr-1">
                        {turns.map((turn, index) => {
                            const hovered = peek?.turnId === turn.id;
                            const active = turn.id === activeTurnId;
                            return (
                                <button
                                    key={turn.id}
                                    type="button"
                                    aria-label={t("agent.chat.turnN", { n: index + 1 })}
                                    className="relative flex h-3.5 w-[18px] shrink-0 items-center justify-end"
                                    onMouseEnter={(event) => showPeek(turn.id, event.currentTarget)}
                                    onFocus={(event) => showPeek(turn.id, event.currentTarget)}
                                    onBlur={schedulePeekHide}
                                    onClick={() => jumpToTurn(turn.id)}
                                >
                                    <span
                                        className="block h-[3px] rounded-full transition-all duration-150"
                                        style={{ width: hovered ? 18 : active ? 14 : 10, background: active || hovered ? theme.node.text : theme.node.stroke }}
                                    />
                                </button>
                            );
                        })}
                    </div>
                </div>
            ) : null}
            {peek && peekTurn ? (
                <div
                    ref={peekRef}
                    role="tooltip"
                    className="absolute z-30 w-[250px] rounded-xl border px-3 py-2.5 text-xs leading-5 shadow-lg"
                    style={{ right: 42, top: peek.top, background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
                    onMouseEnter={cancelPeekHide}
                    onMouseLeave={schedulePeekHide}
                >
                    <div className="text-[11px] tabular-nums" style={{ color: theme.node.muted }}>{t("agent.chat.turnN", { n: peekIndex + 1 })}</div>
                    <div className="mt-1 line-clamp-3">{peekTurn.q || t("agent.chat.turnNoText")}</div>
                    {peekTurn.a ? (
                        <div className="mt-1.5 line-clamp-2 border-t pt-1.5" style={{ borderColor: theme.node.stroke, color: theme.node.muted }}>{peekTurn.a}</div>
                    ) : null}
                </div>
            ) : null}
            {showScrollToBottom ? (
                <AgentScrollToBottom theme={theme} title={t("agent.chat.latestMessages")} onClick={() => scrollToBottom()} />
            ) : null}
        </div>
    );
}

export function AgentTaskProgress({ theme, busy }: { theme: (typeof canvasThemes)[keyof typeof canvasThemes]; busy: boolean }) {
    const { t } = useTranslation();
    const plan = useAgentStore((state) => busy ? currentPlanMessage(state.messages) : latestPlanMessage(state.messages));
    if (!plan) return null;
    return (
        <div className="shrink-0 px-4 pt-2">
            <AgentToolCard key={plan.id} title={plan.title || t("agent.events.progress")} text={plan.text} detail={plan.detail} theme={theme} />
        </div>
    );
}

type ConfirmOption = { value: string; label: string; disabled?: boolean };

type VideoConfirmSpec = {
    modelLabel: string;
    sizeOptions: ConfirmOption[];
    qualityOptions: ConfirmOption[];
    durationOptions: ConfirmOption[];
    /** 时长不是离散档位时（如可灵 V4.5 Preview 10–45 秒整数）用数字输入框。 */
    durationRange?: { min: number; max: number };
    normalizeSize: (raw: string) => string;
    normalizeQuality: (raw: string) => string;
    normalizeDuration: (raw: string) => string;
};

/** 与 video-settings-panel.tsx 同源解析当前视频模型的真实可用参数（画幅 / 清晰度 / 时长）。 */
function resolveVideoConfirmSpec(rawModel: string, config: AiConfig): VideoConfirmSpec {
    const model = modelOptionName(rawModel || config.videoModel || "");
    const modelLabel = modelOptionLabel(config, rawModel || config.videoModel || "") || model || "默认模型";
    const pickNearest = (options: ConfirmOption[], val: string, fallback: string) => {
        if (options.some((o) => o.value === val && !o.disabled)) return val;
        const firstEnabled = options.find((o) => !o.disabled)?.value;
        return firstEnabled || fallback;
    };

    if (isLocalComfyVideo(config, rawModel || config.videoModel || "")) {
        const sizeOptions: ConfirmOption[] = [
            { value: "1280x720", label: "16:9" },
            { value: "720x1280", label: "9:16" },
            { value: "1024x1024", label: "1:1" },
            { value: "1024x768", label: "4:3" },
        ];
        const qualityOptions: ConfirmOption[] = [
            { value: "360", label: "360p" },
            { value: "540", label: "540p" },
            { value: "720", label: "720p" },
        ];
        const durationOptions: ConfirmOption[] = [
            { value: "5", label: "5s" },
            { value: "10", label: "10s" },
            { value: "14", label: "14s" },
        ];
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions,
            normalizeSize: (raw) => {
                if (raw === "9:16") return "720x1280";
                if (raw === "16:9") return "1280x720";
                if (raw === "1:1") return "1024x1024";
                if (raw === "4:3") return "1024x768";
                return pickNearest(sizeOptions, raw, "1280x720");
            },
            normalizeQuality: (raw) => pickNearest(qualityOptions, normalizeVideoResolutionValue(raw), "720"),
            normalizeDuration: (raw) => pickNearest(durationOptions, String(Math.round(Number(raw) || 5)), "5"),
        };
    }

    // 管理员在渠道配置中自定义的 videoSpec（最高优先级，免改代码热生效）。
    const customSpec = findCustomVideoModelSpec(config.channels, rawModel || config.videoModel || model);
    if (customSpec) {
        const sizeOptions: ConfirmOption[] = customSpec.ratios.map((value) => ({
            value,
            label: value === "adaptive" || value === "auto" ? "自适应" : value,
        }));
        const qualityOptions: ConfirmOption[] = (customSpec.resolutions ?? []).map((value) => ({
            value: normalizeVideoResolutionValue(value),
            label: value,
        }));
        const durationOptions: ConfirmOption[] = customSpec.duration.mode === "enum"
            ? customSpec.duration.options.map((opt) => ({
                  value: opt === "auto" ? "-1" : String(opt),
                  label: opt === "auto" ? "智能" : `${opt}s`,
              }))
            : [];
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions,
            ...(customSpec.duration.mode === "range" ? { durationRange: { min: customSpec.duration.min, max: customSpec.duration.max } } : {}),
            normalizeSize: (raw) => specRatioFor(raw, customSpec),
            normalizeQuality: (raw) => {
                const res = specResolutionFor(raw, customSpec);
                return res ? normalizeVideoResolutionValue(res) : "";
            },
            normalizeDuration: (raw) => {
                const dur = specDurationFor(raw, customSpec);
                return dur === "auto" ? "-1" : String(dur);
            },
        };
    }

    if (isSeedanceVideoConfig({ ...config, model })) {
        const isFast = isSeedanceFastModel(model);
        const sizeOptions: ConfirmOption[] = seedanceRatioOptions.map((item) => ({
            value: item.value,
            label: item.value === "adaptive" ? "自适应" : item.value,
        }));
        const qualityOptions: ConfirmOption[] = seedanceResolutionOptions.map((item) => ({
            value: item.value,
            label: item.label,
            disabled: item.value === "1080p" && isFast,
        }));
        const durationOptions: ConfirmOption[] = seedanceDurationOptions.map((value) => ({
            value: String(value),
            label: value === -1 ? "智能" : `${value}s`,
        }));
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions,
            normalizeSize: (raw) => pickNearest(sizeOptions, raw, "16:9"),
            normalizeQuality: (raw) => pickNearest(qualityOptions, `${normalizeVideoResolutionValue(raw)}p`, "720p"),
            normalizeDuration: (raw) => pickNearest(durationOptions, String(Math.round(Number(raw) || 5)), "5"),
        };
    }

    if (isVendorCH3VideoModel(model)) {
        const sizeOptions: ConfirmOption[] = [
            { value: "9:16", label: "9:16" },
            { value: "16:9", label: "16:9" },
            { value: "1:1", label: "1:1" },
        ];
        const qualityOptions: ConfirmOption[] = [
            { value: "720", label: "768p" },
            { value: "1080", label: "1080p" },
        ];
        const durationOptions: ConfirmOption[] = [
            { value: "5", label: "5s" },
            { value: "10", label: "10s" },
            { value: "15", label: "15s" },
        ];
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions,
            normalizeSize: (raw) => pickNearest(sizeOptions, raw, "16:9"),
            normalizeQuality: (raw) => (normalizeVideoResolutionValue(raw) === "1080" ? "1080" : "720"),
            normalizeDuration: (raw) => pickNearest(durationOptions, String(Math.round(Number(raw) || 5)), "5"),
        };
    }

    if (isGrokImagineVideoModel(model)) {
        const isPreview = isGrokPreviewVideoModel(model);
        const sizeOptions: ConfirmOption[] = [
            { value: "9:16", label: "9:16" },
            { value: "16:9", label: "16:9" },
            { value: "1:1", label: "1:1" },
        ];
        const qualityOptions: ConfirmOption[] = isPreview ? [] : [{ value: "480", label: "480p" }, { value: "720", label: "720p" }];
        const durationOptions: ConfirmOption[] = isPreview
            ? grokPreviewDurationOptions.map((v) => ({ value: String(v), label: `${v}s` }))
            : [6, 10, 12, 16, 20].map((v) => ({ value: String(v), label: `${v}s` }));
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions,
            normalizeSize: (raw) => pickNearest(sizeOptions, raw, "16:9"),
            normalizeQuality: (raw) => (normalizeVideoResolutionValue(raw) === "480" ? "480" : "720"),
            normalizeDuration: (raw) => pickNearest(durationOptions, String(Math.round(Number(raw) || 6)), "6"),
        };
    }

    // 坤肉AI 固定规格模型（可灵 V4.5 Preview：1080p / 10–45s；HappyWan Deal 720p：720p / 4–45s）：
    // 比例、清晰度、时长范围均取渠道规格。
    if (isVendorASpecVideoModel(model)) {
        const spec = getVendorAModelSpec(model);
        const sizeOptions: ConfirmOption[] = spec.ratios.map((value) => ({ value, label: value }));
        const qualityOptions: ConfirmOption[] = spec.resolutions.map((value) => ({
            value: normalizeVideoResolutionValue(value),
            label: value,
        }));
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions: [],
            durationRange: { min: spec.minSeconds, max: spec.maxSeconds },
            normalizeSize: (raw) => vendorARatioFor(raw, spec.ratios) ?? spec.ratios[0],
            normalizeQuality: (raw) => {
                const next = normalizeVideoResolutionValue(raw);
                return qualityOptions.some((option) => option.value === next) ? next : qualityOptions[0]?.value || normalizeVideoResolutionValue(spec.defaultResolution);
            },
            normalizeDuration: (raw) => String(vendorADurationFor(raw, spec)),
        };
    }

    // 大趴菜API 规格模型（seedance-2.5-plus-9：720p / 5–30s；seedance-2.6-flash-2：720p / 4–30s；HappyWan：480p/720p/1080p / 2–45s）：
    // 比例、清晰度、时长范围均取渠道规格。
    if (isVendorBSpecVideoModel(model)) {
        const spec = getVendorBModelSpec(model);
        const sizeOptions: ConfirmOption[] = spec.ratios.map((value) => ({ value, label: value }));
        const qualityOptions: ConfirmOption[] = (spec.resolutions ?? []).map((value) => ({
            value: normalizeVideoResolutionValue(value),
            label: value,
        }));
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions: [],
            durationRange: { min: spec.minSeconds, max: spec.maxSeconds },
            normalizeSize: (raw) => vendorBRatioFor(raw, spec.ratios),
            normalizeQuality: (raw) => {
                const next = normalizeVideoResolutionValue(raw);
                return qualityOptions.some((option) => option.value === next) ? next : qualityOptions[0]?.value || normalizeVideoResolutionValue(spec.defaultResolution || "720p");
            },
            normalizeDuration: (raw) => String(vendorBDurationFor(raw, spec)),
        };
    }

    // 可灵（Kling）：通用比例 9:16 / 16:9 / 1:1；清晰度 720p / 1080p；
    // 时长默认 5s / 10s，新代模型（v3 / v4 / o1 / 4.0 等）额外开放 15s。
    if (/(?:^|[-_/:])kling|^kwai|klingai/i.test(model)) {
        const supports15s = /kling[-_.]?(?:v?[34]|o[1-9])/i.test(model);
        const sizeOptions: ConfirmOption[] = [
            { value: "9:16", label: "9:16" },
            { value: "16:9", label: "16:9" },
            { value: "1:1", label: "1:1" },
        ];
        const qualityOptions: ConfirmOption[] = [
            { value: "720", label: "720p" },
            { value: "1080", label: "1080p" },
        ];
        const durationOptions: ConfirmOption[] = supports15s
            ? [
                  { value: "5", label: "5s" },
                  { value: "10", label: "10s" },
                  { value: "15", label: "15s" },
              ]
            : [
                  { value: "5", label: "5s" },
                  { value: "10", label: "10s" },
              ];
        return {
            modelLabel,
            sizeOptions,
            qualityOptions,
            durationOptions,
            normalizeSize: (raw) => pickNearest(sizeOptions, raw, "16:9"),
            normalizeQuality: (raw) => (normalizeVideoResolutionValue(raw) === "1080" ? "1080" : "720"),
            normalizeDuration: (raw) => pickNearest(durationOptions, String(Math.round(Number(raw) || 5)), "5"),
        };
    }

    const sizeOptions: ConfirmOption[] = [
        { value: "9:16", label: "9:16" },
        { value: "16:9", label: "16:9" },
        { value: "1:1", label: "1:1" },
        { value: "auto", label: "自动" },
    ];
    const qualityOptions: ConfirmOption[] = [
        { value: "480", label: "480p" },
        { value: "720", label: "720p" },
        { value: "1080", label: "1080p" },
    ];
    const durationOptions: ConfirmOption[] = [6, 10, 12, 16, 20].map((v) => ({ value: String(v), label: `${v}s` }));
    return {
        modelLabel,
        sizeOptions,
        qualityOptions,
        durationOptions,
        normalizeSize: (raw) => pickNearest(sizeOptions, raw, "16:9"),
        normalizeQuality: (raw) => pickNearest(qualityOptions, normalizeVideoResolutionValue(raw), "720"),
        normalizeDuration: (raw) => pickNearest(durationOptions, String(Math.round(Number(raw) || 6)), "6"),
    };
}

const PROPOSAL_SIZE_OPTIONS: ConfirmOption[] = [
    { value: "auto", label: "自动" },
    { value: "1:1", label: "1:1" },
    { value: "3:4", label: "3:4" },
    { value: "9:16", label: "9:16" },
    { value: "16:9", label: "16:9" },
];

const PROPOSAL_RES_OPTIONS: ConfirmOption[] = [
    { value: "default", label: "默认" },
    { value: "1K", label: "1K" },
    { value: "2K", label: "2K" },
    { value: "4K", label: "4K" },
];

function aspectRatioPreview(raw: string): { width: number; height: number } {
    const v = raw.trim().toLowerCase();
    if (v === "auto" || v === "adaptive") return { width: 0, height: 0 };
    if (v === "9:16" || v === "720x1280") return { width: 9, height: 16 };
    if (v === "16:9" || v === "1280x720") return { width: 16, height: 9 };
    if (v === "1:1" || v === "1024x1024") return { width: 1, height: 1 };
    if (v === "2:3") return { width: 2, height: 3 };
    if (v === "3:2") return { width: 3, height: 2 };
    if (v === "3:4") return { width: 3, height: 4 };
    if (v === "4:3" || v === "1024x768") return { width: 4, height: 3 };
    if (v === "21:9") return { width: 21, height: 9 };
    const parsed = /^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)$/.exec(v);
    if (parsed) {
        const w = Number(parsed[1]);
        const h = Number(parsed[2]);
        if (w > 0 && h > 0) return { width: w, height: h };
    }
    return { width: 16, height: 9 };
}

function VideoParamFields({
    spec,
    size,
    vquality,
    seconds,
    sizeHint,
    onSizeChange,
    onQualityChange,
    onSecondsChange,
}: {
    spec: VideoConfirmSpec;
    size: string;
    vquality: string;
    seconds: string;
    sizeHint?: string;
    onSizeChange: (next: string) => void;
    onQualityChange: (next: string) => void;
    onSecondsChange: (next: string) => void;
}) {
    const sizeGridClass = spec.sizeOptions.length <= 3 || spec.sizeOptions.length === 6 ? "grid-cols-3" : "grid-cols-4";
    const useDurationSegmented = spec.durationOptions.length <= 4;

    return (
        <>
            <SettingsSection title="画幅" hint={sizeHint}>
                <div className={`grid ${sizeGridClass} gap-[5px]`}>
                    {spec.sizeOptions.map((item) => {
                        const preview = aspectRatioPreview(item.value);
                        const spanTwo = spec.sizeOptions.length > 4 && (item.value === "adaptive" || item.value === "auto");
                        return (
                            <SettingsAspectTile
                                key={item.value}
                                selected={size === item.value}
                                label={item.label}
                                ratioWidth={preview.width}
                                ratioHeight={preview.height}
                                compact
                                className={spanTwo ? "col-span-2" : undefined}
                                onClick={() => onSizeChange(item.value)}
                            />
                        );
                    })}
                </div>
            </SettingsSection>

            {spec.qualityOptions.length > 0 ? (
                <SettingsSection title="清晰度">
                    <SettingsSegmented
                        value={vquality}
                        items={spec.qualityOptions.map((item) => ({
                            key: item.value,
                            label: item.label,
                            disabled: item.disabled,
                        }))}
                        onChange={onQualityChange}
                    />
                </SettingsSection>
            ) : null}

            <SettingsSection
                title="时长"
                meta={spec.durationRange ? `${spec.durationRange.min}–${spec.durationRange.max}s` : undefined}
            >
                {spec.durationRange ? (
                    <SettingsNumberBox
                        value={seconds}
                        min={spec.durationRange.min}
                        max={spec.durationRange.max}
                        step={1}
                        suffix="s"
                        onChange={onSecondsChange}
                        onBlur={(value) => onSecondsChange(String(spec.normalizeDuration(value)))}
                    />
                ) : useDurationSegmented ? (
                    <SettingsSegmented
                        value={seconds}
                        items={spec.durationOptions.map((item) => ({
                            key: item.value,
                            label: item.label,
                            disabled: item.disabled,
                        }))}
                        onChange={onSecondsChange}
                    />
                ) : (
                    <div className="grid grid-cols-4 gap-[5px]">
                        {spec.durationOptions.map((item) => (
                            <SettingsOptionTile
                                key={item.value}
                                selected={seconds === item.value}
                                disabled={item.disabled}
                                onClick={() => onSecondsChange(item.value)}
                            >
                                {item.label}
                            </SettingsOptionTile>
                        ))}
                    </div>
                )}
            </SettingsSection>
        </>
    );
}

/** 按当前模型规格检查已连线的参考素材是否超限或不被支持，返回一句精简警告文案（无冲突返回 null）。 */
function resolveVideoConfirmRefWarning(model: string, config: AiConfig, counts: VideoConfirmRefCounts): string | null {
    const { imageCount, videoCount, audioCount } = counts;
    if (!imageCount && !videoCount && !audioCount) return null;

    const customRefs = findCustomVideoModelSpec(config.channels, model)?.refs;
    const limits: { maxImages?: number; maxVideos?: number; maxAudios?: number; firstLastOnly?: boolean; maxTotalVisual?: number } | null = customRefs
        ? {
              maxImages: customRefs.maxImages,
              maxVideos: customRefs.maxVideos,
              maxAudios: customRefs.maxAudios,
              firstLastOnly: Boolean(customRefs.firstLastOnly),
              maxTotalVisual: customRefs.maxTotalVisual,
          }
        : isVendorASpecVideoModel(model)
          ? (() => {
                const s = getVendorAModelSpec(model);
                return { maxImages: s.maxImages, maxVideos: s.maxVideos, maxAudios: s.maxAudios, firstLastOnly: Boolean(s.firstLastOnly) };
            })()
          : isVendorBSpecVideoModel(model)
            ? (() => {
                  const s = getVendorBModelSpec(model);
                  return { maxImages: s.maxImages, maxVideos: s.maxVideos, maxAudios: s.maxAudios, firstLastOnly: false };
              })()
            : isVendorCH3VideoModel(model)
              ? {
                    maxImages: VENDORC_H3_LIMITS.maxImages,
                    maxVideos: VENDORC_H3_LIMITS.maxVideos,
                    maxAudios: VENDORC_H3_LIMITS.maxAudios,
                    firstLastOnly: false,
                    maxTotalVisual: VENDORC_H3_LIMITS.maxTotalVisual,
                }
              : null;

    if (!limits) return null;
    if (typeof limits.maxVideos === "number") {
        if (videoCount > 0 && limits.maxVideos <= 0) return "当前模型不支持参考视频";
        if (videoCount > limits.maxVideos) return `当前模型最多支持 ${limits.maxVideos} 个参考视频（当前 ${videoCount} 个）`;
    }
    if (typeof limits.maxAudios === "number") {
        if (audioCount > 0 && limits.maxAudios <= 0) return "当前模型不支持参考音频";
        if (audioCount > limits.maxAudios) return `当前模型最多支持 ${limits.maxAudios} 个参考音频（当前 ${audioCount} 个）`;
    }
    if (limits.firstLastOnly && imageCount > 2) return `当前模型仅支持首尾帧（最多 2 张图，当前 ${imageCount} 张）`;
    if (typeof limits.maxImages === "number" && imageCount > limits.maxImages) return `当前模型最多支持 ${limits.maxImages} 张参考图（当前 ${imageCount} 张）`;
    if (typeof limits.maxTotalVisual === "number" && imageCount + videoCount > limits.maxTotalVisual) {
        return `当前模型图片+视频合计最多 ${limits.maxTotalVisual} 个（当前 ${imageCount + videoCount} 个）`;
    }
    return null;
}

const AgentPendingToolCardHost = memo(function AgentPendingToolCardHost({
    pendingTool,
    theme,
    alwaysAllowAvailable,
    onRejectTool,
    onApproveTool,
}: {
    pendingTool: AgentPendingToolCall;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    alwaysAllowAvailable?: boolean;
    onRejectTool: () => void;
    onApproveTool: (options?: { alwaysAllow?: boolean; videoOverrides?: VideoConfirmOverrides }) => void;
}) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const snapshotNodes = useAgentStore((state) => state.canvasContext?.snapshot.nodes);
    const snapshotConnections = useAgentStore((state) => state.canvasContext?.snapshot.connections);
    const agentVideoModel = useAgentStore((state) => state.agentVideoModel);
    const config = useConfigStore((state) => state.config);

    const initialVideo = useMemo(
        () => (pendingTool.paidVideo ? extractVideoConfirmParams(pendingTool.name, pendingTool.input as Record<string, unknown> | undefined, snapshotNodes) : null),
        [pendingTool.requestId, pendingTool.paidVideo, pendingTool.name, pendingTool.input, snapshotNodes],
    );
    const refCounts = useMemo(
        () =>
            pendingTool.paidVideo
                ? extractVideoConfirmRefCounts(pendingTool.name, pendingTool.input as Record<string, unknown> | undefined, snapshotNodes, snapshotConnections)
                : { imageCount: 0, videoCount: 0, audioCount: 0 },
        [pendingTool.requestId, pendingTool.paidVideo, pendingTool.name, pendingTool.input, snapshotNodes, snapshotConnections],
    );
    const initialActiveModel = initialVideo?.model || agentVideoModel || config.videoModel || "";
    const [selectedModel, setSelectedModel] = useState(initialActiveModel);
    const activeModel = selectedModel || initialActiveModel;
    const spec = useMemo(() => resolveVideoConfirmSpec(activeModel, config), [activeModel, config]);
    const refWarning = useMemo(
        () => (pendingTool.paidVideo ? resolveVideoConfirmRefWarning(activeModel, config, refCounts) : null),
        [pendingTool.paidVideo, activeModel, config, refCounts],
    );

    const [size, setSize] = useState("16:9");
    const [vquality, setVquality] = useState("720");
    const [seconds, setSeconds] = useState("5");
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);
    // 价目表：确认卡上「预估 N 积分」跟着当前选中的模型/清晰度/时长实时重算（含悬停算式的来源）。
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    useEffect(() => {
        if (!pendingTool.paidVideo) return;
        let alive = true;
        void fetchPriceRulesCached()
            .then((rules) => {
                if (alive) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [pendingTool.paidVideo, pendingTool.requestId]);

    // 新确认卡到达时按初始模型与参数初始化（仅卡片内局部 state，不改动全局默认模型）。
    const lastRequestIdRef = useRef<string | null>(null);
    useEffect(() => {
        if (!initialVideo) return;
        if (lastRequestIdRef.current === pendingTool.requestId) return;
        lastRequestIdRef.current = pendingTool.requestId;
        const initModel = initialVideo.model || agentVideoModel || config.videoModel || "";
        const initSpec = resolveVideoConfirmSpec(initModel, config);
        setSelectedModel(initModel);
        setSize(initSpec.normalizeSize(initialVideo.size));
        setVquality(initSpec.normalizeQuality(initialVideo.vquality));
        setSeconds(initSpec.normalizeDuration(initialVideo.seconds));
    }, [pendingTool.requestId, initialVideo, agentVideoModel, config]);

    // 在卡片内切换模型后，保留当前偏好值并夹取到新模型的合法范围内。
    useEffect(() => {
        if (!initialVideo) return;
        setSize((prev) => spec.normalizeSize(prev));
        setVquality((prev) => spec.normalizeQuality(prev));
        setSeconds((prev) => spec.normalizeDuration(prev));
    }, [spec, initialVideo]);

    const estimateRefVideoSeconds = Number(pendingTool.estimateRefVideoSeconds) || 0;
    const estimateSeconds = resolvedVideoDurationSeconds(config.channels, activeModel, seconds);
    const liveEstimatePoints = priceRules.length
        ? estimateVideoPoints(priceRules, activeModel, vquality, estimateSeconds, estimateRefVideoSeconds) || undefined
        : pendingTool.estimatePoints;
    const liveEstimateLines = priceRules.length
        ? videoEstimateFormulaLines(priceRules, activeModel, vquality, estimateSeconds, estimateRefVideoSeconds)
        : pendingTool.estimateLines || [];
    const insufficient = creditsEnabled && Boolean(liveEstimatePoints) && creditsBalance < (liveEstimatePoints || 0);
    const estimateTooltip = [
        ...(insufficient ? [`积分不足：本次约需 ${liveEstimatePoints} 分，当前 ${creditsBalance} 分`] : []),
        ...liveEstimateLines,
    ].join("\n");

    if (!pendingTool.paidVideo || !initialVideo) {
        return (
            <AgentPendingToolCard
                summary={`${summarizeCanvasAgentOps(pendingTool.input?.ops || []) || toolName(pendingTool.name)}${pendingTool.estimatePoints ? ` · ${t("agent.message.estimatedPoints", { points: pendingTool.estimatePoints })}` : ""}`}
                detail={toolCallDetail(pendingTool.name, pendingTool.input, "pending")}
                theme={theme}
                onReject={onRejectTool}
                onApprove={() => onApproveTool()}
                onApproveAlways={alwaysAllowAvailable ? () => onApproveTool({ alwaysAllow: true }) : undefined}
            />
        );
    }

    const opSummary = summarizeCanvasAgentOps(pendingTool.input?.ops || []) || toolName(pendingTool.name);
    const inheritedHint = initialVideo.inheritedFromTitle && size === spec.normalizeSize(initialVideo.size)
        ? `继承参考图 · ${initialVideo.inheritedOrientation || initialVideo.size}`
        : undefined;
    const modelChanged = Boolean(activeModel && activeModel !== initialActiveModel);

    return (
        <div
            className="min-w-0 rounded-[10px] border p-3.5"
            style={{
                borderColor: p.inputBorder,
                background: p.isDark ? "rgba(255,255,255,0.025)" : "#fafafa",
                color: p.text,
            }}
        >
            <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                    <Film className="size-4 shrink-0 opacity-75" />
                    <span className="truncate text-[13px] font-medium leading-5">确认视频生成</span>
                </div>
                {liveEstimatePoints ? (
                    <Tooltip
                        title={
                            estimateTooltip ? (
                                <span className="whitespace-pre-line">{estimateTooltip}</span>
                            ) : undefined
                        }
                    >
                        <span
                            className="shrink-0 cursor-default rounded-[6px] px-2 py-0.5 text-[11px] font-medium tabular-nums"
                            style={{
                                background: insufficient ? "rgba(220, 38, 38, 0.14)" : p.trackBg,
                                color: insufficient ? "#ef4444" : p.text,
                            }}
                        >
                            {t("agent.message.estimatedPoints", { points: liveEstimatePoints })}
                        </span>
                    </Tooltip>
                ) : null}
            </div>

            <div className="mt-1 truncate text-[11px] leading-4" style={{ color: p.muted }}>
                {opSummary}
            </div>

            <div className="mt-3 space-y-3 border-t pt-3" style={{ borderColor: p.divider }}>
                <SettingsSection title="模型">
                    <ModelPicker
                        modelScope="builtin"
                        capability="video"
                        variant="outline"
                        fullWidth
                        config={config}
                        value={activeModel}
                        onChange={setSelectedModel}
                    />
                    {refWarning ? (
                        <div className="mt-1.5 text-[11px] leading-4" style={{ color: p.isDark ? "#fbbf24" : "#b45309" }}>
                            {refWarning}
                        </div>
                    ) : null}
                </SettingsSection>
                <VideoParamFields
                    spec={spec}
                    size={size}
                    vquality={vquality}
                    seconds={seconds}
                    sizeHint={inheritedHint}
                    onSizeChange={setSize}
                    onQualityChange={setVquality}
                    onSecondsChange={setSeconds}
                />
            </div>

            <div className="mt-3.5 flex items-center justify-end gap-2 border-t pt-3" style={{ borderColor: p.divider }}>
                <button
                    type="button"
                    onClick={onRejectTool}
                    className="h-8 cursor-pointer rounded-[7px] px-3 text-xs font-medium transition-colors"
                    style={{ color: p.muted }}
                >
                    {t("agent.message.reject")}
                </button>
                <button
                    type="button"
                    onClick={() =>
                        onApproveTool({
                            videoOverrides: {
                                ...(modelChanged ? { model: activeModel } : {}),
                                size,
                                ...(spec.qualityOptions.length > 0 ? { vquality } : {}),
                                seconds: String(spec.normalizeDuration(seconds)),
                            },
                        })
                    }
                    className="h-8 cursor-pointer rounded-[7px] px-4 text-xs font-medium transition-opacity hover:opacity-90"
                    style={{
                        background: p.switchOnBg,
                        color: p.switchOnKnob,
                    }}
                >
                    {t("agent.message.approve")}
                </button>
            </div>
        </div>
    );
});

function ProposalOptionRow({
    index,
    label,
    prompt,
    selected,
    expanded,
    onSelectOrToggle,
    onToggleExpand,
}: {
    index: number;
    label: string;
    prompt: string;
    selected: boolean;
    expanded: boolean;
    onSelectOrToggle: () => void;
    onToggleExpand: () => void;
}) {
    const p = useSettingsPalette();
    const [hovered, setHovered] = useState(false);

    const cardBg = selected
        ? p.isDark
            ? "rgba(255,255,255,0.075)"
            : "#ffffff"
        : hovered
          ? p.isDark
              ? "rgba(255,255,255,0.045)"
              : "rgba(0,0,0,0.03)"
          : p.isDark
            ? "rgba(255,255,255,0.015)"
            : "rgba(0,0,0,0.014)";

    const borderColor = selected
        ? p.isDark
            ? "rgba(255,255,255,0.26)"
            : "#171717"
        : hovered
          ? p.inputBorder
          : p.divider;

    return (
        <div
            role="radio"
            aria-checked={selected}
            tabIndex={0}
            onClick={onSelectOrToggle}
            onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onSelectOrToggle();
                }
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            className="cursor-pointer rounded-[8px] border px-3 py-2.5 transition-colors duration-150 outline-none"
            style={{
                borderColor,
                background: cardBg,
                color: p.text,
            }}
        >
            <div className="flex items-start gap-2">
                <span
                    className="mt-[1px] grid size-[18px] shrink-0 place-items-center rounded-[5px] text-[10.5px] font-semibold leading-none tabular-nums transition-colors duration-150"
                    style={{
                        background: selected ? p.switchOnBg : p.trackBg,
                        color: selected ? p.switchOnKnob : p.muted,
                    }}
                >
                    {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-1.5">
                        <span
                            className="min-w-0 text-[12.5px] leading-[18px]"
                            style={{
                                fontWeight: selected ? 600 : 500,
                                color: selected ? p.text : p.rowLabel,
                            }}
                        >
                            {label}
                        </span>
                        <button
                            type="button"
                            aria-label={expanded ? "收起" : "展开"}
                            onClick={(event) => {
                                event.stopPropagation();
                                onToggleExpand();
                            }}
                            className="mt-[1px] grid size-4 shrink-0 cursor-pointer place-items-center rounded-[4px] transition-colors"
                            style={{ color: p.faint }}
                        >
                            <ChevronDown className={`size-3 transition-transform duration-150 ${expanded ? "rotate-180" : ""}`} />
                        </button>
                    </div>
                    <div
                        className={`mt-1 text-[11.5px] leading-[17px] ${expanded ? "whitespace-pre-wrap break-words" : "line-clamp-2"}`}
                        style={{ color: p.muted }}
                    >
                        {prompt}
                    </div>
                </div>
            </div>
        </div>
    );
}

// 方案一（方案确认制）：LLM 调 propose_generation_plan 后方案落 store.agentProposal，
// 展示单选方向卡 + 对应模型参数 + 统一底部操作栏；视觉原语与 AgentPendingToolCardHost 保持一致。
const AgentProposalCard = memo(function AgentProposalCard({ theme: _theme }: { theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    const p = useSettingsPalette();
    const proposal = useAgentStore((state) => state.agentProposal);
    const accepted = useAgentStore((state) => state.acceptedProposal);
    const chooseProposal = useAgentStore((state) => state.chooseProposal);
    const dismissProposal = useAgentStore((state) => state.dismissProposal);
    const setAgentState = useAgentStore((state) => state.setAgentState);
    const agentImageModel = useAgentStore((state) => state.agentImageModel);
    const agentVideoModel = useAgentStore((state) => state.agentVideoModel);
    const recentUserText = useAgentStore((state) => {
        for (let i = state.messages.length - 1; i >= 0; i -= 1) {
            const msg = state.messages[i];
            if (msg?.role === "user" && msg.text) return msg.text;
        }
        return "";
    });
    const config = useConfigStore((state) => state.config);

    const mediaType = useMemo<"image" | "video">(
        () => (proposal ? resolveProposalMediaType(proposal, recentUserText) : "image"),
        [proposal, recentUserText],
    );
    const isVideoProposal = mediaType === "video";

    const activeVideoModel = agentVideoModel || config.videoModel || "";
    const videoSpec = useMemo(() => resolveVideoConfirmSpec(activeVideoModel, config), [activeVideoModel, config]);

    const activeImageModel = agentImageModel || config.imageModel || config.model || "";
    const activeImageModelLabel = modelOptionLabel(config, activeImageModel) || modelOptionName(activeImageModel);
    const proposalImageSpec = useMemo(
        () => findCustomImageModelSpec(config.channels, activeImageModel),
        [config.channels, activeImageModel],
    );
    const proposalSizeOptions = useMemo<ConfirmOption[]>(() => {
        if (!proposalImageSpec?.ratios.length) return PROPOSAL_SIZE_OPTIONS;
        return proposalImageSpec.ratios.map((value) => ({
            value,
            label: value === "auto" ? "自动" : value,
        }));
    }, [proposalImageSpec]);
    const proposalResOptions = useMemo<ConfirmOption[] | null>(() => {
        if (proposalImageSpec) {
            if (!proposalImageSpec.resolutions?.length) return null;
            return proposalImageSpec.resolutions.map((value) => ({
                value: value === "auto" ? "default" : value.toUpperCase(),
                label: value === "auto" ? "默认" : formatImageResolutionLabel(value),
            }));
        }
        return PROPOSAL_RES_OPTIONS;
    }, [proposalImageSpec]);

    const [selectedIndex, setSelectedIndex] = useState<number>(0);
    const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
    const [selectedSize, setSelectedSize] = useState<string>("auto");
    const [selectedResolution, setSelectedResolution] = useState<string>("default");
    const [videoSize, setVideoSize] = useState<string>("16:9");
    const [videoQuality, setVideoQuality] = useState<string>("720");
    const [videoSeconds, setVideoSeconds] = useState<string>("5");
    const [dismissHovered, setDismissHovered] = useState(false);
    const [editHovered, setEditHovered] = useState(false);
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);

    useEffect(() => {
        if (!proposal || !isVideoProposal) return;
        let alive = true;
        void fetchPriceRulesCached()
            .then((rules) => {
                if (alive) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [proposal?.id, isVideoProposal]);

    useEffect(() => {
        setSelectedIndex(0);
        setExpandedIndex(null);
    }, [proposal?.id]);

    useEffect(() => {
        setSelectedSize(proposalSizeOptions.some((o) => o.value === "auto") ? "auto" : proposalSizeOptions[0]?.value || "auto");
        setSelectedResolution(
            proposalResOptions && proposalResOptions.length
                ? proposalImageSpec?.defaultResolution
                    ? proposalImageSpec.defaultResolution === "auto"
                        ? "default"
                        : proposalImageSpec.defaultResolution.toUpperCase()
                    : proposalResOptions[0].value
                : "default",
        );
    }, [proposal?.id, proposalSizeOptions, proposalResOptions, proposalImageSpec]);

    useEffect(() => {
        setVideoSize(videoSpec.normalizeSize(config.size || "16:9"));
        setVideoQuality(videoSpec.normalizeQuality(config.vquality || "720"));
        setVideoSeconds(videoSpec.normalizeDuration(config.videoSeconds || "5"));
    }, [proposal?.id, videoSpec, config.size, config.vquality, config.videoSeconds]);

    if (!proposal) return null;

    const safeIndex = selectedIndex >= 0 && selectedIndex < proposal.options.length ? selectedIndex : 0;
    const activeOption = proposal.options[safeIndex];
    const activeModelLabel = isVideoProposal ? videoSpec.modelLabel : activeImageModelLabel;
    const qualityLabel = videoSpec.qualityOptions.find((o) => o.value === videoQuality)?.label;
    const durationOptionLabel = videoSpec.durationOptions.find((o) => o.value === videoSeconds)?.label;
    const normalizedVideoDuration = videoSpec.normalizeDuration(videoSeconds);
    const durationLabel = videoSpec.durationRange
        ? `${normalizedVideoDuration}s`
        : durationOptionLabel || (normalizedVideoDuration === "-1" ? "智能" : `${normalizedVideoDuration}s`);

    const currentPrefs: ProposalExecutionPrefs = isVideoProposal
        ? {
              mediaType: "video",
              ...(activeVideoModel ? { model: activeVideoModel } : {}),
              ...(videoSize && videoSize !== "auto" && videoSize !== "adaptive" ? { size: videoSize } : {}),
              ...(videoSpec.qualityOptions.length > 0 && qualityLabel ? { vquality: qualityLabel } : {}),
              ...(videoSpec.qualityOptions.length > 0 && videoQuality ? { rawVquality: videoQuality } : {}),
              ...(durationLabel ? { seconds: durationLabel } : {}),
              ...(normalizedVideoDuration ? { rawSeconds: normalizedVideoDuration } : {}),
          }
        : {
              mediaType: "image",
              ...(selectedSize !== "auto" ? { size: selectedSize } : {}),
              ...(proposalResOptions && selectedResolution !== "default" ? { resolution: selectedResolution } : {}),
          };

    const estimateSeconds = resolvedVideoDurationSeconds(config.channels, activeVideoModel, normalizedVideoDuration);
    const liveVideoEstimatePoints =
        isVideoProposal && priceRules.length
            ? estimateVideoPoints(priceRules, activeVideoModel, videoQuality, estimateSeconds, 0) || undefined
            : undefined;
    const liveVideoEstimateLines =
        isVideoProposal && priceRules.length
            ? videoEstimateFormulaLines(priceRules, activeVideoModel, videoQuality, estimateSeconds, 0)
            : [];
    const insufficientCredits =
        isVideoProposal && creditsEnabled && Boolean(liveVideoEstimatePoints) && creditsBalance < (liveVideoEstimatePoints || 0);
    const estimateTooltip = [
        ...(insufficientCredits ? [`积分不足：本次约需 ${liveVideoEstimatePoints} 分，当前 ${creditsBalance} 分`] : []),
        ...liveVideoEstimateLines,
    ].join("\n");

    const fillForEdit = () => {
        if (!activeOption) return;
        dismissProposal();
        setAgentState({ prompt: appendProposalPrefsToPrompt(activeOption.prompt, currentPrefs) });
    };

    const imageSizeGridClass =
        proposalSizeOptions.length <= 3
            ? "grid-cols-3"
            : proposalSizeOptions.length === 5
              ? "grid-cols-5"
              : "grid-cols-4";

    const HeaderIcon = isVideoProposal ? Film : Lightbulb;

    return (
        <div
            className="min-w-0 rounded-[10px] border p-3.5"
            style={{
                borderColor: p.inputBorder,
                background: p.isDark ? "rgba(255,255,255,0.025)" : "#fafafa",
                color: p.text,
            }}
        >
            <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                    <HeaderIcon className="size-4 shrink-0 opacity-75" />
                    <span className="truncate text-[13px] font-medium leading-5">{t("agent.web.proposalCard.title")}</span>
                </div>
                {!accepted ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                        {liveVideoEstimatePoints ? (
                            <Tooltip
                                title={
                                    estimateTooltip ? (
                                        <span className="whitespace-pre-line">{estimateTooltip}</span>
                                    ) : undefined
                                }
                            >
                                <span
                                    className="shrink-0 cursor-default rounded-[6px] px-1.5 py-0.5 text-[10px] font-medium leading-3 tabular-nums"
                                    style={{
                                        background: insufficientCredits ? "rgba(220, 38, 38, 0.14)" : p.trackBg,
                                        color: insufficientCredits ? "#ef4444" : p.text,
                                    }}
                                >
                                    {t("agent.message.estimatedPoints", { points: liveVideoEstimatePoints })}
                                </span>
                            </Tooltip>
                        ) : null}
                        {activeModelLabel ? (
                            <span
                                className="max-w-[132px] truncate rounded-[6px] px-1.5 py-0.5 text-[10px] leading-3"
                                style={{ background: p.trackBg, color: p.muted }}
                                title={activeModelLabel}
                            >
                                {activeModelLabel}
                            </span>
                        ) : null}
                        <button
                            type="button"
                            onClick={() => dismissProposal()}
                            onMouseEnter={() => setDismissHovered(true)}
                            onMouseLeave={() => setDismissHovered(false)}
                            className="h-6 cursor-pointer rounded-[6px] px-1.5 text-[11.5px] font-medium transition-colors"
                            style={{
                                color: dismissHovered ? p.text : p.muted,
                                background: dismissHovered ? p.hoverBg : "transparent",
                            }}
                        >
                            {t("agent.web.proposalCard.dismissed")}
                        </button>
                    </div>
                ) : null}
            </div>

            {accepted ? (
                <div className="mt-2 text-xs leading-5" style={{ color: p.muted }}>
                    {t("agent.web.proposalCard.chosen", { label: accepted.label })}
                </div>
            ) : (
                <>
                    {proposal.note ? (
                        <div className="mt-1.5 text-[11.5px] leading-[1.55]" style={{ color: p.muted }}>
                            {proposal.note}
                        </div>
                    ) : null}

                    <div role="radiogroup" className="mt-2.5 flex flex-col gap-1.5">
                        {proposal.options.map((option, index) => {
                            const selected = safeIndex === index;
                            const expanded = expandedIndex === index;
                            return (
                                <ProposalOptionRow
                                    key={`${index}-${option.label}`}
                                    index={index}
                                    label={option.label}
                                    prompt={option.prompt}
                                    selected={selected}
                                    expanded={expanded}
                                    onSelectOrToggle={() => {
                                        if (selected) setExpandedIndex(expanded ? null : index);
                                        else setSelectedIndex(index);
                                    }}
                                    onToggleExpand={() => setExpandedIndex(expanded ? null : index)}
                                />
                            );
                        })}
                    </div>

                    <div className="mt-3 space-y-3 border-t pt-3" style={{ borderColor: p.divider }}>
                        {isVideoProposal ? (
                            <VideoParamFields
                                spec={videoSpec}
                                size={videoSize}
                                vquality={videoQuality}
                                seconds={videoSeconds}
                                onSizeChange={setVideoSize}
                                onQualityChange={setVideoQuality}
                                onSecondsChange={setVideoSeconds}
                            />
                        ) : (
                            <>
                                <SettingsSection title="比例">
                                    <div className={`grid ${imageSizeGridClass} gap-[5px]`}>
                                        {proposalSizeOptions.map((item) => {
                                            const preview = aspectRatioPreview(item.value);
                                            return (
                                                <SettingsAspectTile
                                                    key={item.value}
                                                    selected={selectedSize === item.value}
                                                    label={item.label}
                                                    ratioWidth={preview.width}
                                                    ratioHeight={preview.height}
                                                    compact
                                                    onClick={() => setSelectedSize(item.value)}
                                                />
                                            );
                                        })}
                                    </div>
                                </SettingsSection>
                                {proposalResOptions && proposalResOptions.length > 0 ? (
                                    <SettingsSection title="分辨率">
                                        <SettingsSegmented
                                            value={selectedResolution}
                                            items={proposalResOptions.map((item) => ({ key: item.value, label: item.label }))}
                                            onChange={setSelectedResolution}
                                        />
                                    </SettingsSection>
                                ) : null}
                            </>
                        )}
                    </div>

                    <div className="mt-3.5 flex items-center justify-between gap-2 border-t pt-3" style={{ borderColor: p.divider }}>
                        <button
                            type="button"
                            onClick={fillForEdit}
                            onMouseEnter={() => setEditHovered(true)}
                            onMouseLeave={() => setEditHovered(false)}
                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 text-xs font-medium transition-colors"
                            style={{
                                color: editHovered ? p.text : p.muted,
                                background: editHovered ? p.hoverBg : "transparent",
                            }}
                        >
                            <Pencil className="size-3" />
                            {t("agent.web.proposalCard.edit")}
                        </button>
                        <button
                            type="button"
                            onClick={() => chooseProposal(proposal.id, safeIndex, currentPrefs)}
                            className="inline-flex h-8 cursor-pointer items-center rounded-[7px] px-4 text-xs font-medium transition-opacity hover:opacity-90"
                            style={{
                                background: p.switchOnBg,
                                color: p.switchOnKnob,
                            }}
                        >
                            {t("agent.web.proposalCard.choose")}
                        </button>
                    </div>
                </>
            )}
        </div>
    );
});

const AgentChatMessageRow = memo(function AgentChatMessageRow({ item, theme, onRetryTurn, onCiteToCanvas }: { item: AgentChatItem; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onRetryTurn?: (item: AgentChatItem) => void; onCiteToCanvas?: (item: AgentChatItem) => void }) {
    const endpoint = useAgentStore((state) => state.url);
    const token = useAgentStore((state) => state.token);
    const isUser = item.role === "user";
    return (
        // 行容器是唯一有确定宽度的层级 —— 对齐与最大宽度约束都挂在这两层，不进气泡内部：
        // 气泡内部的百分比 max-width 会在 shrink-to-fit 测量阶段失效、布局第二阶段又按「已收缩
        // 的自然行宽」解析，把一行能排下的消息折成两行（实测 10 字消息首行只剩 6 字）。
        // 宽度上限用内联 style：max-w-[88%] 这类带 % 的 Tailwind 任意值类从未进过产物 CSS
        //（带 px 的能进），不能依赖。
        <div
            data-agent-turn={isUser ? item.id : undefined}
            className={`flex w-full ${isUser ? "justify-end" : "justify-start"}`}
            style={item.streamId ? undefined : historyMessageStyle}
        >
            <div className="min-w-0" style={isUser ? { maxWidth: "88%" } : { width: "100%" }}>
                <AgentChatMessage item={agentMessageToChatMessage(item, endpoint, token)} theme={theme} onRetryTurn={onRetryTurn} onCiteToCanvas={onCiteToCanvas} />
            </div>
        </div>
    );
});

const AgentCommandGroupRow = memo(function AgentCommandGroupRow({ items, theme }: { items: AgentChatItem[]; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    return (
        <div style={items.some((item) => item.streamId) ? undefined : historyMessageStyle}>
            <AgentCommandGroup items={items} theme={theme} />
        </div>
    );
});

type AgentTimelineEntry = { type: "message"; item: AgentChatItem } | { type: "commands"; id: string; items: AgentChatItem[] } | { type: "tools"; id: string; items: AgentChatItem[] };

function groupTimelineMessages(messages: AgentChatItem[]) {
    const timeline: AgentTimelineEntry[] = [];
    let commands: AgentChatItem[] = [];
    let commandScope = "";
    const flushCommands = () => {
        if (!commands.length) return;
        timeline.push({ type: "commands", id: `commands:${commands[0].id}`, items: commands });
        commands = [];
        commandScope = "";
    };
    let tools: AgentChatItem[] = [];
    const flushTools = () => {
        if (!tools.length) return;
        timeline.push({ type: "tools", id: `tools:${tools[0].id}`, items: tools });
        tools = [];
    };
    messages.forEach((item) => {
        if (isPlanMessage(item)) return;
        if (isCommandMessage(item)) {
            flushTools();
            const scope = item.threadId && item.turnId ? `${item.threadId}\0${item.turnId}` : item.id;
            if (commands.length && scope !== commandScope) flushCommands();
            commands.push(item);
            commandScope = scope;
            return;
        }
        // 连续工具卡归入「执行时间线」组（左竖线 + 组内紧凑间距，对标 Claude 的工具序列）；
        // 待确认卡（status=pending）不进组——它是需要立即行动的卡，独立全宽更醒目。
        if (item.role === "tool" && (item.detail as { status?: unknown } | null | undefined)?.status !== "pending") {
            if (commands.length) flushCommands();
            tools.push(item);
            return;
        }
        flushTools();
        flushCommands();
        timeline.push({ type: "message", item });
    });
    flushTools();
    flushCommands();
    return timeline;
}

function isCommandMessage(item: AgentChatItem) {
    return item.role === "tool" && item.detail && typeof item.detail === "object" && (item.detail as { kind?: unknown }).kind === "command";
}

export function AgentUsageBar({ usage, theme }: { usage: AgentTokenUsage; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    return (
        <div className="flex items-center justify-center gap-4 px-4 pt-1 text-[11px] tabular-nums" style={{ color: theme.node.muted }}>
            <span className="opacity-70">{t("agent.chat.latestCall")}</span>
            <UsageNumber label={t("agent.chat.input")} value={usage.input} color={theme.node.text} />
            <UsageNumber label={t("agent.chat.cached")} value={usage.cached} color={theme.node.text} />
            <UsageNumber label={t("agent.chat.output")} value={usage.output} color={theme.node.text} />
        </div>
    );
}

function UsageNumber({ label, value, color }: { label: string; value: number; color: string }) {
    const spring = useSpring(value, { stiffness: 110, damping: 24, mass: 0.7 });
    const text = useTransform(spring, (current) => Math.round(current).toLocaleString());
    useEffect(() => spring.set(value), [spring, value]);
    return (
        <span className="inline-flex items-baseline gap-1" aria-label={`${label} ${value.toLocaleString()}`}>
            <span>{label}</span>
            <motion.span aria-hidden className="font-medium" style={{ color }}>
                {text}
            </motion.span>
        </span>
    );
}
