import { lazy, Suspense, useEffect, useId, useState, type ReactNode } from "react";
import { App, Button, Image, Modal, Popover, Tooltip } from "antd";
import { Bubble } from "@ant-design/x";
import { AtSign, CheckCircle2, ChevronDown, ChevronRight, Circle, CircleAlert, Copy, Crosshair, ExternalLink, FilePenLine, FileText, FolderOpen, ListChecks, LoaderCircle, Play, RotateCcw, Search, ShieldAlert, TerminalSquare, Wrench, XCircle } from "lucide-react";
import type { LinkSafetyModalProps } from "streamdown";
import { useTranslation } from "react-i18next";

const LazyStreamdown = lazy(() => import("./lazy-streamdown"));

import { CreditSymbol } from "@/constant/credits";
import i18n from "@/i18n";
import { useCopyText } from "@/hooks/use-copy-text";
import { canvasThemes } from "@/lib/canvas-theme";
import { emitCanvasEvent } from "@/lib/canvas/canvas-event-bus";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { useAgentStore, type AgentCanvasReference, type AgentPendingApproval, type AgentSkillReference } from "@/stores/use-agent-store";
import { CanvasNodeType } from "@/types/canvas";
import { resolveAgentMessageAssetUrl, revealAgentLocalFile } from "@/services/api/canvas-agent";
import { AgentXThinkingStream } from "@/components/agent/agent-x-bubble";
import { AgentCanvasReferencePreview, canvasReferenceIcon, canvasReferenceKindLabel } from "./agent-canvas-reference-preview";
import { agentInlineTokenClass, agentInlineTokenIconClass, agentInlineTokenMediaClass, agentReferenceMarker, parseAgentInlineTokens } from "./agent-chat-inline-tokens";
import { useStreamPacer } from "./agent-stream-pacer";

const streamdownProps = () => ({
    className: "agent-streamdown",
    controls: { code: { copy: true, download: false }, table: { copy: true, download: false, fullscreen: false } },
    linkSafety: { enabled: true, renderModal: (props: LinkSafetyModalProps) => <AgentLinkModal {...props} /> },
    lineNumbers: false,
    translations: {
        close: tr("close"), copied: tr("copied"), copyCode: tr("copyCode"), copyLink: tr("copyLink"), externalLinkWarning: tr("externalWarning"), openExternalLink: tr("openExternal"), openLink: tr("continueOpen"),
    },
} as const);
// 新字动画：streamdown 内置 sd-blurIn（模糊→清晰+渐显，styles.css 自带 keyframes），按字符粒度包动画节点。
// 必须用 sep:"char"——中文整段无空格，word 粒度会把整段当一个 token，追加的字全落在
// 「已存在」区间（prevContentLength 判据按字符偏移），动画只有首绘那一次，等于没有。
// 节奏感来自 useStreamPacer（整词/逐字节拍），这里的 stagger 只负责同批新字的错峰涟漪。
const streamdownAnimation = { animation: "blurIn", duration: 300, easing: "cubic-bezier(0.25, 0.6, 0.35, 1)", sep: "char", stagger: 10 } as const;

function AgentLinkModal({ isOpen, onClose, onConfirm, url }: LinkSafetyModalProps) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const copyText = useCopyText();
    const localPath = localFilePath(url);
    const [opening, setOpening] = useState(false);
    const open = async () => {
        if (!localPath) return onConfirm();
        const { url: endpoint, token } = useAgentStore.getState();
        setOpening(true);
        try {
            await revealAgentLocalFile(endpoint, token, localPath);
            message.success(t("agent.message.revealed"));
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("agent.message.openLocalFailed"));
        } finally {
            setOpening(false);
        }
    };
    return (
        <Modal open={isOpen} onCancel={onClose} footer={null} centered width={420} title={t(localPath ? "agent.message.openLocal" : "agent.message.openExternal")}>
            <div className="text-sm text-black/55 dark:text-white/55">
                {t(localPath ? "agent.message.localDescription" : "agent.message.externalDescription")}
            </div>
            <div className="mt-4 max-h-32 overflow-auto break-all rounded-lg bg-black/[.035] px-3 py-2.5 font-mono text-xs leading-5 dark:bg-white/[.06]">{localPath || url}</div>
            <div className="mt-5 flex justify-end gap-2">
                <Button type="text" icon={<Copy className="size-4" />} onClick={() => copyText(localPath || url, t(localPath ? "agent.message.pathCopied" : "agent.message.linkCopied"))}>
                    {t(localPath ? "agent.message.copyPath" : "agent.message.copyLink")}
                </Button>
                <Button type="text" loading={opening} icon={localPath ? <FolderOpen className="size-4" /> : <ExternalLink className="size-4" />} onClick={open}>
                    {t(localPath ? "agent.message.showInFolder" : "agent.message.continueOpen")}
                </Button>
            </div>
        </Modal>
    );
}

function localFilePath(value: string) {
    let decoded = value;
    try {
        decoded = decodeURI(value);
    } catch {}
    if (decoded.startsWith("file://")) {
        try {
            return decodeURIComponent(new URL(decoded).pathname);
        } catch {
            return "";
        }
    }
    if (/^[A-Za-z]:[\\/]/.test(decoded)) return decoded;
    let pathname = decoded;
    if (decoded.startsWith("http://") || decoded.startsWith("https://")) {
        try {
            const parsed = new URL(decoded);
            if (!["localhost", "127.0.0.1"].includes(parsed.hostname)) return "";
            pathname = parsed.pathname;
        } catch {
            return "";
        }
    }
    return /^\/(?:Users|home|private|tmp|Volumes|var\/folders)\//.test(pathname) ? decodeURIComponent(pathname) : "";
}

export type AgentChatAttachment = { id: string; name: string; url: string; type?: string; width?: number; height?: number; loading?: boolean };
export type AgentChatMessageItem = {
    id: string;
    /** scopeChatItem 的稳定定位键（id 会在回合收尾被服务端快照重写，itemId 不会）。 */
    itemId?: string;
    role: "user" | "assistant" | "system" | "tool" | "error";
    title?: string;
    text: string;
    meta?: string;
    detail?: unknown;
    attachments?: AgentChatAttachment[];
    canvasReferences?: AgentCanvasReference[];
    skill?: AgentSkillReference;
    /** Present while the message is actively streaming; cleared on completion. */
    streamId?: string;
    /** 思考态区块（X Think）：与正文分离，reasoningActive 为真时显示 loading。 */
    reasoningLabel?: string;
    reasoningText?: string;
    reasoningActive?: boolean;
    /** 本轮实际消耗积分与明细（与参考图一致，展示在助手回复底栏）。 */
    creditsCost?: number;
    creditsDetail?: string;
};

/**
 * 气泡外壳（Ant Design X Bubble 版）。
 *
 * B 计划的第一阶段：只替换最外层气泡容器，气泡内的内容渲染保持原实现，
 * 因此视觉与交互零回归；收益是拿到 X Bubble 的结构约定
 * （placement / variant / footer 插槽），便于后续接入操作栏与滚动锚定。
 *
 * 注意：X Bubble 只渲染 content（children 会被忽略），且 content 为空串时
 * 整个 body 不渲染 —— 这里用零宽字符兜底，避免流式起始瞬间气泡消失。
 */
function AgentXBubbleShell({
    role,
    theme,
    content,
    text,
    meta,
    footer,
    tone,
}: {
    role: "user" | "assistant";
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    content: ReactNode;
    text: string;
    meta?: ReactNode;
    footer?: ReactNode;
    /** 文本色覆盖：error 用红色、tool 用蓝色（无则取主题正文色） */
    tone?: string;
}) {
    const isUser = role === "user";
    const placeholder = text || "\u200b";
    const textColor = tone || theme.node.text;
    return (
        <Bubble
            placement={isUser ? "end" : "start"}
            variant="borderless"
            content={placeholder}
            contentRender={() => (
                // 宽度约束全部在行容器与 root 上（见 AgentChatMessageRow），这里只允许收缩到内容宽：
                // max-w-full 相对的是已确定宽度的 body，不会再产生百分比反馈收缩。
                // error 用浅红底圆角卡（独立于正文的失败形态，一眼可辨）；其余助手消息保持全宽无壳。
                <div className={isUser
                    ? "min-w-0 max-w-full rounded-2xl rounded-br-md px-3.5 py-2.5 text-left text-sm leading-6"
                    : tone
                        ? "min-w-0 w-full rounded-xl border px-3.5 py-2.5 text-left text-sm leading-6"
                        : "min-w-0 w-full pt-1 pb-0 text-left text-sm leading-6"}
                    style={isUser
                        // 用户气泡用主题里比面板底深/亮一档的中性底（chat.userBubble），不再与底色同色。
                        ? { color: textColor, background: theme.chat.userBubble }
                        : tone
                            ? { color: textColor, background: "rgba(220,38,38,.055)", borderColor: "rgba(220,38,38,.28)" }
                            : { color: textColor }}
                >
                    {content}
                    {meta}
                </div>
            )}
            footer={footer}
            styles={{
                content: { padding: 0, background: "transparent", maxWidth: "100%" },
                footer: { marginBlockStart: isUser ? 6 : 8, marginTop: isUser ? 6 : 8 },
            }}
            // ① hover 工具条：把整个气泡标记为 Tailwind group，footer 按钮靠 group-hover 显形。
            // 宽度上限在外层行容器（AgentChatMessageRow 的内联 style），这里不挂宽度类——
            // 带 % 的 Tailwind 任意值类（max-w-[88%]）从未进过产物 CSS，挂了也是假的。
            className="group"
        />
    );
}

export function AgentChatMessage({ item, theme, onRejectTool, onApproveTool, onRetryTurn, onCiteToCanvas }: { item: AgentChatMessageItem; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onRejectTool?: (id: string) => void; onApproveTool?: (id: string) => void; /** ① hover 工具条：用该条 user 原文重发（最简重试语义，不做分支）。 */ onRetryTurn?: (item: AgentChatMessageItem) => void; /** ① hover 工具条：把该条消息的画布引用/产物附件重新挂到输入框。 */ onCiteToCanvas?: (item: AgentChatMessageItem) => void; }) {
    // 流式节奏调度：网络到货的正文先扣住，按完整单元（中文逐字/英文整词）节拍放出。
    // 挂载即全文的历史消息不重放；hook 必须在 isSystem 等 early return 之前调用。
    const shownText = useStreamPacer(item.text, !!item.streamId);
    // 正文仍在放出（streamId 在场，或流已结束但节拍器还有余量）：光标与新字动画都跟这个走。
    const pacing = !!item.streamId || shownText.length < item.text.length;
    const isUser = item.role === "user";
    const isSystem = item.role === "system";
    if (isSystem) {
        return (
            <div className="flex justify-center text-xs">
                <div className="px-3 py-1.5 text-center" style={{ maxWidth: "88%", color: theme.node.muted }}>
                    {item.text}
                    {item.meta ? <span className="ml-2 opacity-60">{item.meta}</span> : null}
                </div>
            </div>
        );
    }
    if (item.role === "tool") {
        if (objectField(item.detail, "status") === "pending") return <AgentPendingToolCard summary={item.text} detail={item.detail} theme={theme} onReject={() => onRejectTool?.(item.id)} onApprove={() => onApproveTool?.(item.id)} />;
        return <AgentToolCard title={item.title || tr("toolCall")} text={item.text} detail={item.detail} theme={theme} runKey={item.itemId || item.id} />;
    }
    // B 计划：外层气泡壳换成 Ant Design X 的 Bubble（拿到自动滚动锚定 / footer 操作位），
    // 气泡内的内容渲染仍沿用原实现（用户消息的画布引用、助手的 Streamdown），视觉零回归。
    const isDark = theme.node.text === "#eceef2";
    const tone = item.role === "error" ? (isDark ? "#f87171" : "#dc2626") : undefined;
    // Phase 2：思考/生成态改为与正文分离的独立区块（X Think），不再往正文塞「💭 思考中…」文本。
    const showReasoning = !isUser && Boolean(item.reasoningLabel);
    // ①④ 底栏工具条：
    // - user / error 气泡：hover 工具条（复制/重试/引用到画布；error 常显重试）；
    // - assistant 气泡：完成后常显紧凑底栏（复制/引用图标 + 类似参考图的本轮消耗积分读数）。
    const isAssistantDone = item.role === "assistant" && !item.streamId && !pacing && (Boolean(item.text) || Boolean(item.attachments?.length) || item.creditsCost != null);
    const showToolbar =
        isAssistantDone ||
        ((isUser || item.role === "error") && !item.streamId && (Boolean(onRetryTurn) || Boolean(onCiteToCanvas) || Boolean(item.text)));
    return (
        <AgentXBubbleShell
            role={isUser ? "user" : "assistant"}
            theme={theme}
            tone={tone}
            content={
                isUser ? (
                    <AgentUserMessageContent text={item.text} references={item.canvasReferences || []} skill={item.skill} theme={theme} />
                ) : (
                    <>
                        {showReasoning ? (
                            <AgentXThinkingStream
                                title={item.reasoningLabel}
                                active={Boolean(item.reasoningActive)}
                                preferCollapsed={Boolean(item.attachments?.length)}
                                text={item.reasoningText}
                                runKey={item.itemId || item.id}
                            />
                        ) : null}
                        {/* 正文与思考分离：只要收到真实正文增量就立即流式渲染 Markdown（不再被 reasoningActive 锁住）。 */}
                        {/* 流式光标：正文仍在放出（streamId 在场或节拍器有余量）时挂 agent-streaming，CSS 末尾竖条（globals.css）。 */}
                        {/* 正文喂给 Streamdown 的是节拍器放出的前缀 shownText，不是网络全文——到货与显示解耦。 */}
                        {item.text ? (
                            <div className={pacing ? "agent-streaming" : undefined}>
                                <Suspense fallback={<div className="agent-streamdown whitespace-pre-wrap">{shownText}</div>}>
                                    <LazyStreamdown {...streamdownProps()} animated={streamdownAnimation} isAnimating={pacing}>{shownText}</LazyStreamdown>
                                </Suspense>
                            </div>
                        ) : null}
                    </>
                )
            }
            text={isUser ? item.text : item.text || "\u200b"}
            meta={
                <>
                    {item.attachments?.length ? <AgentMessageAttachments attachments={item.attachments} alignRight={isUser} /> : null}
                    {item.meta ? <div className="mt-1 text-[11px] tabular-nums opacity-55">{item.meta}</div> : null}
                </>
            }
            footer={showToolbar ? <AgentMessageToolbar item={item} theme={theme} isUser={isUser} isError={item.role === "error"} onRetryTurn={onRetryTurn} onCiteToCanvas={onCiteToCanvas} /> : undefined}
        />
    );
}

/**
 * ①④ hover 工具条（footer 插槽，group-hover 显形）：
 * - user 气泡：复制原文 / 重试（用该条 user 原文重发，语义最简）/ 引用到画布（把本条引用挂回输入框）。
 * - error 气泡：重试上一步（失败显形的可点入口，与 user 重试共用 onRetryTurn，重发的是其前一条 user 原文）。
 */
function AgentMessageToolbar({ item, theme, isUser, isError, onRetryTurn, onCiteToCanvas }: { item: AgentChatMessageItem; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; isUser: boolean; isError: boolean; onRetryTurn?: (item: AgentChatMessageItem) => void; onCiteToCanvas?: (item: AgentChatMessageItem) => void }) {
    const { t, i18n: i18nInstance } = useTranslation();
    const copyText = useCopyText();
    const buttonClass = "agent-message-toolbar-btn !h-6 !px-1.5 !text-xs opacity-0 group-hover:opacity-100 transition-opacity";
    const iconClass = "size-3.5";
    if (isUser) {
        return (
            <div className="flex items-center gap-1" style={{ color: theme.node.muted }}>
                <Button type="text" className={buttonClass} icon={<Copy className={iconClass} />} title={t("agent.runtime.copyMessage")} onClick={() => copyText(item.text, t("agent.message.copied"))} />
                {onRetryTurn ? <Button type="text" className={buttonClass} icon={<RotateCcw className={iconClass} />} title={t("agent.runtime.retryTurn")} onClick={() => onRetryTurn(item)} /> : null}
                {onCiteToCanvas ? <Button type="text" className={buttonClass} icon={<AtSign className={iconClass} />} title={t("agent.runtime.citeToCanvas")} onClick={() => onCiteToCanvas(item)} /> : null}
            </div>
        );
    }
    if (isError) {
        // error 气泡：显式「重试上一步」，鼠标不 hover 也可见（失败显形要求错误可一眼操作）。
        return onRetryTurn ? (
            <div className="mt-0.5">
                <Button type="text" size="small" className="!h-7 !px-2 !text-xs" style={{ color: "#dc2626" }} icon={<RotateCcw className="size-3.5" />} onClick={() => onRetryTurn(item)}>
                    {t("agent.runtime.retryFailedTurn")}
                </Button>
            </div>
        ) : null;
    }
    // assistant 回复底栏：对齐参考图样式，操作图标与本轮真实消耗积分并排低噪展示。
    const english = Boolean(i18nInstance.language && i18nInstance.language.toLowerCase().startsWith("en"));
    const assistantBtnClass = "agent-message-toolbar-btn !h-6 !px-1 !text-xs opacity-55 hover:opacity-100 transition-opacity";
    const hasCredits = typeof item.creditsCost === "number" && Number.isFinite(item.creditsCost);
    const creditsLabel = english ? `${item.creditsCost} credits` : `消耗 ${item.creditsCost} 积分`;
    const creditsTooltip = item.creditsDetail
        ? english
            ? `${creditsLabel} (${item.creditsDetail})`
            : `本轮${creditsLabel}（${item.creditsDetail}）`
        : english
          ? `Credits used this turn: ${item.creditsCost}`
          : `本轮共${creditsLabel}`;
    return (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums" style={{ color: theme.node.muted }}>
            {item.text ? (
                <Button type="text" className={assistantBtnClass} icon={<Copy className={iconClass} />} title={t("agent.runtime.copyMessage")} onClick={() => copyText(item.text, t("agent.message.copied"))} />
            ) : null}
            {onCiteToCanvas && item.attachments?.some((att) => !att.loading && att.url) ? (
                <Button type="text" className={assistantBtnClass} icon={<AtSign className={iconClass} />} title={t("agent.runtime.citeToCanvas")} onClick={() => onCiteToCanvas(item)} />
            ) : null}
            {hasCredits ? (
                <Tooltip placement="top" title={creditsTooltip}>
                    <span className="inline-flex items-center gap-1 px-1 opacity-65 transition-opacity hover:opacity-100">
                        <CreditSymbol className="text-[11px] leading-none" />
                        <span>{creditsLabel}</span>
                    </span>
                </Tooltip>
            ) : null}
        </div>
    );
}

function AgentUserMessageContent({ text, references, skill, theme }: { text: string; references: AgentCanvasReference[]; skill?: AgentSkillReference; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const tokens = parseAgentInlineTokens(text, references, skill);
    return (
        <div className="whitespace-pre-wrap break-words">
            {tokens.map((token, index) => token.type === "text"
                ? token.value
                : token.type === "skill"
                    ? <AgentSkillMention key={`skill:${index}`} skill={token.skill} theme={theme} />
                    : <AgentCanvasMention key={`${token.reference.nodeId}:${index}`} reference={token.reference} theme={theme} />)}
        </div>
    );
}

function AgentSkillMention({ skill, theme }: { skill: AgentSkillReference; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    return (
        <span className={agentInlineTokenClass} style={{ background: theme.toolbar.panel, borderColor: theme.node.stroke, color: theme.node.text }} title={skill.path}>
            {skill.coverUrl ? <img src={skill.coverUrl} alt="" decoding="async" className={agentInlineTokenMediaClass} /> : null}
            <span>{skill.displayName || skill.name}</span>
        </span>
    );
}

function AgentCanvasMention({ reference, theme }: { reference: AgentCanvasReference; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const node = useAgentStore((state) => state.canvasContext?.snapshot.nodes.find((item) => item.id === reference.nodeId));
    const endpoint = useAgentStore((state) => state.url);
    const token = useAgentStore((state) => state.token);
    const previewUrl = resolveAgentMessageAssetUrl(endpoint, token, reference.previewUrl || node?.metadata?.content || "");
    const previewText = reference.text || node?.metadata?.content || node?.metadata?.prompt;
    const Icon = canvasReferenceIcon(reference.kind);
    return (
        <Popover
            trigger={["hover", "focus"]}
            placement="top"
            mouseEnterDelay={0.15}
            content={<AgentCanvasReferencePreview reference={reference} previewUrl={previewUrl} previewText={previewText} theme={theme} />}
        >
            <span
                role={node ? "button" : undefined}
                tabIndex={0}
                className={`${agentInlineTokenClass} max-w-56 ${node ? "cursor-pointer hover:opacity-85" : "cursor-default"} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/10 dark:focus-visible:ring-white/15`}
                style={{ background: theme.toolbar.panel, borderColor: theme.node.stroke, color: theme.node.text }}
                aria-label={i18n.t("agent.composer.mentions.referenceLabel", { kind: canvasReferenceKindLabel(reference.kind), title: reference.title })}
                onClick={() => { if (node) emitCanvasEvent("agent:focus-node", { nodeId: reference.nodeId }); }}
                onKeyDown={(event) => {
                    if (node && (event.key === "Enter" || event.key === " ")) {
                        event.preventDefault();
                        emitCanvasEvent("agent:focus-node", { nodeId: reference.nodeId });
                    }
                }}
            >
                {reference.kind === "image" && previewUrl
                    ? <img src={thumbnailUrl(previewUrl)} alt="" decoding="async" className={agentInlineTokenMediaClass} />
                    : <Icon className={agentInlineTokenIconClass} />}
                <span>{agentReferenceMarker(reference)}</span>
            </span>
        </Popover>
    );
}

export function AgentPendingToolCard({ summary, detail, extraContent, theme, onReject, onApprove, onApproveAlways }: { summary: string; detail?: unknown; extraContent?: ReactNode; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onReject?: () => void; onApprove?: () => void; onApproveAlways?: () => void }) {
    const { t } = useTranslation();
    const view = userDetail(detail);
    return (
        <div className="min-w-0 rounded-xl border px-3 py-3" style={{ borderColor: "rgba(217,119,6,.28)", background: "rgba(217,119,6,.025)", color: theme.node.text }}>
            <details className="group">
                <summary className={`list-none ${view ? "cursor-pointer" : "cursor-default"}`} onClick={(event) => { if (!view) event.preventDefault(); }}>
                    <div className="flex min-w-0 items-center gap-2 text-sm font-medium leading-5">
                        <CircleAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span className="min-w-0 flex-1">{t("agent.message.awaitingConfirmation")}</span>
                        {view ? <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" style={{ color: theme.node.muted }} /> : null}
                    </div>
                    <div className="mt-1 pl-6 text-sm leading-5" style={{ color: theme.node.muted }}>{summary}</div>
                </summary>
                {view ? <div className="ml-6"><AgentDetailBlock detail={view} theme={theme} /></div> : null}
            </details>
            {extraContent ? <div className="mt-2.5 pl-6">{extraContent}</div> : null}
            {onReject || onApprove ? (
                <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                    {onApproveAlways ? (
                        <Button type="text" className="!h-8 mr-auto" style={{ color: theme.node.muted }} onClick={() => onApproveAlways()}>
                            {t("agent.message.allowSession")}
                        </Button>
                    ) : null}
                    <Button danger type="text" className="!h-8" icon={<XCircle className="size-3.5" />} onClick={() => onReject?.()}>
                        {t("agent.message.reject")}
                    </Button>
                    {/* 允许 = 实底主按钮：两个同级动作里主操作要有重量（对标主流确认卡的实底允许）。 */}
                    <Button type="primary" size="small" className="!h-8 !px-4" icon={<CheckCircle2 className="size-3.5" />} onClick={() => onApprove?.()}>
                        {t("agent.message.approve")}
                    </Button>
                </div>
            ) : null}
        </div>
    );
}

export function AgentApprovalCard({ approval, theme, onDecision }: { approval: AgentPendingApproval; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onDecision: (decision: "accept" | "acceptForSession" | "decline") => void }) {
    const { t } = useTranslation();
    const isFile = approval.method === "item/fileChange/requestApproval";
    const isNetwork = Boolean(approval.networkApprovalContext);
    const title = t(isNetwork ? "agent.message.networkApproval" : isFile ? "agent.message.fileApproval" : approval.method === "item/permissions/requestApproval" ? "agent.message.permissionApproval" : "agent.message.commandApproval");
    const target = isNetwork ? approvalTarget(approval.networkApprovalContext) : isFile ? approval.grantRoot || approval.cwd : commandText(approval.command) || approval.cwd;
    return (
        <div className="min-w-0 rounded-xl border px-3 py-3" style={{ borderColor: "rgba(82,82,82,.22)", background: "rgba(82,82,82,.035)", color: theme.node.text }}>
            <div className="flex items-start gap-2.5">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-neutral-600 dark:text-neutral-400" />
                <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{title}</div>
                    {approval.reason ? <div className="mt-1 text-xs leading-5" style={{ color: theme.node.muted }}>{approval.reason}</div> : null}
                    {target ? <div className="mt-1.5 break-all rounded-lg px-2.5 py-2 font-mono text-[11px] leading-4" style={{ background: theme.toolbar.panel, color: theme.node.text }}>{target}</div> : null}
                </div>
            </div>
            <div className="mt-3 flex flex-wrap justify-end gap-1.5 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                <Button type="text" className="!h-8" disabled={Boolean(approval.deciding)} loading={approval.deciding === "decline"} style={{ color: theme.node.muted }} onClick={() => onDecision("decline")}>{t("agent.message.decline")}</Button>
                <Button type="text" className="!h-8" disabled={Boolean(approval.deciding)} loading={approval.deciding === "acceptForSession"} style={{ color: theme.node.muted }} onClick={() => onDecision("acceptForSession")}>{t("agent.message.allowSession")}</Button>
                {/* 允许一次 = 实底主按钮（主操作有重量），本会话允许退为文字次操作。 */}
                <Button type="primary" size="small" className="!h-8 !px-4" disabled={Boolean(approval.deciding)} loading={approval.deciding === "accept"} onClick={() => onDecision("accept")}>{t("agent.message.allowOnce")}</Button>
            </div>
        </div>
    );
}

export function AgentToolCard({ title, text, detail, theme, runKey }: { title: string; text: string; detail?: unknown; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; runKey?: string }) {
    const plan = planDetail(detail);
    if (plan) return <AgentPlanCard title={title} plan={plan} theme={theme} />;
    const kind = String(objectField(detail, "kind") || "");
    if (kind === "reasoning") return <AgentReasoningSummary text={text} detail={detail} theme={theme} runKey={runKey} />;
    if (kind === "command") return <AgentCommandGroup items={[{ id: title, text, detail }]} theme={theme} />;
    const isDark = theme.node.text === "#eceef2";
    const state = toolCardState(title, text, detail, isDark);
    const view = userDetail(detail);
    const showText = title !== "读取画布" || text !== "已读取当前画布内容";
    // 标题行 mono 摘要（对标 Claude 的 `Read src/app.tsx`）：取 text 首行截断——不展开 detail
    // 就能看出这步干了什么。text 只有多行时才在第二行重复全文（单行已被摘要覆盖，不重复）。
    const summaryLine = text.split("\n").find((line) => line.trim()) || "";
    const summary = summaryLine.length > 72 ? `${summaryLine.slice(0, 72)}…` : summaryLine;
    const hasMoreLines = text.includes("\n") && text.split("\n").some((line) => line.trim() && line.trim() !== summaryLine);
    const className = "group min-w-0 rounded-xl border px-3 py-2.5 text-left";
    const style = { borderColor: theme.node.stroke, background: theme.chat.cardBg, color: theme.node.text };
    const content = (
        <>
            <div className="flex min-w-0 items-center gap-2 text-sm leading-5">
                <span className="shrink-0" style={{ color: state.color }}>{toolIcon(kind, state.icon)}</span>
                <span className="max-w-[42%] shrink-0 truncate font-medium">{title}</span>
                {summary && showText ? <span className="min-w-0 flex-1 truncate font-mono text-[11px] opacity-55" title={text}>{summary}</span> : <span className="min-w-0 flex-1" />}
                {/* 状态字中性化（对标主流的克制口径）：颜色只留给图标，失败仍用红字醒目。 */}
                <span className="shrink-0 text-[11px]" style={{ color: state.isError ? state.color : theme.node.muted }}>{state.label}</span>
                {view ? <ChevronDown className="ml-auto size-3.5 shrink-0 transition-transform group-open:rotate-180" style={{ color: theme.node.muted }} /> : null}
            </div>
            {showText && (hasMoreLines || kind === "command") ? (
                <div className={`mt-1 whitespace-pre-wrap break-words pl-6 text-sm leading-5 ${kind === "command" ? "font-mono text-[12px]" : ""}`} style={{ color: state.isError ? state.color : theme.node.muted }}>
                    {text}
                </div>
            ) : null}
        </>
    );
    if (!view) return <div className={className} style={style}>{content}</div>;
    return (
        <details className={className} style={style}>
            <summary className="list-none cursor-pointer">{content}</summary>
            <div className="ml-6"><AgentDetailBlock detail={view} theme={theme} /></div>
        </details>
    );
}

function AgentReasoningSummary({ text, detail, theme, runKey }: { text: string; detail?: unknown; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; runKey?: string }) {
    const { t } = useTranslation();
    const status = String(objectField(detail, "status") || "");
    const running = ["inProgress", "in_progress", "running", "started", "pending"].includes(status);
    // 思考中露出两行（避免整块折叠像没响应），结束后整体收起——与画布模型模式行为一致。
    return (
        <AgentXThinkingStream
            title={t(running ? "agent.message.thinking" : "agent.events.reasoning")}
            active={running}
            content={(
                <Suspense fallback={<div className="agent-streamdown whitespace-pre-wrap">{text}</div>}>
                    <LazyStreamdown {...streamdownProps()} animated={streamdownAnimation} isAnimating={running}>{text}</LazyStreamdown>
                </Suspense>
            )}
            runKey={runKey}
        />
    );
}

type AgentCommandItem = Pick<AgentChatMessageItem, "id" | "text" | "detail">;

export function AgentCommandGroup({ items, theme }: { items: AgentCommandItem[]; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    const states = items.map((item) => commandViewState(item.detail));
    const running = states.some((state) => state.running);
    const failed = states.filter((state) => state.failed).length;
    const expandable = items.some((item) => Boolean(item.text.trim() || userDetail(item.detail)));
    const isDark = theme.node.text === "#eceef2";
    const color = running ? (isDark ? "#fbbf24" : "#d97706") : failed ? (isDark ? "#f87171" : "#dc2626") : theme.node.muted;
    const label = running ? t(items.length > 1 ? "agent.message.commandsRunning" : "agent.message.commandRunning", { count: items.length }) : t("agent.message.commandsCompleted", { count: items.length, failed: failed ? t("agent.message.commandsFailed", { count: failed }) : "" });
    const header = (
        <div className="flex min-w-0 items-center gap-2 text-sm" style={{ color }}>
            {running ? <LoaderCircle className="size-4 shrink-0 animate-spin" /> : <TerminalSquare className="size-4 shrink-0" />}
            <span className="font-medium">{label}</span>
            {expandable ? <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" /> : null}
        </div>
    );
    if (!expandable) return <div className="min-w-0 py-1 text-left">{header}</div>;
    return (
        <details className="group min-w-0 text-left">
            <summary className="cursor-pointer list-none py-1">{header}</summary>
            {items.length === 1
                ? <AgentSingleCommand item={items[0]} theme={theme} />
                : <div className="ml-6 mt-1">{items.map((item, index) => <AgentCommandEntry key={item.id} item={item} index={index} theme={theme} />)}</div>
            }
        </details>
    );
}

function AgentSingleCommand({ item, theme }: { item: AgentCommandItem; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const view = userDetail(item.detail);
    return (
        <div className="ml-6 pb-1">
            {item.text ? <div className="mt-1.5 whitespace-pre-wrap break-all font-mono text-[11px] leading-5" style={{ color: theme.node.text }}>{item.text}</div> : null}
            {view ? <AgentDetailBlock detail={view} theme={theme} /> : null}
        </div>
    );
}

function AgentCommandEntry({ item, index, theme }: { item: AgentCommandItem; index: number; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    const detailId = useId();
    const view = userDetail(item.detail);
    const isDark = theme.node.text === "#eceef2";
    const state = commandViewState(item.detail);
    const status = t(state.failed ? "agent.message.failed" : state.running ? "agent.message.running" : "agent.message.completed");
    const color = state.failed ? (isDark ? "#f87171" : "#dc2626") : state.running ? (isDark ? "#fbbf24" : "#d97706") : (isDark ? "#4ade80" : "#16a34a");
    const content = (
        <>
            <span className="w-4 shrink-0 text-center text-[10px] tabular-nums opacity-50" style={{ color: theme.node.muted }}>{index + 1}</span>
            <code className="min-w-0 flex-1 truncate text-[11px] leading-5" style={{ color: theme.node.text }} title={item.text}>{item.text || t("agent.message.command")}</code>
            <span className="shrink-0" style={{ color }} title={status} aria-label={status}>
                {state.running ? <LoaderCircle className="size-3.5 animate-spin" /> : state.failed ? <XCircle className="size-3.5" /> : <CheckCircle2 className="size-3.5" />}
            </span>
            {view ? <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} style={{ color: theme.node.muted }} /> : null}
        </>
    );
    return (
        <div className={index ? "border-t" : ""} style={{ borderColor: theme.node.stroke }}>
            {view
                ? <button type="button" className="flex w-full min-w-0 items-center gap-2 py-2 text-left" aria-expanded={open} aria-controls={detailId} onClick={() => setOpen((value) => !value)}>{content}</button>
                : <div className="flex min-w-0 items-center gap-2 py-2 text-left">{content}</div>}
            {view && open ? <div id={detailId} className="pb-2 pl-6"><AgentDetailBlock detail={view} theme={theme} /></div> : null}
        </div>
    );
}

function commandViewState(detail: unknown) {
    const status = String(objectField(detail, "status") || "").toLowerCase();
    return {
        running: ["inprogress", "in_progress", "running", "started", "pending"].includes(status),
        failed: ["failed", "error"].includes(status),
    };
}

function AgentPlanCard({ title, plan, theme }: { title: string; plan: PlanDetail; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const isDark = theme.node.text === "#eceef2";
    const [open, setOpen] = useState(true);
    const completed = plan.tasks.filter((item) => item.status === "completed").length;
    const state = planCardState(plan, completed, isDark);
    return (
        <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group min-w-0 flex-1 rounded-xl border px-3 py-2.5 text-left" style={{ borderColor: theme.node.stroke, background: theme.chat.cardBg, color: theme.node.text }}>
            <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2.5">
                <ListChecks className="size-4 shrink-0" style={{ color: state.color }} />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
                <span aria-live="polite" className="shrink-0 text-[11px] tabular-nums" style={{ color: theme.node.muted }}>{completed}/{plan.tasks.length}</span>
                <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" style={{ color: theme.node.muted }} />
            </summary>
            {plan.explanation ? <div className="mt-1.5 text-xs leading-5" style={{ color: theme.node.muted }}>{plan.explanation}</div> : null}
            <div className="mt-2.5 space-y-2 border-t pt-2.5" style={{ borderColor: theme.node.stroke }}>
                {plan.tasks.map((item, index) => {
                    const task = planTaskState(item.status, theme.node.muted, isDark);
                    return (
                        <div key={`${index}-${item.step}`} className="flex items-start gap-2 text-sm leading-5">
                            <span className="mt-0.5 shrink-0" style={{ color: task.color }} title={task.label}>{task.icon}</span>
                            <span className={`min-w-0 flex-1 ${item.status === "completed" ? "opacity-55" : item.status === "inProgress" ? "font-medium" : ""}`} style={{ color: item.status === "inProgress" ? theme.node.text : theme.node.muted }}>{item.step}</span>
                        </div>
                    );
                })}
            </div>
        </details>
    );
}

export function AgentWorkingMessage({ text, detail, status = "running", mcpStatuses = [], activityKey, theme }: { text: string; detail?: string; status?: "running" | "ready" | "error"; mcpStatuses?: Array<{ name: string; status: "running" | "ready" | "error"; detail: string }>; activityKey: string; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    const [elapsed, setElapsed] = useState(0);
    useEffect(() => {
        const startedAt = Date.now();
        setElapsed(0);
        const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
        return () => window.clearInterval(timer);
    }, [activityKey]);
    return (
        <div className="min-w-0 py-1" aria-live="polite">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" style={{ color: theme.node.muted }}>
                {status === "running" ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" /> : status === "ready" ? <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" /> : <XCircle className="size-3.5 shrink-0 text-red-600 dark:text-red-400" />}
                <span className="min-w-0">{text}</span>
                {status === "running" && elapsed >= 5 ? <span className="shrink-0 text-[11px] tabular-nums opacity-60">{waitingTime(elapsed)}</span> : null}
            </div>
            {detail ? <div className="ml-5.5 mt-1 text-xs leading-5 opacity-65" style={{ color: theme.node.muted }}>{detail}</div> : null}
            {mcpStatuses.length ? (
                <div className="ml-5.5 mt-3 space-y-2">
                    {mcpStatuses.map((item) => (
                        <div key={item.name} className="flex min-w-0 items-start gap-2 text-xs leading-5" style={{ color: theme.node.muted }}>
                            {item.status === "running" ? <LoaderCircle className="mt-0.5 size-3.5 shrink-0 animate-spin" /> : item.status === "ready" ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" /> : <XCircle className="mt-0.5 size-3.5 shrink-0 text-red-600 dark:text-red-400" />}
                            <div className="min-w-0">
                                <div className="font-medium" style={{ color: theme.node.text }}>{item.name}</div>
                                <div className="opacity-65">{item.detail}</div>
                            </div>
                        </div>
                    ))}
                </div>
            ) : null}
            {status === "running" && elapsed >= 30 ? <div className="mt-1 text-xs leading-5 opacity-65" style={{ color: theme.node.muted }}>{t("agent.message.slowResponse")}</div> : null}
        </div>
    );
}

function waitingTime(seconds: number) {
    if (seconds < 60) return tr("waitingSeconds", { seconds });
    const minutes = Math.floor(seconds / 60);
    return tr("waitingMinutes", { minutes, seconds: seconds % 60 });
}

function commandText(value: unknown) {
    if (Array.isArray(value)) return value.map(String).join(" ");
    return typeof value === "string" ? value : "";
}

function approvalTarget(value: unknown) {
    const host = String(objectField(value, "host") || "");
    const protocol = String(objectField(value, "protocol") || "");
    const port = String(objectField(value, "port") || "");
    return host ? `${protocol ? `${protocol}://` : ""}${host}${port ? `:${port}` : ""}` : "";
}

type PlanTask = { step: string; status: string };
type PlanDetail = { status: string; tasks: PlanTask[]; explanation?: string };
type UserDetail = { kind?: string; status?: string; rows?: Array<{ label: string; value: string }>; output?: string; files?: Array<{ path: string; action?: string }> };

function AgentDetailBlock({ detail, theme }: { detail: UserDetail; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    return (
        <div className="mt-3 space-y-2.5 border-t pt-3 text-xs" style={{ borderColor: theme.node.stroke, color: theme.node.muted }}>
            {detail.rows?.length ? (
                <dl className="space-y-1.5">
                    {detail.rows.map((row) => (
                        <div key={`${row.label}-${row.value}`} className="grid grid-cols-[64px_minmax(0,1fr)] gap-2">
                            <dt className="opacity-60">{row.label}</dt>
                            <dd className="min-w-0 break-words" style={{ color: theme.node.text }}>{row.value}</dd>
                        </div>
                    ))}
                </dl>
            ) : null}
            {detail.files?.length ? (
                <div className="space-y-1.5">
                    <div className="opacity-60">{t("agent.message.files")}</div>
                    {detail.files.map((file) => (
                        <div key={`${file.action}-${file.path}`} className="flex items-start gap-2">
                            <FileText className="mt-0.5 size-3.5 shrink-0" />
                            <span className="min-w-0 flex-1 break-all" style={{ color: theme.node.text }}>{file.path}</span>
                            {file.action ? <span className="shrink-0 opacity-60">{file.action}</span> : null}
                        </div>
                    ))}
                </div>
            ) : null}
            {detail.output ? (
                <div className="space-y-1.5">
                    <div className="opacity-60">{t(detail.status === "failed" || detail.status === "error" ? "agent.message.errorInfo" : "agent.message.output")}</div>
                    <pre className="thin-scrollbar max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg px-3 py-2 font-mono text-[11px] leading-4" style={{ background: theme.toolbar.panel, color: theme.node.text }}>{detail.output}</pre>
                </div>
            ) : null}
        </div>
    );
}

function isVideoAttachment(item: AgentChatAttachment, nodeType?: string): boolean {
    if (nodeType === CanvasNodeType.Video) return true;
    const mime = String(item.type || "").toLowerCase();
    if (mime.startsWith("video/")) return true;
    const cleanUrl = String(item.url || "").toLowerCase().split(/[?#]/)[0];
    return /\.(mp4|webm|mov|m4v|ogv)$/.test(cleanUrl);
}

function AgentMessageAttachments({ attachments, alignRight }: { attachments: AgentChatAttachment[]; alignRight?: boolean }) {
    const { t } = useTranslation();
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);
    const [previewVideo, setPreviewVideo] = useState<AgentChatAttachment | null>(null);
    const canvasNodes = useAgentStore((state) => state.canvasContext?.snapshot.nodes);
    const multiAssistant = !alignRight && attachments.length > 1;
    const locateNode = (nodeId: string) => {
        if (!canvasNodes?.some((node) => node.id === nodeId)) return;
        emitCanvasEvent("agent:focus-node", { nodeId });
    };
    return (
        <>
            <div className={multiAssistant ? "mt-1.5 grid max-w-[360px] grid-cols-2 gap-2" : `mt-1.5 flex flex-wrap gap-1.5 ${alignRight ? "justify-end" : "justify-start"}`}>
                {attachments.map((item) => {
                    const matchedNode = canvasNodes?.find((node) => node.id === item.id);
                    const hasCanvasNode = !alignRight && !item.loading && Boolean(matchedNode);
                    const isVideo = !item.loading && isVideoAttachment(item, matchedNode?.type);
                    if (item.loading) {
                        return (
                            <div
                                key={item.id}
                                className={`flex ${alignRight ? "size-10" : multiAssistant ? "aspect-square w-full" : "size-[220px]"} flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-neutral-300/60 bg-neutral-500/5`}
                            >
                                <LoaderCircle className={`animate-spin text-neutral-400 ${alignRight ? "size-3.5" : "size-5"}`} />
                                {!alignRight ? <span className="text-[11px] text-neutral-400">{t("agent.chat.generating")}</span> : null}
                            </div>
                        );
                    }
                    if (isVideo) {
                        return (
                            <div
                                key={item.id}
                                className={`group/img relative overflow-hidden rounded-lg bg-black/90 ${alignRight ? "size-10" : multiAssistant ? "aspect-video w-full" : "aspect-video w-[240px]"}`}
                            >
                                <video
                                    src={item.url}
                                    muted
                                    playsInline
                                    preload="metadata"
                                    title={item.name || t("assets.kinds.video", { defaultValue: "视频" })}
                                    className="size-full cursor-pointer object-cover"
                                    onClick={() => setPreviewVideo(item)}
                                />
                                <span
                                    aria-hidden="true"
                                    className={`pointer-events-none absolute left-1/2 top-1/2 grid -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm transition-transform duration-150 group-hover/img:scale-105 ${alignRight ? "size-5" : "size-9"}`}
                                >
                                    <Play className={`${alignRight ? "size-2.5" : "size-4"} translate-x-[0.5px] fill-current`} />
                                </span>
                                {hasCanvasNode ? (
                                    <button
                                        type="button"
                                        className="absolute right-1.5 top-1.5 grid size-7 cursor-pointer place-items-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition hover:bg-black/75 group-hover/img:opacity-100"
                                        title={item.name || t("agent.composer.mentions.selectResource")}
                                        aria-label={item.name || t("agent.composer.mentions.selectResource")}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            locateNode(item.id);
                                        }}
                                    >
                                        <Crosshair className="size-3.5" />
                                    </button>
                                ) : null}
                            </div>
                        );
                    }
                    return (
                        <div key={item.id} className={`group/img relative overflow-hidden rounded-lg ${alignRight ? "size-10" : multiAssistant ? "aspect-square w-full" : "size-[220px]"}`}>
                            <img
                                src={thumbnailUrl(item.url)}
                                alt={item.name}
                                title={t("agent.message.viewLarge")}
                                decoding="async"
                                className="size-full cursor-zoom-in object-cover"
                                draggable={false}
                                onClick={() => setPreviewUrl(item.url)}
                            />
                            {hasCanvasNode ? (
                                <button
                                    type="button"
                                    className="absolute right-1.5 top-1.5 grid size-7 place-items-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition hover:bg-black/75 group-hover/img:opacity-100"
                                    title={item.name || t("agent.composer.mentions.selectResource")}
                                    aria-label={item.name || t("agent.composer.mentions.selectResource")}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        locateNode(item.id);
                                    }}
                                >
                                    <Crosshair className="size-3.5" />
                                </button>
                            ) : null}
                        </div>
                    );
                })}
            </div>
            {previewUrl ? (
                <div className="hidden">
                    <Image src={previewUrl} alt={t("agent.message.attachmentPreview")} preview={{ visible: true, src: previewUrl, onVisibleChange: (visible) => !visible && setPreviewUrl(null) }} />
                </div>
            ) : null}
            {previewVideo ? (
                <Modal
                    open
                    centered
                    destroyOnHidden
                    footer={null}
                    width="min(840px, calc(100vw - 32px))"
                    title={previewVideo.name || t("assets.kinds.video", { defaultValue: "视频" })}
                    onCancel={() => setPreviewVideo(null)}
                >
                    <video
                        src={previewVideo.url}
                        controls
                        autoPlay
                        playsInline
                        className="max-h-[75vh] w-full rounded-lg bg-black"
                    />
                </Modal>
            ) : null}
        </>
    );
}

function toolCardState(title: string, text: string, detail?: unknown, isDark = false) {
    const raw = `${title} ${text} ${normalizeText(objectField(detail, "error"))}`;
    const lower = raw.toLowerCase();
    const status = String(objectField(detail, "status") || "").toLowerCase();
    const warn = isDark ? "#fbbf24" : "#d97706";
    const err = isDark ? "#f87171" : "#dc2626";
    const ok = isDark ? "#4ade80" : "#16a34a";
    const info = isDark ? "#60a5fa" : "#2f80ff";
    if (status === "noop" || /未生效|无需|没有找到|没有.*可|已存在/.test(raw)) return { label: tr("noEffect"), color: warn, icon: <CircleAlert className="size-4" />, isError: false };
    if (["declined", "rejected", "cancelled", "canceled"].includes(status) || /拒绝|取消/.test(raw)) return { label: tr("canceled"), color: err, icon: <XCircle className="size-4" />, isError: true };
    if (["failed", "error"].includes(status) || /失败|错误/.test(raw) || lower.includes("failed") || lower.includes("error")) return { label: tr("failed"), color: err, icon: <XCircle className="size-4" />, isError: true };
    if (["inprogress", "in_progress", "running", "started", "pending"].includes(status)) return { label: tr("running"), color: warn, icon: <LoaderCircle className="size-4 animate-spin" />, isError: false };
    if (["completed", "succeeded", "success"].includes(status) || /完成|成功/.test(raw)) return { label: tr("completed"), color: ok, icon: <CheckCircle2 className="size-4" />, isError: false };
    return { label: tr("recorded"), color: info, icon: <Wrench className="size-4" />, isError: false };
}

function toolIcon(kind: string | undefined, fallback: ReactNode) {
    if (kind === "search") return <Search className="size-4" />;
    if (kind === "file") return <FilePenLine className="size-4" />;
    if (kind === "plan") return <ListChecks className="size-4" />;
    return fallback;
}

function planCardState(plan: PlanDetail, completed: number, isDark = false) {
    const warn = isDark ? "#fbbf24" : "#d97706";
    const err = isDark ? "#f87171" : "#dc2626";
    const ok = isDark ? "#4ade80" : "#16a34a";
    const info = isDark ? "#60a5fa" : "#2f80ff";
    if (plan.status === "failed") return { label: tr("failed"), color: err };
    if (["interrupted", "cancelled", "canceled"].includes(plan.status)) return { label: tr("stopped"), color: warn };
    if (completed === plan.tasks.length) return { label: tr("completed"), color: ok };
    if (plan.status === "finished") return { label: tr("finished"), color: info };
    return { label: tr("running"), color: warn };
}

function planTaskState(status: string, muted: string, isDark = false) {
    if (status === "completed") return { label: tr("completed"), color: isDark ? "#4ade80" : "#16a34a", icon: <CheckCircle2 className="size-3.5" /> };
    if (status === "inProgress") return { label: tr("running"), color: isDark ? "#fbbf24" : "#d97706", icon: <LoaderCircle className="size-3.5 animate-spin" /> };
    return { label: tr("pending"), color: muted, icon: <Circle className="size-3.5" /> };
}

function planDetail(value: unknown): PlanDetail | null {
    if (!value || typeof value !== "object" || objectField(value, "kind") !== "todo") return null;
    const tasks = Array.isArray(objectField(value, "tasks"))
        ? (objectField(value, "tasks") as unknown[]).flatMap((item) => {
              const step = String(objectField(item, "step") || "").trim();
              return step ? [{ step, status: String(objectField(item, "status") || "pending") }] : [];
          })
        : [];
    if (!tasks.length) return null;
    const explanation = String(objectField(value, "explanation") || "").trim();
    return { status: String(objectField(value, "status") || "inProgress"), tasks, ...(explanation ? { explanation } : {}) };
}

function userDetail(value: unknown): UserDetail | null {
    if (!value || typeof value !== "object") return null;
    const detail = value as Record<string, unknown>;
    const rows = Array.isArray(detail.rows)
        ? detail.rows.flatMap((row) => {
              if (!row || typeof row !== "object") return [];
              const label = String((row as Record<string, unknown>).label || "");
              const value = String((row as Record<string, unknown>).value || "");
              return label && value ? [{ label, value }] : [];
          })
        : [];
    const files = Array.isArray(detail.files)
        ? detail.files.flatMap((file) => {
              if (!file || typeof file !== "object") return [];
              const path = String((file as Record<string, unknown>).path || "");
              return path ? [{ path, action: String((file as Record<string, unknown>).action || "") || undefined }] : [];
          })
        : [];
    const error = objectField(detail.error, "message");
    const output = typeof detail.output === "string" ? detail.output.trim() : typeof error === "string" ? error : "";
    if (!rows.length && !files.length && !output) return null;
    return { kind: typeof detail.kind === "string" ? detail.kind : undefined, status: typeof detail.status === "string" ? detail.status : undefined, rows, files, output };
}

function normalizeText(value: unknown) {
    if (typeof value === "string") return value.trim();
    if (value instanceof Error) return value.message;
    if (value == null) return "";
    return String(objectField(value, "message") || "");
}

function objectField(value: unknown, key: string) {
    return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function tr(key: string, options?: Record<string, unknown>) {
    return i18n.t(`agent.message.${key}`, options);
}
