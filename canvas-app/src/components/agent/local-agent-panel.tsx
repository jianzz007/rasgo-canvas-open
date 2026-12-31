import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { App, Button, Dropdown, Tooltip } from "antd";
import dayjs from "dayjs";
import { ArrowLeft, BookMarked, Bot, History, MoreHorizontal, Package, Palette, PanelRightClose, PlugZap, Plus, Sparkles, Terminal, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { canvasThemes } from "@/lib/canvas-theme";
import { upscaleDataUrl } from "@/lib/canvas/canvas-image-data";
import { imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { buildCanvasResourceReferences, buildComposerUploadReferences, resolveCanvasReferenceImages, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { readImageMeta } from "@/lib/image-utils";
import { buildNodeGenerationInputs } from "@/components/canvas/canvas-node-generation";
import { randomId } from "@/lib/utils";
import { uploadImage } from "@/services/image-storage";
import { estimateVideoPoints, fetchCreditLedger, fetchCredits, fetchPriceRules, formatTurnCreditDetail, summarizeTurnCreditCharges, videoEstimateFormulaLines } from "@/services/api/credits";
import { resolvedVideoDurationSeconds } from "@/lib/video/video-model-defaults";
import { requireLogin } from "@/stores/use-auth-modal-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { canvasModelsByCapability, dedupeOptionsByLabel, isModelHiddenViaGateway, modelOptionLabel, useConfigStore } from "@/stores/use-config-store";
import { useAgentSkillStore } from "@/stores/use-agent-skill-store";
import { useShallow } from "zustand/react/shallow";
import { useAgentStore, type AgentAttachment, type AgentBootstrapStatus, type AgentBudgetMode, type AgentCanvasContext, type AgentCanvasReference, type AgentChatItem, type AgentConversationState, type AgentModel, type AgentPendingApproval, type AgentPendingToolCall, type AgentPermissionMode, type AgentReasoningEffort, type AgentThreadSummary } from "@/stores/use-agent-store";
import { type CanvasAgentOp, type CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import { isSiteTool, runSiteTool } from "@/lib/agent/agent-site-tools";
import { executeWebAgentTool, isDestructiveWebToolCall, isVideoGenerationWebToolCall, isWebCanvasWriteTool, webAgentToolContract, type AgentAcceptedProposal } from "@/lib/agent/agent-tools";
import {
    deleteWebThreads,
    hasPersistedThreadContent,
    loadWebThreads,
    resolveBudget,
    resolveWebTextModel,
    runWebAgentTurn,
    sanitizeMessagesForPersistence,
    saveWebThread,
    stripLegacyLinkNoise,
    subscribeWebThreadsSynced,
    TURN_IMAGE_LIMIT,
    webTextModelOptions,
    type WebAgentThreadRecord,
} from "@/lib/agent/web-agent-runtime";
import { buildDocInjection, DOC_INJECTION_MARKER, parseDocumentFile, type ParsedDocument } from "@/lib/agent/doc-parse";
import { applyVideoConfirmOverrides, type VideoConfirmOverrides } from "@/lib/agent/media-aspect-inherit";
import { buildProposalExecutionText, consumeAcceptedProposal, proposalTextIntent } from "@/lib/agent/proposal-recovery";
import { exportDiagnosticsAsMarkdown, exportThreadAsMarkdown } from "@/lib/agent/thread-export";
import { emitCanvasEvent, onCanvasEvent } from "@/lib/canvas/canvas-event-bus";
import { acknowledgeCodexHistory, activateAgentClient, AgentApiError, discoverAgentConfig, fetchAgentJson, interruptCodexTurn, postCodexApproval, postState, postToolResult } from "@/services/api/canvas-agent";
import { AgentChatTimeline, AgentTaskProgress } from "./agent-chat";
import { AgentChatComposer, type AgentModelConfig } from "./agent-chat-composer";
import { AgentConnectView } from "./agent-connect-view";
import {
    activityDeltaFallback,
    activityDetail,
    activityKind,
    activityPlaceholder,
    agentAttachmentToChatAttachment,
    agentErrorView,
    attachmentPayloadBytes,
    compactText,
    eventUsage,
    formatAgentActivity,
    formatAgentEvent,
    formatAgentEventLog,
    formatAgentPlan,
    formatBytes,
    bindPendingTurnMessages,
    isCanvasWriteTool,
    isConnectionErrorMessage,
    isCurrentThreadEvent,
    isReasoningSummary,
    mergeAgentMessages,
    mergeStreamText,
    normalizeHistoryMessages,
    normalizeText,
    parseEventData,
    canvasReferenceSection,
    promptWithAttachments,
    promptWithCanvasReferences,
    reasoningActivityText,
    registerLiveAgentTurn,
    scopeChatItem,
    stringText,
    toolName,
    turnPlanStatus,
    upsertAgentMessage,
    type AgentEventItem,
    type AgentEventPayload,
} from "./agent-event-formatters";
import { AgentHistoryView } from "./agent-history-view";
import { AgentLogView } from "./agent-log-view";
import { AgentMemoryView } from "./agent-memory-view";
import { AgentBrandKitView } from "./agent-brand-kit-view";
import { AgentSkillsView } from "./agent-skills-view";
import { AgentSkillPackView } from "./agent-skill-pack-view";
import { listAllSkills } from "@/lib/agent/agent-memory";
import { resolveSkillInvocation } from "@/lib/agent/skill-invocation";

const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_PAYLOAD_BYTES = 28 * 1024 * 1024;
const MESSAGE_PREVIEW_LONG_EDGE = 192;
const MESSAGE_PREVIEW_MAX_LENGTH = 500_000;
const DEFAULT_AGENT_URL = "http://127.0.0.1:17372";
const AGENT_PROTOCOL_VERSION = 6;
const HISTORY_RETRY_DELAYS_MS = [0, 150, 350, 700, 1200];
const AGENT_REASONING_EFFORTS = new Set<AgentReasoningEffort>(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const rt = (key: string, options?: Record<string, unknown>) => i18n.t(`agent.runtime.${key}`, options);

type AgentWorkspace = { workspacePath: string; activeThreadId?: string };
type AgentThreadsResponse = { ok?: boolean; workspace?: AgentWorkspace; conversation?: AgentConversationState; data?: AgentThreadSummary[] };
type AgentThreadResponse = { ok?: boolean; workspace?: AgentWorkspace; conversation?: AgentConversationState; thread?: AgentThreadSummary; messages?: AgentChatItem[]; settledTurnIds?: string[]; historyReady?: boolean };
type AgentWorkspaceResponse = { ok?: boolean; workspace?: AgentWorkspace; conversation?: AgentConversationState };
type AgentTurnResponse = { ok?: boolean; threadId?: string };
type AgentModelsResponse = { ok?: boolean; data?: AgentModel[] };
type AgentCodexState = { busy?: boolean; threadId?: string; turnId?: string };
type AgentHelloEvent = { ok?: boolean; protocolVersion?: number; clientId?: string; workspace?: { activeThreadId?: string }; conversation?: AgentConversationState; codex?: AgentCodexState; pendingApprovals?: AgentPendingApproval[] };
type AgentWorkspaceEvent = { activeThreadId?: string; threadId?: string; sourceClientId?: string; emptyThread?: boolean; draftThread?: boolean; conversation?: AgentConversationState };
type AgentChatEvent = { threadId?: string; turnId?: string; sourceClientId?: string; replayed?: boolean; message?: AgentChatItem };
type AgentBootstrapEvent = { type?: "codex.preparing" | "codex.prepare_failed" | "mcp.startup" | "mcp.complete"; phase?: "preheat" | "runtime"; threadId?: string; name?: string; status?: "starting" | "ready" | "failed" | "cancelled"; error?: string | null; failureReason?: string | null };
type AgentClientGlobal = typeof globalThis & { __infiniteCanvasAgentClientIdPromise?: Promise<string> };

function authoritativeHistoryTurnKeys(threadId: string, settledTurnIds: string[]) {
    return new Set(settledTurnIds.map((turnId) => `${threadId}\0${turnId}`));
}

function agentErrorState(error: unknown) {
    return error instanceof AgentApiError ? (error.response as { state?: AgentConversationState }).state : undefined;
}

function conversationBootstrapView(conversation: AgentConversationState) {
    const mcpStartupStatuses: Record<string, AgentBootstrapStatus> = Object.fromEntries(Object.entries(conversation.mcpStatuses).map(([name, item]) => {
        const view: AgentBootstrapStatus = item.status === "starting"
            ? { key: `mcp:${name}:starting`, text: rt("mcpStarting", { name }), detail: rt("mcpConnecting"), status: "running" }
            : item.status === "ready"
                ? { key: `mcp:${name}:ready`, text: rt("mcpReadyNamed", { name }), detail: rt("toolsReady"), status: "ready" }
                : { key: `mcp:${name}:${item.status}`, text: rt(item.status === "failed" ? "mcpFailedNamed" : "mcpCanceledNamed", { name }), detail: item.error || rt("toolInitFailed"), status: "error" };
        return [name, view];
    }));
    const services = Object.values(mcpStartupStatuses);
    const pending = services.filter((item) => item.status === "running").length;
    const bootstrapStatus: AgentBootstrapStatus | null = conversation.status === "idle" || conversation.status === "preparing"
        ? services.length
            ? { key: "mcp:starting", text: rt("mcpServicesStarting"), detail: pending ? rt("toolServicesPending", { count: pending }) : rt("checkingToolServices"), status: "running" }
            : { key: "codex:preparing", text: rt("conversationInitializing"), detail: rt("conversationCreating"), status: "running" }
        : conversation.status === "warning"
            ? { key: "mcp:warning", text: rt("someMcpFailed"), detail: rt("remainingToolsReady"), status: "error" }
            : conversation.status === "failed"
                ? { key: "codex:prepare_failed", text: rt("conversationInitFailed"), detail: conversation.error || rt("conversationCreateFailed"), status: "error" }
                : conversation.status === "ready"
                    ? services.length
                        ? { key: "mcp:ready", text: rt("mcpServicesReady", { count: services.length }), detail: rt("toolsReady"), status: "ready" }
                        : null
                    : null;
    return { bootstrapStatus, mcpStartupStatuses };
}

// 模块级跨路由共享：从 /canvas/:id 返回首页时 UserLayout 会卸载 LocalAgentPanel，
// 但全局 useAgentStore 与进行中的 runWebAgentTurn 仍在运行。把线程↔画布归属与
// AbortController 提到模块级，避免重挂后误判「不属于本画布」清空会话或无法点「停止」。
const sharedWebThreadCanvasMap = new Map<string, string>();
let sharedWebThreadUserId = "";
let sharedWebAbortController: AbortController | null = null;

export function LocalAgentPanel({ embedded, headless, autoConnect, borderless, composerOnly, onInterceptSubmit, mentionScope = "canvas" }: { embedded?: boolean; headless?: boolean; autoConnect?: boolean; borderless?: boolean; composerOnly?: boolean; onInterceptSubmit?: (prompt: string) => void; /** @ 候选来源：canvas=画布素材（画布页面板原行为）；uploads=输入框上传的素材（首页三模式）。 */ mentionScope?: "canvas" | "uploads" }) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { message, modal } = App.useApp();
    const [searchParams] = useSearchParams();
    const navigate = useNavigate();
    // Field-level selectors with useShallow rerender only when these fields change.
    // canvasContext is intentionally excluded because project updates it every frame during dragging and resizing.
    // The panel uses it only for ref synchronization and debounced postState calls, never during rendering.
    // Subscribing here would rerender the panel every frame and amplify the #185 crash, so it is observed imperatively below.
    const { width, url, token, connected, enabled, engine, webModel, agentImageModel, agentVideoModel, prompt, autoSubmitTick, attachments, sending, waiting, tokenUsage, eventLogs, threads, activeThreadId, workspacePath, loadingThreads, activeTab, confirmTools, permissionMode, webBudgetMode, models, model, reasoningEffort, activity, conversation, connectError, pendingTool, pendingApprovals } = useAgentStore(
        useShallow((state) => ({
            width: state.width,
            url: state.url,
            token: state.token,
            connected: state.connected,
            enabled: state.enabled,
            engine: state.engine,
            webModel: state.webModel,
            agentImageModel: state.agentImageModel,
            agentVideoModel: state.agentVideoModel,
            prompt: state.prompt,
            autoSubmitTick: state.autoSubmitTick,
            attachments: state.attachments,
            sending: state.sending,
            waiting: state.waiting,
            tokenUsage: state.tokenUsage,
            eventLogs: state.eventLogs,
            threads: state.threads,
            activeThreadId: state.activeThreadId,
            workspacePath: state.workspacePath,
            loadingThreads: state.loadingThreads,
            activeTab: state.activeTab,
            confirmTools: state.confirmTools,
            permissionMode: state.permissionMode,
            webBudgetMode: state.webBudgetMode,
            models: state.models,
            model: state.model,
            reasoningEffort: state.reasoningEffort,
            activity: state.activity,
            conversation: state.conversation,
            connectError: state.connectError,
            pendingTool: state.pendingTool,
            pendingApprovals: state.pendingApprovals,
        })),
    );
    const setAgentState = useAgentStore((state) => state.setAgentState);
    // 首页三模式（mentionScope="uploads"）的 @ 只认输入框自己上传的素材：首页没有画布，
    // 按画布快照给候选列出来的是上一次那张画布的节点，选中后既解析不到字节也改不掉引用。
    const composerMentions = useMemo(() => (mentionScope === "uploads" ? buildComposerUploadReferences(attachments) : undefined), [attachments, mentionScope]);
    const composerPlaceholderKey = mentionScope === "uploads" ? "agent.panel.placeholderUploads" : "agent.panel.placeholder";
    const conversationReady = conversation.status === "ready" || conversation.status === "warning";
    const conversationBusy = conversation.status === "preparing" || conversation.status === "running";
    const closePanel = useAgentStore((state) => state.closePanel);
    const pushMessage = useAgentStore((state) => state.addMessage);
    const pushEventLog = useAgentStore((state) => state.addEventLog);
    const clearEventLogs = useAgentStore((state) => state.clearEventLogs);
    const loadSkills = useAgentSkillStore((state) => state.loadSkills);
    const clearSkillSelection = useAgentSkillStore((state) => state.clearSelection);
    const skillCount = useAgentSkillStore((state) => state.skills.length);
    const messageCount = useAgentStore((state) => state.messages.length);
    const canvasContextRef = useRef<AgentCanvasContext | null>(useAgentStore.getState().canvasContext);
    const confirmToolsRef = useRef(confirmTools);
    const pendingToolRef = useRef<AgentPendingToolCall | null>(null);
    const autoConnectRef = useRef(false);
    const sendPromptRef = useRef<(() => Promise<void>) | null>(null);
    const connectedRef = useRef(false);
    // 最近一次成功拉到的桥接历史。历史是「web 会话 + 桥接会话」的统一列表，桥接关闭只是
    // 拉不到新的，不该把已经拿到的桥接条目从列表里抹掉 —— 断连时并入这份缓存。
    const bridgeThreadsRef = useRef<AgentThreadSummary[]>([]);
    const errorLoggedRef = useRef(false);
    const attachmentUrlsRef = useRef(new Set<string>());
    const clientIdRef = useRef("");
    const [clientReady, setClientReady] = useState(false);
    const loadThreadsSequenceRef = useRef(0);
    const threadMessagesRef = useRef(new Map<string, AgentChatItem[]>());
    const authoritativeHistoryTurnsRef = useRef(new Set<string>());
    const liveTurnKeysRef = useRef(new Set<string>());
    const threadOperationRef = useRef(0);
    const threadOperationSequenceRef = useRef(0);
    // 模式二（画布模型）：中断控制器、写操作确认回调、本地线程缓存与桥接线程记忆。
    const webAbortRef = useRef<AbortController | null>(null);
    const webConfirmResolverRef = useRef<((approved: boolean) => void) | null>(null);
    const webThreadMessagesRef = useRef(new Map<string, AgentChatItem[]>());
    // ⑤ 本会话总是允许集合：存「工具名」或「组名:generation / 组名:canvas」（request 档勾选后同类不再问）。
    // 仅内存，刷新即失效——「总是允许」的生命周期就该是一个会话。
    const webAlwaysAllowRef = useRef(new Set<string>());
    // ⑦ 双闸触顶询问：null = 没在问；否则挂起等待用户点「继续跑 / 收尾总结」。
    const [budgetPrompt, setBudgetPrompt] = useState<{ rounds: number; contextChars: number; kind: "rounds" | "context" } | null>(null);
    const budgetPromptResolverRef = useRef<((decision: boolean | null) => void) | null>(null);
    const bridgeThreadIdRef = useRef("");
    const endpoint = useMemo(() => url.trim().replace(/\/$/, ""), [url]);
    const urlAgentAutoConnect = searchParams.has("agentUrl") && searchParams.has("agentToken");
    const location = useLocation();
    // 面板内 useLocation 的 pathname 已剥离 /canvas/ 前缀，形如 /canvas/:id；
    // 排除工作台保留路由名，仅项目页返回画布 id。
    const canvasId = useMemo(() => {
        const match = /^\/canvas\/([^/]+)/.exec(location.pathname);
        const reserved = new Set(["prompts", "assets", "config", "image", "video", "canvas", "login"]);
        const id = match?.[1];
        return id && !reserved.has(id) ? decodeURIComponent(id) : "";
    }, [location.pathname]);
    // 桥接开关（管理员统一控制）：关闭时下面所有连接相关入口、自动连接、SSE、提示一并关掉。
    const bridgeEnabled = useConfigStore((state) => state.config.bridgeModeEnabled !== false);
        const configTextModel = useConfigStore((state) => state.config.textModel);
    const configChannels = useConfigStore((state) => state.config.channels);
    const fullConfig = useConfigStore((state) => state.config);
    const webReady = engine === "web" ? Boolean(resolveWebTextModel()) : false;
    const effectiveWebModel = useMemo(() => (engine === "web" ? resolveWebTextModel() : null), [engine, webModel, configTextModel, configChannels]);
    // 传当前生效值：它可能正是被去重掉的那条（内置网关与自定义渠道同名），不保留会让选中态掉到别的条目上。
    const webModelOptions = useMemo(() => (engine === "web" ? webTextModelOptions(webModel || effectiveWebModel?.value) : []), [engine, configChannels, configTextModel, webModel, effectiveWebModel]);
    // 网关里被隐藏的模型（管理员关掉渠道/条目）：面板里钉选的模型（localStorage）同步清掉、回落管理员默认
    // —— 与「关了就是不显示」同口径，否则「界面选不到、实际还在用」。三类钉选统一处理。
    // 判据必须是「确认被隐藏」（isModelHiddenViaGateway），不能用「不在下拉里」：
    // 渠道未水合/网关未同步的加载窗口里选项天然不全，按缺席清会把用户钉的合法模型误清掉。
    useEffect(() => {
        if (engine !== "web") return;
        const pinned: Array<[string, string, () => void]> = [
            [webModel, "infinite-canvas:agent-web-model", () => setAgentState({ webModel: "" })],
            [agentImageModel, "infinite-canvas:agent-image-model", () => setAgentState({ agentImageModel: "" })],
            [agentVideoModel, "infinite-canvas:agent-video-model", () => setAgentState({ agentVideoModel: "" })],
        ];
        for (const [value, key, clear] of pinned) {
            if (!value || !isModelHiddenViaGateway(fullConfig, value)) continue;
            localStorage.removeItem(key);
            clear();
        }
    }, [engine, webModel, agentImageModel, agentVideoModel, fullConfig, setAgentState]);
    // 画布生图成功 → 补回 agent 消息卡片（2026-10-29）：轮次结束后用户在画布上手动重试失败节点、
    // 或任何画布侧补产成功时，把该节点的图挂回本轮记录了 generationNodeIds 的最新一条 assistant
    // 消息（失败节点原本来就没有卡，补产成功即补上；同节点再生成则覆盖旧卡）。按画布快照节点序
    // 插入，保持与 orderedAttachments 同一套排序约定。
    useEffect(() => {
        if (composerOnly) return;
        const unsubscribe = onCanvasEvent("agent:node-image-ready", (payload) => {
            const { nodeId, url, width, height, mimeType, title } = (payload || {}) as { nodeId?: string; url?: string; width?: number; height?: number; mimeType?: string; title?: string };
            if (!nodeId || !url) return;
            const state = useAgentStore.getState();
            const threadId = state.activeThreadId;
            if (!threadId) return;
            const messages = state.messages;
            let index = -1;
            for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
                const message = messages[cursor];
                if (message.role === "assistant" && (message.threadId === threadId || !message.threadId) && message.generationNodeIds?.includes(nodeId)) {
                    index = cursor;
                    break;
                }
            }
            if (index < 0) return;
            const target = messages[index];
            const nodes = state.canvasContext?.snapshot.nodes || [];
            const order = new Map(nodes.map((node, nodeIndex) => [node.id, nodeIndex]));
            const attachment = { id: nodeId, name: nodes.find((node) => node.id === nodeId)?.title || title || i18n.t("agent.web.generatedImage"), url, type: mimeType || "image/png", width, height };
            const merged = [...(target.attachments || []).filter((item) => item.id !== nodeId), attachment].sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
            setAgentState({ messages: messages.map((message, messageIndex) => (messageIndex === index ? { ...message, attachments: merged } : message)) });
            // 轮次早已结束，这次补卡是唯一落库时机：不补的话刷新后又回到 5 张。
            const scoped = sanitizeMessagesForPersistence(
                useAgentStore.getState().messages.filter((message) => !message.threadId || message.threadId === threadId),
                i18n.t("agent.message.thinkingDone"),
            );
            const resolvedCanvasId = state.canvasContext?.snapshot.projectId || canvasId || undefined;
            if (resolvedCanvasId) threadCanvasRef.current.set(threadId, resolvedCanvasId);
            webThreadMessagesRef.current.set(threadId, scoped);
            void saveWebThread({ id: threadId, preview: "", messages: scoped, canvasId: resolvedCanvasId });
        });
        return () => {
            unsubscribe();
        };
    }, [canvasId, composerOnly]);
    useEffect(() => {
        let disposed = false;
        void acquireAgentClientId().then((clientId) => {
            if (!disposed) {
                clientIdRef.current = clientId;
                setClientReady(true);
            }
        });
        return () => { disposed = true; };
    }, []);
    const loadThreadSnapshot = useCallback(async (threadId: string, sequence: number, response?: AgentThreadResponse, expectedTurnId = "") => {
        let thread = response;
        let lastError: unknown;
        for (const delayMs of HISTORY_RETRY_DELAYS_MS) {
            if (delayMs) await delay(delayMs);
            if (sequence !== loadThreadsSequenceRef.current || useAgentStore.getState().activeThreadId !== threadId) return false;
            try {
                thread ||= await fetchAgentJson<AgentThreadResponse>(endpoint, token, `/agent/codex/threads/${encodeURIComponent(threadId)}`);
                lastError = undefined;
            } catch (error) {
                lastError = error;
                thread = undefined;
                continue;
            }
            const history = normalizeHistoryMessages(thread.messages || []);
            const latest = useAgentStore.getState();
            if (sequence !== loadThreadsSequenceRef.current || latest.activeThreadId !== threadId) return false;
            const historyTurns = authoritativeHistoryTurnKeys(threadId, thread.settledTurnIds || []);
            const hasExpectedTurn = !expectedTurnId || historyTurns.has(`${threadId}\0${expectedTurnId}`);
            historyTurns.forEach((key) => liveTurnKeysRef.current.delete(key));
            if (latest.activeTurnId) liveTurnKeysRef.current.add(`${threadId}\0${latest.activeTurnId}`);
            authoritativeHistoryTurnsRef.current = historyTurns;
            const messages = mergeAgentMessages(history, latest.messages, threadId, liveTurnKeysRef.current);
            threadMessagesRef.current.set(threadId, messages);
            setAgentState({ messages, connectError: "" });
            const coveredTurnIds = [...historyTurns].map((key) => key.slice(threadId.length + 1));
            if (coveredTurnIds.length) void acknowledgeCodexHistory(endpoint, token, threadId, coveredTurnIds).catch(() => undefined);
            if (hasExpectedTurn && (thread.historyReady !== false || Boolean(expectedTurnId))) return true;
            thread = undefined;
        }
        if (lastError) throw lastError;
        return false;
    }, [endpoint, setAgentState, token]);
    const applyWorkspaceChange = useCallback((data: AgentWorkspaceEvent) => {
        const nextThreadId = data.activeThreadId ?? data.threadId ?? "";
        const current = useAgentStore.getState();
        const threadChanged = current.activeThreadId !== nextThreadId;
        const emptyThread = Boolean(data.emptyThread || data.draftThread);
        const pendingMessage = [...current.messages].reverse().find((item) => item.role === "user" && !item.turnId);
        const keepPendingMessage = Boolean(
            data.emptyThread
            && pendingMessage
            && (current.sending || current.waiting)
            && (!data.sourceClientId || data.sourceClientId === clientIdRef.current),
        );
        if (threadChanged && current.activeThreadId) {
            const messages = keepPendingMessage ? current.messages.filter((item) => item.id !== pendingMessage!.id) : current.messages;
            threadMessagesRef.current.set(current.activeThreadId, messages);
        }
        if (emptyThread && nextThreadId) threadMessagesRef.current.delete(nextThreadId);
        if (threadChanged || emptyThread) {
            loadThreadsSequenceRef.current += 1;
            authoritativeHistoryTurnsRef.current.clear();
            liveTurnKeysRef.current.clear();
        }
        const messages = keepPendingMessage
            ? [scopeChatItem(pendingMessage!, nextThreadId, "")]
            : emptyThread ? []
                : threadChanged ? threadMessagesRef.current.get(nextThreadId) || []
                    : current.messages;
        pendingToolRef.current = null;
        setAgentState({
            activeThreadId: nextThreadId,
            activeTurnId: threadChanged || emptyThread ? "" : current.activeTurnId,
            messages,
            tokenUsage: threadChanged || emptyThread ? null : current.tokenUsage,
            pendingTool: null,
            pendingApprovals: threadChanged || emptyThread ? [] : current.pendingApprovals,
        });
        return loadThreadsSequenceRef.current;
    }, [setAgentState]);
    const applyConversationState = useCallback((next: AgentConversationState, force = false) => {
        const current = useAgentStore.getState();
        if (!next?.revision || !force && next.revision <= current.conversation.revision) return false;
        const conversationChanged = next.conversationId !== current.conversation.conversationId;
        if (conversationChanged || next.threadId !== current.activeThreadId) {
            applyWorkspaceChange({
                activeThreadId: next.threadId,
                emptyThread: conversationChanged || !current.activeThreadId,
                draftThread: next.status === "preparing",
                sourceClientId: next.sourceClientId,
            });
        }
        setAgentState({ conversation: next, ...conversationBootstrapView(next) });
        return true;
    }, [applyWorkspaceChange, setAgentState]);
    const loadThreads = useCallback(async (skipHistory = false, expectedTurnId = "") => {
        if (!connectedRef.current && !useAgentStore.getState().connected) return;
        let sequence = ++loadThreadsSequenceRef.current;
        setAgentState({ loadingThreads: true });
        try {
            const data = await fetchAgentJson<AgentThreadsResponse>(endpoint, token, `/agent/codex/threads`);
            if (sequence !== loadThreadsSequenceRef.current) return;
            if (data.conversation) {
                applyConversationState(data.conversation);
                sequence = loadThreadsSequenceRef.current;
            }
            const current = useAgentStore.getState();
            const currentThreadId = current.activeThreadId || data.workspace?.activeThreadId || "";
            if (!data.conversation && currentThreadId !== current.activeThreadId) sequence = applyWorkspaceChange({ activeThreadId: currentThreadId });
            if (sequence !== loadThreadsSequenceRef.current || useAgentStore.getState().activeThreadId !== currentThreadId) return;
            // 统一历史：桥线程与本地线程合并展示，避免模式切换时互相覆盖
            const localRecords = await loadWebThreads();
            if (sequence !== loadThreadsSequenceRef.current) return;
            localRecords.forEach((record) => webThreadMessagesRef.current.set(record.id, record.messages));
            const merged = [
                ...localRecords.map(({ id, preview, createdAt, updatedAt }) => ({ id, preview, createdAt, updatedAt })),
                ...(data.data || []),
            ].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
            setAgentState({ threads: merged, workspacePath: data.workspace?.workspacePath || "" });
            if (currentThreadId && !skipHistory) {
                await loadThreadSnapshot(currentThreadId, sequence, undefined, expectedTurnId);
            } else {
                authoritativeHistoryTurnsRef.current.clear();
                liveTurnKeysRef.current.clear();
            }
        } catch (error) {
            addEventLog(rt("historyReadFailed"), error);
        } finally {
            // 复位不再要求 sequence 一致：reset 换线程会凭空递增 sequence 而不伴随新加载，
            // 旧条件会让 loadingThreads 永久卡 true（连带阻塞发送）。线程操作期间除外。
            if (!threadOperationRef.current) setAgentState({ loadingThreads: false });
        }
    }, [applyConversationState, applyWorkspaceChange, endpoint, loadThreadSnapshot, setAgentState, token]);
    // Imperatively subscribe to canvasContext to keep the ref current and debounce snapshot reports without rerendering the panel.
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const unsubscribe = useAgentStore.subscribe((state) => {
            if (state.canvasContext === canvasContextRef.current) return;
            canvasContextRef.current = state.canvasContext;
            if (!useAgentStore.getState().connected) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => void postState(endpoint, token, clientIdRef.current, canvasContextRef.current?.snapshot || null), 300);
        });
        return () => {
            unsubscribe();
            if (timer) clearTimeout(timer);
        };
    }, [endpoint, token]);
    useEffect(() => {
        confirmToolsRef.current = confirmTools;
    }, [confirmTools]);
    useEffect(() => {
        pendingToolRef.current = pendingTool;
    }, [pendingTool]);
    useEffect(() => () => attachmentUrlsRef.current.forEach((url) => URL.revokeObjectURL(url)), []);

    useEffect(() => {
        // 桥接关闭时**根本不建这条 SSE 连接**：只靠 `enabled` 不够 —— 只要 store 里还留着
        // 上一轮的 url/token，任何一处把它置回 enabled 都会重新连上，进而弹出「已连接 / 连接失败」。
        // 用户明确要求关闭后连提示都不该出现，所以这里再加一道闸门。
        if (!bridgeEnabled) return;
        if (!clientReady || !enabled || !token.trim()) return;
        localStorage.setItem("canvas-agent-url", endpoint);
        localStorage.setItem("canvas-agent-token", token);
        const clientId = clientIdRef.current;
        let disposed = false;
        let protocolRejected = false;
        let eventQueue = Promise.resolve();
        const isCurrentConnection = () => !disposed && clientIdRef.current === clientId;
        const enqueueEvent = (task: () => void | Promise<void>) => {
            eventQueue = eventQueue.then(async () => {
                if (isCurrentConnection()) await task();
            }).catch((error) => {
                if (isCurrentConnection()) addEventLog(rt("conversationSyncFailed"), error);
            });
        };
        const source = new EventSource(`${endpoint}/events?token=${encodeURIComponent(token)}&clientId=${encodeURIComponent(clientId)}`);
        source.addEventListener("hello", (event) => {
            if (!isCurrentConnection()) return;
            const hello = parseEventData<AgentHelloEvent>(event);
            if (hello?.protocolVersion !== AGENT_PROTOCOL_VERSION) {
                const text = rt("agentOutdated");
                protocolRejected = true;
                source.close();
                connectedRef.current = false;
                setAgentState({ enabled: false, connected: false, waiting: false, sending: false, activity: rt("restartRequired"), connectError: text, silentConnect: false, pendingTool: null, pendingApprovals: [] });
                useAgentSkillStore.getState().reset();
                addEventLog(rt("versionMismatch"), text, hello);
                if (!headless && bridgeEnabled) message.error(text);
                return;
            }
            const codex = hello?.codex;
            const busy = Boolean(codex?.busy);
            const nextThreadId = hello?.conversation?.threadId ?? hello?.workspace?.activeThreadId ?? useAgentStore.getState().activeThreadId;
            if (hello?.conversation) applyConversationState(hello.conversation, true);
            else applyWorkspaceChange({ activeThreadId: nextThreadId });
            const current = useAgentStore.getState();
            const nextTurnId = codex?.threadId === nextThreadId ? codex.turnId ?? "" : "";
            if (nextTurnId) liveTurnKeysRef.current.add(`${nextThreadId}\0${nextTurnId}`);
            const activeTurnId = busy ? nextTurnId : "";
            const pendingApprovals = busy ? (hello?.pendingApprovals || []).filter((item) => !item.threadId || item.threadId === nextThreadId) : [];
            const messages = activeTurnId
                ? bindPendingTurnMessages(current.messages.filter((item) => !isConnectionErrorMessage(item)), nextThreadId, activeTurnId)
                : current.messages.filter((item) => !isConnectionErrorMessage(item));
            errorLoggedRef.current = false;
            connectedRef.current = true;
            setAgentState({
                connected: true,
                activity: pendingApprovals.length ? rt("awaitingApproval") : busy ? rt("codexRunning") : rt("connected"),
                waiting: busy,
                sending: false,
                connectError: "",
                silentConnect: false,
                activeThreadId: nextThreadId,
                activeTurnId,
                messages,
                pendingApprovals,
            });
            // 桥接模式关闭时不弹「本地 Agent 已连接」：连接入口本已被门控，这条是兜底，
            // 防止任何旁路（手动/历史恢复等）连上后仍提示本机桥接状态。
            if (!headless && bridgeEnabled) message.success(rt("localAgentConnected"));
            void postState(endpoint, token, clientId, canvasContextRef.current?.snapshot || null);
            if (document.visibilityState === "visible" && document.hasFocus()) void activateAgentClient(endpoint, token, clientId);
            if (!busy && !nextThreadId && (!hello?.conversation || hello.conversation.status === "idle")) {
                void fetchAgentJson<AgentWorkspaceResponse>(endpoint, token, "/agent/codex/threads/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId, permissionMode }) })
                    .then((result) => result.conversation && applyConversationState(result.conversation))
                    .catch((error) => {
                        const state = agentErrorState(error);
                        if (state) applyConversationState(state);
                        addEventLog(rt("conversationInitFailed"), error);
                    });
            }
        });
        source.addEventListener("codex_state", (event) => {
            const data = parseEventData<AgentCodexState>(event);
            if (!data) return;
            enqueueEvent(async () => {
                const busy = Boolean(data.busy);
                const current = useAgentStore.getState();
                const appliesToCurrentThread = !data.threadId || data.threadId === current.activeThreadId;
                if (!appliesToCurrentThread) return;
                const turnId = data.turnId || current.activeTurnId;
                if (turnId) liveTurnKeysRef.current.add(`${current.activeThreadId}\0${turnId}`);
                const activeTurnId = busy ? turnId : "";
                const messages = activeTurnId ? bindPendingTurnMessages(current.messages, current.activeThreadId, activeTurnId) : current.messages;
                setAgentState({
                    activity: busy ? rt("codexRunning") : current.activity === rt("processingFailed") ? rt("processingFailed") : rt("completed"),
                    waiting: busy,
                    sending: false,
                    activeTurnId,
                    messages,
                });
                if (!busy && current.waiting) void loadThreads(false, turnId);
            });
        });
        source.addEventListener("tool_call", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<AgentPendingToolCall>(event);
            if (data) void handleToolCall(endpoint, token, data);
        });
        source.addEventListener("codex_approval", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<AgentPendingApproval>(event);
            if (!data || !isCurrentThreadEvent(data)) return;
            setAgentState({ pendingApprovals: [...useAgentStore.getState().pendingApprovals.filter((item) => item.requestId !== data.requestId), data], activity: rt("awaitingApproval") });
            addEventLog(rt("awaitingApproval"), data.reason || data.method, data);
        });
        source.addEventListener("codex_approval_resolved", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<{ requestId?: string; decision?: "accept" | "acceptForSession" | "decline" | "cancel" }>(event);
            if (!data?.requestId) return;
            const current = useAgentStore.getState();
            const approval = current.pendingApprovals.find((item) => item.requestId === data.requestId);
            const pendingApprovals = current.pendingApprovals.filter((item) => item.requestId !== data.requestId);
            setAgentState({ pendingApprovals, activity: approvalActivity(pendingApprovals, current.waiting, current.activity) });
            const decision = data.decision || approval?.deciding;
            if (approval && decision) addEventLog(rt(decision === "accept" || decision === "acceptForSession" ? "approvalGranted" : "approvalCanceled"), approval.reason || approval.method, approval);
        });
        source.addEventListener("agent_event", (event) => {
            const data = parseEventData<AgentEventPayload>(event);
            if (data) enqueueEvent(() => {
                if (!isCurrentThreadEvent(data)) return;
                const shouldProcess = registerLiveAgentTurn(data, authoritativeHistoryTurnsRef.current, liveTurnKeysRef.current);
                if (data.type !== "usage.updated" && !shouldProcess) return;
                return handleAgentEvent(data);
            });
        });
        source.addEventListener("agent_bootstrap", (event) => {
            const data = parseEventData<AgentBootstrapEvent>(event);
            if (!data?.type) return;
            if (data.type === "codex.preparing") {
                addEventLog(rt("conversationInitializing"), rt("conversationCreating"), data);
                return;
            }
            if (data.type === "codex.prepare_failed") {
                addEventLog(rt("conversationInitFailed"), data.error, data);
                return;
            }
            if (data.type === "mcp.complete") {
                addEventLog(rt("mcpStatusComplete"), rt("mcpListRead"), data);
                return;
            }
            if (!data.name || !data.status) return;
            const label = data.name;
            const status = data.status === "starting"
                ? { text: rt("mcpStarting", { name: label }), detail: rt("mcpConnecting"), status: "running" as const }
                : data.status === "ready"
                    ? { text: rt("mcpReadyNamed", { name: label }), detail: rt("toolsReady"), status: "ready" as const }
                    : data.status === "failed"
                        ? { text: rt("mcpFailedNamed", { name: label }), detail: data.error || rt("toolInitFailed"), status: "error" as const }
                        : { text: rt("mcpCanceledNamed", { name: label }), detail: rt("toolInitCanceled"), status: "error" as const };
            addEventLog(status.text, status.detail, data);
        });
        source.addEventListener("conversation_changed", (event) => {
            const data = parseEventData<AgentConversationState>(event);
            if (data) enqueueEvent(() => { applyConversationState(data); });
        });
        source.addEventListener("workspace_changed", (event) => {
            const data = parseEventData<AgentWorkspaceEvent>(event);
            if (!data) return;
            enqueueEvent(() => {
                if (data.conversation) applyConversationState(data.conversation);
                else applyWorkspaceChange(data);
                if (!data.draftThread) void loadThreads(Boolean(data.emptyThread));
            });
        });
        source.addEventListener("chat_message", (event) => {
            const data = parseEventData<AgentChatEvent>(event);
            if (!data?.message) return;
            enqueueEvent(() => {
                if (!isCurrentThreadEvent(data)) return;
                if (!registerLiveAgentTurn(data, authoritativeHistoryTurnsRef.current, liveTurnKeysRef.current)) return;
                const current = useAgentStore.getState();
                const threadId = data.threadId || data.message!.threadId || current.activeThreadId;
                const turnId = data.turnId ?? data.message!.turnId ?? "";
                const clientMessageId = data.message!.clientMessageId || data.message!.itemId || data.message!.id;
                if (current.activeThreadId !== threadId) return;
                const next = scopeChatItem(data.message!, threadId, turnId);
                const currentMessages = data.message!.role === "user" && clientMessageId
                    ? current.messages.filter((item) => item.role !== "user" || item.clientMessageId !== clientMessageId || item.id === next.id)
                    : current.messages;
                const messages = upsertAgentMessage(currentMessages, next);
                setAgentState({ messages });
            });
        });
        source.addEventListener("agent_log", (event) => {
            if (!isCurrentConnection()) return;
            const text = parseEventData<{ text?: unknown }>(event)?.text;
            addEventLog(rt("log"), text, text);
        });
        source.addEventListener("skills_changed", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<{ forceReload?: boolean }>(event);
            void loadSkills(endpoint, token, Boolean(data?.forceReload));
        });
        source.addEventListener("agent_error", (event) => {
            const data = parseEventData<AgentEventPayload>(event);
            if (!data) return;
            enqueueEvent(() => {
                if (!isCurrentThreadEvent(data)) return;
                if (!registerLiveAgentTurn(data, authoritativeHistoryTurnsRef.current, liveTurnKeysRef.current)) return;
                showAgentError(data.message, data, !data.replayed);
            });
        });
        source.onerror = () => {
            if (disposed || protocolRejected) return;
            const wasConnected = connectedRef.current;
            const silent = useAgentStore.getState().silentConnect && !wasConnected;
            const text = rt(wasConnected ? "connectionLostDescription" : "connectionFailedDescription");
            if (!errorLoggedRef.current || wasConnected) {
                addEventLog(rt(wasConnected ? "connectionLost" : "connectionFailed"), text);
                // 桥接关闭后连「连接失败 / 已断开」也不该弹（用户明确要求）：关掉开关再切回页面时
                // 会有一瞬间的旧连接收尾，那时弹这个红字只会让人以为功能坏了。
                if (!headless && !silent && bridgeEnabled) message.error(text);
            }
            errorLoggedRef.current = true;
            connectedRef.current = false;
            pendingToolRef.current = null;
            setAgentState({
                activity: rt(wasConnected ? "connectionLost" : "connectionFailed"),
                connected: false,
                waiting: false,
                sending: false,
                connectError: silent ? "" : text,
                silentConnect: false,
                pendingTool: null,
                pendingApprovals: [],
            });
            useAgentSkillStore.getState().reset();
            if (!wasConnected) {
                source.close();
                setAgentState({ enabled: false });
            }
        };
        return () => {
            disposed = true;
            source.close();
            connectedRef.current = false;
            loadThreadsSequenceRef.current += 1;
            useAgentSkillStore.getState().reset();
        };
    }, [applyConversationState, applyWorkspaceChange, bridgeEnabled, clientReady, enabled, endpoint, loadSkills, loadThreads, message, setAgentState, token]);

    useEffect(() => {
        if (connected) void loadThreads();
    }, [connected, loadThreads]);

    useEffect(() => {
        if (connected) void loadSkills(endpoint, token);
    }, [connected, endpoint, loadSkills, token]);

    useEffect(() => {
        if (!connected) return;
        void fetchAgentJson<AgentModelsResponse>(endpoint, token, "/agent/codex/models").then(({ data = [] }) => {
            const names = new Set<string>();
            const models = data.flatMap((item) => {
                const name = item.displayName || item.model;
                const efforts = item.supportedReasoningEfforts.filter(({ reasoningEffort }) => AGENT_REASONING_EFFORTS.has(reasoningEffort));
                if (item.model === "codex-auto-review" || names.has(name) || !efforts.length) return [];
                names.add(name);
                const defaultReasoningEffort = efforts.some((effort) => effort.reasoningEffort === item.defaultReasoningEffort) ? item.defaultReasoningEffort : efforts[0].reasoningEffort;
                return [{ ...item, supportedReasoningEfforts: efforts, defaultReasoningEffort }];
            });
            if (!models.length) return;
            const savedModel = useAgentStore.getState().model;
            const current = models.find((item) => item.model === savedModel) || models.find((item) => item.isDefault) || models[0];
            const savedEffort = useAgentStore.getState().reasoningEffort;
            const efforts = current.supportedReasoningEfforts.map((item) => item.reasoningEffort);
            const nextEffort = efforts.includes(savedEffort as AgentReasoningEffort) ? savedEffort as AgentReasoningEffort : current.defaultReasoningEffort || efforts[0];
            localStorage.setItem("canvas-agent-model", current.model);
            localStorage.setItem("canvas-agent-reasoning-effort", nextEffort);
            setAgentState({ models, model: current.model, reasoningEffort: nextEffort });
        }).catch((error) => addEventLog(rt("modelListFailed"), error));
    }, [connected, endpoint, setAgentState, token]);

    useEffect(() => {
        if (!connected) return;
        const activate = () => void activateAgentClient(endpoint, token, clientIdRef.current);
        const activateVisible = () => {
            if (document.visibilityState === "visible") activate();
        };
        window.addEventListener("focus", activate);
        document.addEventListener("visibilitychange", activateVisible);
        return () => {
            window.removeEventListener("focus", activate);
            document.removeEventListener("visibilitychange", activateVisible);
        };
    }, [connected, endpoint, token]);

    const webThreadSummaries = (records: WebAgentThreadRecord[]) =>
        records.map(({ id, preview, name, pinnedAt, createdAt, updatedAt }) => ({ id, preview, name, pinnedAt, createdAt, updatedAt }));
    // 统一历史：模式一（桥接）与模式二（本地）线程合并为一个列表，按置顶优先 + 更新时间倒序排列。
    // 线程归属判定：webThreadMessagesRef 里有缓存/记录的是本地线程，其余按桥线程处理。
    const refreshUnifiedThreads = useCallback(async () => {
        const records = await loadWebThreads();
        records.forEach((record) => webThreadMessagesRef.current.set(record.id, record.messages));
        const webSummaries = webThreadSummaries(records);
        if (connectedRef.current || useAgentStore.getState().connected) {
            try {
                const data = await fetchAgentJson<AgentThreadsResponse>(endpoint, token, `/agent/codex/threads`);
                bridgeThreadsRef.current = data.data || [];
            } catch {
                // 桥不可达时沿用上一次缓存的桥接历史（不清空），仅本次拿不到新的
            }
        }
        // 断连时仍并入缓存的桥接历史：桥接关闭 = 拉取通道关了，不等于历史消失。
        const merged = [...webSummaries, ...bridgeThreadsRef.current].sort(
            (a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
        );
        setAgentState({ threads: merged, loadingThreads: false });
    }, [endpoint, token, setAgentState]);
    // 切回模式一：恢复挂起的桥接线程，历史列表保持统一（不区分模式）。
    useEffect(() => {
        if (composerOnly || engine === "web") return;
        const restoreId = bridgeThreadIdRef.current;
        if (!restoreId) {
            void refreshUnifiedThreads();
            return;
        }
        bridgeThreadIdRef.current = "";
        setAgentState({ activeThreadId: restoreId, messages: threadMessagesRef.current.get(restoreId) || [], pendingTool: null });
        if (connectedRef.current || useAgentStore.getState().connected) void refreshUnifiedThreads();
    }, [composerOnly, engine, refreshUnifiedThreads, setAgentState]);
    // 切到模式二：刷新统一历史；若当前对话是桥线程则开新对话（本地引擎无法续写桥线程），web 线程保持不变。
    useEffect(() => {
        if (composerOnly || engine !== "web") return;
        const current = useAgentStore.getState();
        const keepLocal = webThreadMessagesRef.current.has(current.activeThreadId);
        setAgentState({
            ...(keepLocal ? {} : { activeThreadId: "", messages: [] }),
            activeTurnId: "",
            pendingTool: null,
            loadingThreads: true,
            activity: resolveWebTextModel() ? rt("web.statusReady") : rt("web.statusNoModel"),
        });
        void refreshUnifiedThreads();
    }, [composerOnly, engine, refreshUnifiedThreads, setAgentState]);
    // 模式二 · 画布级对话恢复：进入画布（canvasProjectId 变化）时——
    // 现有对话属于本画布 → 保留；属于其它画布 → 清空视图并恢复本画布最近线程。
    // ⚠️ 恢复**只按 canvasId 严格匹配**，不要再加「捞一条无 canvasId 的旧线程」这类跨画布兜底：
    // 画布外（图片页 /image 等）产生的对话没有 canvasId，一旦兜底就会把它显示进任意新画布。
    // 2026-09-16 实测复现：新建画布的面板里冒出了「UI的语言改成中文，三个页面放在一张图上…」的完整历史对话。
    const canvasProjectId = useAgentStore((state) => state.canvasContext?.snapshot.projectId);
    const currentUserId = useUserStore((state) => state.user?.id || "");
    const restoredForRef = useRef("");
    const threadCanvasRef = useRef(sharedWebThreadCanvasMap);
    // 账号切换/登出时清掉内存缓存，避免把上一个账号的线程映射带给新账号。
    // 注意：仅在 currentUserId 实际变化时清理，避免同账号从首页返回画布重挂面板时误清归属映射。
    useEffect(() => {
        if (sharedWebThreadUserId === currentUserId) return;
        sharedWebThreadUserId = currentUserId;
        webThreadMessagesRef.current.clear();
        threadCanvasRef.current.clear();
        restoredForRef.current = "";
    }, [currentUserId]);
    const restoreCanvasThreadFromStorage = useCallback(async (projectId: string) => {
        const records = await loadWebThreads();
        const target = records.find((record) => record.canvasId === projectId);
        if (!target || !target.messages.length) return;
        // 异步读盘期间若用户已开聊、切画布或已有消息，避免覆盖当前对话。
        const latest = useAgentStore.getState();
        if (latest.engine !== "web" || latest.sending || latest.waiting || latest.messages.length) return;
        if (latest.canvasContext?.snapshot.projectId && latest.canvasContext.snapshot.projectId !== projectId) return;
        // 旧消息固化的文本可能残留模型输出的产物/外链：恢复显示前统一清理（内存级，不动存档）。
        const cleaned = target.messages.map((item) =>
            item.role === "assistant" && item.text ? { ...item, text: stripLegacyLinkNoise(item.text) } : item,
        );
        webThreadMessagesRef.current.set(target.id, cleaned);
        threadCanvasRef.current.set(target.id, projectId);
        setAgentState({ activeThreadId: target.id, messages: cleaned, loadingThreads: false, activity: rt("web.statusReady") });
        void refreshUnifiedThreads();
    }, [refreshUnifiedThreads, setAgentState]);
    useEffect(() => {
        if (composerOnly || engine !== "web" || !canvasProjectId) return;
        const restoreKey = `${currentUserId}:${canvasProjectId}`;
        if (restoredForRef.current === restoreKey) return;
        restoredForRef.current = restoreKey;
        const current = useAgentStore.getState();
        // 运行中的回合正在往全局 store 流式写入，跨路由返回画布重挂时绝不能清空 activeThreadId/messages，
        // 否则历史列表会被 busy 锁死、后续流式增量还会只重建出单条「思考中」气泡并覆盖前文。
        if (current.sending || current.waiting) return;
        const firstThreadId = current.messages.find((item) => item.threadId)?.threadId || current.activeThreadId;
        const belongsToCanvas = firstThreadId ? threadCanvasRef.current.get(firstThreadId) === canvasProjectId : true;
        if (current.messages.length && belongsToCanvas) return;
        // 只要消息或残留的 activeThreadId 不属于本画布，就一并清掉，防止新画布首轮对话误串进旧画布线程。
        if (current.messages.length > 0 || (current.activeThreadId && !belongsToCanvas)) {
            setAgentState({ activeThreadId: "", messages: [] });
        }
        void restoreCanvasThreadFromStorage(canvasProjectId);
    }, [composerOnly, engine, canvasProjectId, currentUserId, restoreCanvasThreadFromStorage, setAgentState]);
    // 云端线程水合完成后立即刷新历史列表；若当前画布仍为空（首刷面板早于同步挂载），补做一次恢复。
    useEffect(() => {
        if (composerOnly) return;
        return subscribeWebThreadsSynced(() => {
            void refreshUnifiedThreads();
            const current = useAgentStore.getState();
            const projectId = current.canvasContext?.snapshot.projectId;
            if (current.engine === "web" && projectId && !current.messages.length && !current.sending && !current.waiting) {
                void restoreCanvasThreadFromStorage(projectId);
            }
        });
    }, [composerOnly, refreshUnifiedThreads, restoreCanvasThreadFromStorage]);
    const handleEngineChange = (next: "bridge" | "web") => {
        if (next === engine) return;
        localStorage.setItem("infinite-canvas:agent-engine", next);
        if (next === "web") bridgeThreadIdRef.current = useAgentStore.getState().activeThreadId;
        setAgentState({ engine: next });
    };
    // 方案确认制 · 刷新恢复（2026-10-14 二把手拍板①）：切回/恢复某线程后，按判据把持久化的在途方案
    // 重建为选择卡。判据（proposal-recovery.ts）自带防误伤：已 choose/dismiss 过的（持久化已清）、
    // 被已完成生成轮接管的、以及非本线程的方案，都不会重建——不会把历史线程的旧方案弹回来。
    // 触发时机=activeThreadId 变化（含异步线程恢复那一拍 setAgentState 同批写入消息，effect 跑时消息已就绪）。
    useEffect(() => {
        if (engine !== "web" || !activeThreadId) return;
        const state = useAgentStore.getState();
        if (state.agentProposal) return; // 内存里已有在途卡，不重复恢复
        // 生成进行中不重建：此刻消息里还没有「已完成生成轮」，判据会误判为需恢复；
        // 该轮完成后由 supersedePendingProposal 收口（产物已落）或留下卡片待用户决策（失败/超时）。
        if (state.sending || state.waiting) return;
        const threadMessages = state.messages.filter((item) => !item.threadId || item.threadId === activeThreadId);
        state.recoverProposalForThread(activeThreadId, threadMessages);
    }, [engine, activeThreadId, sending, waiting]);
    // 桥接模式关闭（管理员统一开关）时：当前引擎为桥接则自动切回画布模型（桥接相关入口全部隐藏）。
    // `bridgeEnabled` 的初值是 `config.bridgeModeEnabled !== false`，而 agent store 里持久化的
    // engine 默认就是 "bridge" —— 首次进页面这一拍会先按 bridge 渲染，随后这个 effect 才切 web。
    useEffect(() => {
        if (!bridgeEnabled && engine === "bridge") handleEngineChange("web");
    }, [bridgeEnabled, engine, handleEngineChange]);
    // 同理：连接引导页（AgentConnectView）只对桥接有意义。桥接关闭时若停在该页
    // （自动连接失败会把 activeTab 顶到 setup），切回对话，否则面板会一直显示
    // 「连接本地 Agent / 装插件 / 跑 npx」那一整套本机桥接引导。
    useEffect(() => {
        if (!bridgeEnabled && (activeTab === "setup" || activeTab === "skills")) setAgentState({ activeTab: "chat" });
    }, [bridgeEnabled, activeTab, setAgentState]);
    // 桥接关闭时主动断开：store 里的 url/token/enabled 是从上一轮（或本机上一次使用）存下来的，
    // 只有关掉 `enabled` 才能停掉下方那条 EventSource effect，也才能让状态灯回到「未连接」。
    // 否则会留着一个连着的桥接会话，顶部状态灯照旧显示「已连接」。
    useEffect(() => {
        if (bridgeEnabled || !enabled) return;
        clearAgentSession({ enabled: false, connected: false, activity: rt("offline"), connectError: "" });
    }, [bridgeEnabled, enabled, clearAgentSession, rt]);
        const handleWebModelChange = (value: string) => {
        localStorage.setItem("infinite-canvas:agent-web-model", value);
        setAgentState({ webModel: value });
    };

    // 模型配置（自动/自定义）：自动模式跟随管理员默认（配置页三类默认模型），自定义模式按用户选择存本地。
    const handleModelConfigChange = useCallback((patch: Partial<Pick<AgentModelConfig, "webModel" | "imageModel" | "videoModel">>) => {
        if (patch.webModel !== undefined) {
            localStorage.setItem("infinite-canvas:agent-web-model", patch.webModel);
            setAgentState({ webModel: patch.webModel });
        }
        if (patch.imageModel !== undefined) {
            localStorage.setItem("infinite-canvas:agent-image-model", patch.imageModel);
            setAgentState({ agentImageModel: patch.imageModel });
        }
        if (patch.videoModel !== undefined) {
            localStorage.setItem("infinite-canvas:agent-video-model", patch.videoModel);
            setAgentState({ agentVideoModel: patch.videoModel });
        }
    }, [setAgentState]);

    const agentModelConfig = useMemo<AgentModelConfig | undefined>(() => {
        if (engine !== "web") return undefined;
        const signedIn = Boolean(useUserStore.getState().user);
        if (!signedIn) {
            return {
                webModel: "",
                imageModel: "",
                videoModel: "",
                textModels: [],
                imageModels: [],
                videoModels: [],
                defaultLabels: {
                    text: "无可用模型",
                    image: "无可用模型",
                    video: "无可用模型",
                },
                onChange: handleModelConfigChange,
            };
        }
        const toOptions = (values: string[]) => values.map((value) => ({ value, label: modelOptionLabel(fullConfig, value) }));
        return {
            webModel,
            imageModel: agentImageModel,
            videoModel: agentVideoModel,
            textModels: webModelOptions,
            imageModels: toOptions(dedupeOptionsByLabel(fullConfig, canvasModelsByCapability(fullConfig, "image"))),
            videoModels: toOptions(dedupeOptionsByLabel(fullConfig, canvasModelsByCapability(fullConfig, "video"))),
            defaultLabels: {
                text: modelOptionLabel(fullConfig, fullConfig.textModel),
                image: modelOptionLabel(fullConfig, fullConfig.imageModel),
                video: modelOptionLabel(fullConfig, fullConfig.videoModel),
            },
            onChange: handleModelConfigChange,
        };
    }, [agentImageModel, agentVideoModel, engine, fullConfig, handleModelConfigChange, webModel, webModelOptions]);

    /** 记录回合开始前的流水 ID 快照，供结束后精确核对本轮实际扣除的积分（含多轮思考与生图/工具）。 */
    const snapshotTurnCreditLedger = async (): Promise<Set<string> | null> => {
        if (useSettingsStore.getState().settings?.creditsEnabled === false) return null;
        try {
            const list = await fetchCreditLedger(30);
            return new Set(list.map((entry) => entry.id));
        } catch {
            return null;
        }
    };

    const settleTurnCredits = async (beforeIds: Set<string> | null): Promise<{ creditsCost?: number; creditsDetail?: string }> => {
        if (!beforeIds || useSettingsStore.getState().settings?.creditsEnabled === false) return {};
        try {
            const [ledger, bal] = await Promise.all([fetchCreditLedger(30), fetchCredits().catch(() => null)]);
            if (bal) {
                const currentUser = useUserStore.getState().user;
                if (currentUser && currentUser.credits !== bal.balance) {
                    useUserStore.getState().patchUser({ ...currentUser, credits: bal.balance });
                }
            }
            const { total, breakdown } = summarizeTurnCreditCharges(beforeIds, ledger);
            const english = Boolean(i18n.language && i18n.language.toLowerCase().startsWith("en"));
            const detail = formatTurnCreditDetail(breakdown, english);
            return { creditsCost: total, ...(detail ? { creditsDetail: detail } : {}) };
        } catch {
            return {};
        }
    };

    const webToolAllowKey = (name: string, input?: Record<string, unknown>) => {
        if (name === "call_node_tool") return `call_node_tool:${String(input?.name || "unknown")}`;
        return name;
    };
    const webToolSideEffect = (name: string, input?: Record<string, unknown>) => {
        if (name === "call_node_tool") return input?.name === "generate" ? "generation" : "canvas";
        return webAgentToolContract(name)?.sideEffect ?? "canvas";
    };
    /**
     * 视频生成确认卡的「预估积分」与悬停算式：按本轮要生成的 video 节点（模型 / 清晰度 / 秒数 / 参考视频）算。
     * 估不出来返回 undefined（不显示）；估算失败绝不能阻断确认流程。
     */
    const estimateVideoConfirmPoints = async (name: string, input?: Record<string, unknown>): Promise<{ points: number; lines: string[]; refVideoSeconds: number } | undefined> => {
        try {
            const snapshot = useAgentStore.getState().canvasContext?.snapshot;
            const nodes = snapshot?.nodes || [];
            const ops = name === "apply_ops" && Array.isArray(input?.ops) ? (input.ops as Array<Record<string, unknown>>) : [];
            const runOp = ops.find((op) => op && op.type === "run_generation" && (op.mode === "video" || nodes.find((node) => node.id === op.nodeId)?.type === "video"));
            const nodeId = name === "call_node_tool" ? String(input?.nodeId || "") : String(runOp?.nodeId || "");
            const addMeta = ops.find((op) => op && op.type === "add_node" && op.id === nodeId)?.metadata as Record<string, unknown> | undefined;
            const callArgs = name === "call_node_tool" && input?.args && typeof input.args === "object" ? (input.args as Record<string, unknown>) : undefined;
            const nodeMeta = (nodes.find((node) => node.id === nodeId)?.metadata || {}) as Record<string, unknown>;
            const meta = { ...nodeMeta, ...(addMeta || {}), ...(callArgs || {}) };
            const config = useConfigStore.getState().config;
            const agentVideoModel = useAgentStore.getState().agentVideoModel;
            const model = String(meta.model || agentVideoModel || config.videoModel || "");
            const vquality = String(meta.vquality || config.vquality || "");
            // 与确认卡参数解析同口径：按模型规格解析默认时长与「智能时长」，避免首帧数字与卡片实时重算不一致。
            const rawSeconds = meta.seconds;
            const parsedSeconds =
                typeof rawSeconds === "number" && Number.isFinite(rawSeconds) && rawSeconds > 0
                    ? String(Math.round(rawSeconds))
                    : String(rawSeconds ?? "").trim().match(/^(-?\d+)/)?.[1] ?? "";
            const seconds = resolvedVideoDurationSeconds(config.channels, model, parsedSeconds);
            const rules = await fetchPriceRules().catch(() => []);
            const refVideoSeconds = nodeId
                ? buildNodeGenerationInputs(nodeId, nodes, snapshot?.connections || []).reduce(
                      (sum, item) => sum + (Number(item.video?.durationMs) > 0 ? Number(item.video?.durationMs) / 1000 : 0),
                      0,
                  )
                : 0;
            const points = estimateVideoPoints(rules, model, vquality, seconds, refVideoSeconds);
            return points > 0 ? { points, lines: videoEstimateFormulaLines(rules, model, vquality, seconds, refVideoSeconds), refVideoSeconds } : undefined;
        } catch {
            return undefined;
        }
    };

    const runWebTurn = async (text: string, files: AgentAttachment[], references?: AgentCanvasReference[], displayText?: string, turnOptions?: { proposalExecuting?: boolean }) => {
        const started = useAgentStore.getState();
        if (!text.trim() || started.sending || started.waiting) return;
        const model = resolveWebTextModel();
        if (!model) {
            message.warning(t("agent.panel.webModelMissing"));
            return;
        }
        // 技能调用：web 引擎下两种形式自动载入技能全文——①手打「/技能名」开头；②composer
        // 斜杠菜单选中的技能标签（序列化为 $技能名 marker，可出现在文本任意位置）。
        // 气泡仍显示用户原始输入（带 skill 标注）；LLM 收到的是「技能全文 + 用户请求」。
        let effectiveText = text;
        let usedSkill: { name: string; path: string } | undefined;
        const availableSkills = await listAllSkills();
        const applySkill = (matched: (typeof availableSkills)[number], rest: string) => {
            usedSkill = {
                name: matched.name,
                path: `skillpack:${matched.name}`,
                ...(matched.coverUrl ? { coverUrl: matched.coverUrl } : {}),
            };
            effectiveText = `${i18n.t("agent.skillPack.loadedPrefix", { name: matched.name })}\n\n${matched.content}\n\n---\n${i18n.t("agent.skillPack.userRequest")}${rest || i18n.t("agent.skillPack.defaultAsk")}`;
        };
        // 技能中心 ⑤（2026-12-09）：`$名` 只认已知技能名（按长度降序、与胶囊显示同规则），
        // `/名` 开头精确、否则唯一候选才命中；去掉双向 includes 模糊匹配，详见 skill-invocation.ts。
        const invocation = resolveSkillInvocation(text, availableSkills);
        if (invocation) applySkill(invocation.skill, invocation.rest);
        const threadId = started.activeThreadId || `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        // 读文档功能（2026-10-14）：文档内容只进本轮 LLM 请求（effectiveText 尾部 <document> fenced 块），
        // 不进 user 气泡 text（气泡保持原始输入）→ history/持久化里只有占位符语义，防长文档撑爆多轮上下文。
        const docs = started.docAttachments.filter((doc) => !doc.error && doc.content);
        const docInjection = buildDocInjection(docs, Math.floor(resolveBudget(started.webBudgetMode).contextBudget / 2));
        if (docInjection) effectiveText = `${effectiveText}\n\n${DOC_INJECTION_MARKER}\n${docInjection}`;
        // @ 引用 ↔ nodeId 对应表：此前 web 引擎只把引用图发给模型、不发 nodeId 清单（桥接引擎才有
        // promptWithCanvasReferences 注入），模型无法把「@图1」对应到真实节点 ID。这里按 web 引擎
        // 的快照工具名（get_canvas_snapshot）补齐同一份注入（2026-10-29）。
        const referenceSection = canvasReferenceSection(references || [], "get_canvas_snapshot");
        if (referenceSection) effectiveText = `${effectiveText}\n\n${referenceSection}`;
        // 过滤掉中断/失败残留的空正文 assistant 消息，防止把 `{ role: "assistant", content: "" }` 喂进上下文
        // 导致推理模型（如 DeepSeek）模仿前文持续返回 HTTP 200 空内容。
        const history = started.messages
            .filter((item) => !item.threadId || item.threadId === threadId)
            .filter((item): item is AgentChatItem & { role: "user" | "assistant" } => item.role === "user" || item.role === "assistant")
            .filter((item) => Boolean(item.text?.trim()))
            .slice(-12)
            .map((item) => ({ role: item.role, text: item.text }));
        const messageId = createId();
        loadThreadsSequenceRef.current += 1;
        // 锁定本轮发起时的画布 id 并立即登记线程归属（不等首次 2s checkpoint），避免中途切走/重挂丢绑定。
        const turnCanvasId = started.canvasContext?.snapshot.projectId || canvasId || undefined;
        if (turnCanvasId) threadCanvasRef.current.set(threadId, turnCanvasId);
        setAgentState({ prompt: "", attachments: [], docAttachments: [], activeThreadId: threadId, activeTurnId: "", sending: true, waiting: true, activity: rt("web.thinking"), loadingThreads: false });
        const messageReferences = (references || []).filter((item) => item.kind === "image" || item.kind === "text");
        const bubbleText = displayText ?? text;
        addMessage({ id: messageId, itemId: "synthetic:user", clientMessageId: messageId, threadId, turnId: "", role: "user", text: bubbleText, attachments: [...files, ...started.docAttachments.filter((doc) => !doc.error).map((doc) => ({ id: doc.id, name: `${doc.name}（${t("agent.doc.attachmentName", { count: doc.originalChars })}）`, url: "", type: doc.kind }))], canvasReferences: messageReferences, skill: usedSkill });
        addEventLog(rt("sendTask"), `${model.label}${usedSkill ? ` · 技能包 ${usedSkill.name}` : ""} · ${compactText(bubbleText) || rt("attachmentsOnly")}`);
        // P2-e 视觉输入：上传附件 + 画布引用图片统一转 dataUrl 传给画布模型（不再忽略）。
        // 每张图带标注（label）：画布引用 =「@图N（画布节点 nodeId="..."）」，上传文件 = 文件名——
        // 模型据此把用户文本里的 @marker 对应到具体图片与 nodeId（2026-10-29 修复 @ 引用识别不了节点 ID）。
        const turnImages: Array<{ dataUrl: string; label?: string; nodeId?: string }> = [];
        try {
            // AgentCanvasReference → CanvasResourceReference：补 id/active 字段供 resolveCanvasReferenceImages 消费。
            const referenceInputs = (references || []).map((item, index) => ({ ...item, id: `${item.kind}:${item.nodeId}:${index}`, active: true }));
            const referenceImages = referenceInputs.length ? await resolveCanvasReferenceImages(referenceInputs, started.canvasContext?.snapshot.nodes || []) : [];
            for (const reference of referenceImages) {
                if (turnImages.length >= TURN_IMAGE_LIMIT) break;
                turnImages.push({
                    dataUrl: reference.dataUrl,
                    nodeId: reference.nodeId,
                    label: `【@${reference.label} · 画布图片节点 nodeId=${JSON.stringify(reference.nodeId)}】`,
                });
            }
        } catch (error) {
            addEventLog(rt("canvasImageReadFailed"), error instanceof Error ? error.message : String(error));
        }
        for (const file of files) {
            if (turnImages.length >= TURN_IMAGE_LIMIT) break;
            if (!file.type.startsWith("image/") || !file.dataUrl?.startsWith("data:image/")) continue;
            turnImages.push({ dataUrl: file.dataUrl, label: `【附件图片：${file.name}】` });
        }
        const controller = new AbortController();
        webAbortRef.current = controller;
        sharedWebAbortController = controller;
        // 锁定本轮发起时的画布 id：避免用户中途切走页面导致 canvasContext 变 null、线程丢掉 canvasId 绑定。
        let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
        // Phase 2：思考态改为独立区块（X Think），不再往正文塞「💭 思考中…」文本。
        // 助手消息在首个增量到达前就带着 reasoningLabel 出现，流式结束（finalize）时收起为「已完成思考」。
        const persistThread = async (options?: { checkpoint?: boolean }) => {
            const checkpoint = Boolean(options?.checkpoint);
            const scoped = useAgentStore.getState().messages.filter((item) => !item.threadId || item.threadId === threadId);
            const resolvedCanvasId = turnCanvasId || useAgentStore.getState().canvasContext?.snapshot.projectId || undefined;
            if (resolvedCanvasId) threadCanvasRef.current.set(threadId, resolvedCanvasId);
            const toSave = sanitizeMessagesForPersistence(scoped, i18n.t("agent.message.thinkingDone"));
            if (checkpoint && !hasPersistedThreadContent(toSave)) return;
            webThreadMessagesRef.current.set(threadId, checkpoint ? scoped : toSave);
            try {
                // 检查点只写本机 IndexedDB（零额外网络开销），回合结束再触发服务端增量同步。
                await saveWebThread(
                    { id: threadId, preview: compactText(text).slice(0, 30), messages: toSave, canvasId: resolvedCanvasId },
                    { sync: !checkpoint },
                );
                if (!checkpoint) setAgentState({ threads: webThreadSummaries(await loadWebThreads()) });
            } catch (err) {
                console.warn("[agent-threads] persistThread failed", err);
            }
        };
        const scheduleCheckpointPersist = () => {
            if (checkpointTimer) return;
            checkpointTimer = setTimeout(() => {
                checkpointTimer = null;
                void persistThread({ checkpoint: true });
            }, 2000);
        };
        const assistantId = createId();
        /** 流式增量：复用模式一「streamId 占位 + 追加 text」的渲染机制，实现逐字输出。
         *  Phase 2：助手消息带 reasoningLabel 思考态（X Think）；正文与思考态分离，正文只累积真实增量。 */
        const appendWebStreamText = (delta: string) => {
            if (!delta) return;
            const current = useAgentStore.getState().messages;
            const index = current.findIndex((message) => message.itemId === assistantId);
            const thinkingDone = i18n.t("agent.message.thinkingDone");
            if (trackStreamMiss("appendWebStreamText", assistantId, index, current.length)) {
                addMessage({ id: assistantId, threadId, turnId: "", role: "assistant", title: "Agent", text: delta, reasoningLabel: thinkingDone, reasoningActive: false, streamId: assistantId });
                scheduleCheckpointPersist();
                return;
            }
            // 正文首字到达即自动折叠思考区块并停止转圈，让用户在下方直接流式阅读总结。
            setAgentState({
                messages: current.map((message, itemIndex) =>
                    itemIndex === index
                        ? {
                              ...message,
                              text: `${message.text}${delta}`,
                              reasoningActive: false,
                              reasoningLabel: message.reasoningActive ? thinkingDone : message.reasoningLabel,
                          }
                        : message,
                ),
            });
            scheduleCheckpointPersist();
        };
        /** 推理模型的思考增量：累积进 reasoningText，思考区块据此实时显示两行预览。
         *  与正文分开存放，保证「思考中显示思考内容、结束后正文不被污染」。 */
        const appendWebReasoningText = (delta: string) => {
            if (!delta) return;
            const current = useAgentStore.getState().messages;
            const index = current.findIndex((message) => message.itemId === assistantId);
            if (trackStreamMiss("appendWebReasoningText", assistantId, index, current.length)) {
                addMessage({ id: assistantId, threadId, turnId: "", role: "assistant", title: "Agent", text: "", reasoningText: delta, reasoningLabel: i18n.t("agent.message.thinking"), reasoningActive: true, streamId: assistantId });
                scheduleCheckpointPersist();
                return;
            }
            setAgentState({ messages: current.map((message, itemIndex) => itemIndex === index ? { ...message, reasoningText: `${message.reasoningText || ""}${delta}` } : message) });
            scheduleCheckpointPersist();
        };
        /** 工具活动卡片：start 插入「进行中」，done 就地更新为「已完成」。
         *  参数 JSON 不进正文（避免 Streamdown 当普通文本渲染出大段代码）——detail 结构化后走 AgentToolCard 的折叠区。 */
        const renderWebToolActivity = (activity: { title: string; detail?: string; phase?: "start" | "done"; callId?: string }) => {
            const { title, detail, phase, callId } = activity;
            if (!phase || !callId) return addEventLog(title, detail || title);
            const id = `web-tool-${callId}`;
            const toolDetail = (() => {
                if (phase !== "start" || !detail) return undefined;
                try {
                    const parsed = JSON.parse(detail) as unknown;
                    if (parsed && typeof parsed === "object") {
                        const record = parsed as Record<string, unknown>;
                        const summary = typeof record.summary === "string" ? record.summary : "";
                        return { rows: summary ? [{ label: i18n.t("agent.web.toolSummary"), value: summary }] : [], output: detail };
                    }
                } catch {
                    /* 参数非 JSON，忽略 */
                }
                return undefined;
            })();
            if (phase === "start") {
                addMessage({ id, threadId, turnId: "", role: "tool", title, text: "", detail: toolDetail, streamId: id });
                return;
            }
            const current = useAgentStore.getState().messages;
            const index = current.findIndex((message) => message.itemId === id);
            // 工具卡 done：未命中即丢弃（走事件日志兜底），但连续未命中要告警——正常流程 start 一定先建过。
            if (trackStreamMiss("renderWebToolActivity", id, index, current.length) || index < 0) return addEventLog(title, detail || title);
            setAgentState({ messages: current.map((message, itemIndex) => itemIndex === index ? { ...message, title, text: "", detail: message.detail, streamId: undefined } : message) });
            void persistThread({ checkpoint: true });
        };
        const finalizeWebAssistant = (
            text: string,
            attachments: AgentChatItem["attachments"],
            trace?: AgentChatItem["trace"],
            generationNodeIds?: string[],
            creditInfo?: { creditsCost?: number; creditsDetail?: string },
        ) => {
            const current = useAgentStore.getState().messages;
            const index = current.findIndex((message) => message.itemId === assistantId);
            // Phase 2：流结束即收起思考态为「已完成思考」（reasoningActive=false，Think 显示为可展开的一行）。
            // 注意这里不写 id：scopeChatItem 生成的 id 才是权威，覆写会破坏 upsert 去重键。
            // 幻觉修复件⑥：trace（闸门状态 + 实况）随消息落元数据，导出诊断时一并带走。
            const next = {
                threadId,
                turnId: "",
                role: "assistant" as const,
                title: "Agent",
                text,
                attachments,
                reasoningLabel: i18n.t("agent.message.thinkingDone"),
                reasoningActive: false,
                streamId: undefined,
                ...(generationNodeIds?.length ? { generationNodeIds } : {}),
                ...(trace ? { trace } : {}),
                ...(creditInfo?.creditsCost != null ? { creditsCost: creditInfo.creditsCost } : {}),
                ...(creditInfo?.creditsDetail ? { creditsDetail: creditInfo.creditsDetail } : {}),
            };
            // 生成轮已产出真实产物 → 流程被这一轮接管：清掉在途方案的持久化（刷新后不得再弹旧卡）。
            if (attachments?.some((item) => !item.loading && item.url)) useAgentStore.getState().supersedePendingProposal();
            // finalize 是收尾路径：未命中说明前面整轮增量都没落库（正常会先有占位），必须显式告警。
            if (index < 0) {
                console.warn(
                    "[agent-stream] finalizeWebAssistant 未命中助手消息，将新建一条（可能丢失本轮流式内容）",
                    { assistantId, messageCount: current.length, textLen: text?.length ?? 0, messages: current.map((m) => ({ id: m.id, itemId: m.itemId, role: m.role })) },
                    "排查方向：增量回调查找必须用 `itemId`（scopeChatItem 会重写 `id`）。",
                );
                return addMessage({ ...next, id: assistantId });
            }
            setAgentState({ messages: current.map((message, itemIndex) => itemIndex === index ? { ...message, ...next } : message) });
        };
        // Phase 2：在等待首个增量期间就挂上思考态气泡（用户要求：去掉「💭 思考中…」正文占位，
        // 改为独立思考态区块）。首个增量到达时 appendWebStreamText 会复用同 id 的消息继续累积正文。
        addMessage({ id: assistantId, threadId, turnId: "", role: "assistant", title: "Agent", text: "", reasoningLabel: i18n.t("agent.message.thinking"), reasoningActive: true, streamId: assistantId });
        const beforeLedgerIds = await snapshotTurnCreditLedger();
        try {
            const result = await runWebAgentTurn({ text: effectiveText, threadId, images: turnImages }, {
                history,
                signal: controller.signal,
                proposalExecuting: turnOptions?.proposalExecuting,
                confirmTool: async (name, input) => {
                    const mode = useAgentStore.getState().permissionMode;
                    if (mode === "full") return true;
                    if (!isWebCanvasWriteTool(name)) return true;
                    // 付费视频确认（2026-12-23 用户拍板）：视频生成又慢又贵，即使 automatic 档也弹一次
                    // 确认卡（带预估积分），且不吃「本会话总是允许」的放行。
                    const paidVideo = isVideoGenerationWebToolCall(name, input);
                    if (mode === "automatic" && !isDestructiveWebToolCall(name, input) && !paidVideo) return true;
                    // request 档（以及 automatic 档的删除类）进入确认；本会话总是允许过的工具/组直接放行。
                    // 细化 call_node_tool 的放行键与 sideEffect，避免批准 set_prompt 时越权放行付费 generate。
                    const allowKey = webToolAllowKey(name, input);
                    const sideEffect = webToolSideEffect(name, input);
                    if (!paidVideo && webAlwaysAllowRef.current.has(allowKey)) return true;
                    if (!paidVideo && (isDestructiveWebToolCall(name, input) ? webAlwaysAllowRef.current.has("group:canvas") : webAlwaysAllowRef.current.has(`group:${sideEffect}`))) return true;
                    if (pendingToolRef.current) return false;
                    const requestId = createId();
                    const videoEstimate = paidVideo ? await estimateVideoConfirmPoints(name, input) : undefined;
                    const estimatePoints = videoEstimate?.points;
                    const estimateLines = videoEstimate?.lines;
                    const approved = await new Promise<boolean>((resolve) => {
                        webConfirmResolverRef.current = resolve;
                        // P0-2：携带真实工具名，勿写死——批准侧 :1465/:1466 的 always-allow 键、
                        // 弹卡（agent-chat.tsx）显示的工具名都读这里的 name。
                        const payload = {
                            requestId,
                            name,
                            input,
                            ...(paidVideo
                                ? {
                                      paidVideo: true,
                                      ...(estimatePoints ? { estimatePoints } : {}),
                                      ...(estimateLines?.length ? { estimateLines } : {}),
                                      ...(videoEstimate ? { estimateRefVideoSeconds: videoEstimate.refVideoSeconds } : {}),
                                  }
                                : {}),
                        };
                        pendingToolRef.current = payload;
                        setAgentState({ pendingTool: payload, activity: rt("awaitingConfirmation") });
                    });
                    webConfirmResolverRef.current = null;
                    return approved;
                },
                onAssistantDelta: appendWebStreamText,
                onAssistantReasoning: appendWebReasoningText,
                onToolActivity: renderWebToolActivity,
                onBusy: () => undefined,
                // ⑦ 双闸触顶：面板弹「继续跑 / 收尾总结」，用户不选（关面板/超时语义）按收尾处理。
                onBudgetReached: (info) => new Promise<boolean | null>((resolve) => {
                    budgetPromptResolverRef.current = resolve;
                    setBudgetPrompt(info);
                }),
                // 非致命提示（上下文压缩 / 图片过大跳过 / vision 降级）走事件日志。
                onNotice: (noticeText) => addEventLog(noticeText, noticeText),
                // apply_ops 生图等待期：在当前 AI 回复上挂「生成中」占位缩略图（完成后被真实产物覆盖）。
                // Phase 2：同时把思考态标题切到「正在生成图片」，让用户知道当前卡在生图而不是思考。
                onPendingImages: (count, mediaKind) => {
                    const state = useAgentStore.getState();
                    const index = state.messages.findIndex((m) => m.itemId === assistantId);
                    if (index < 0) {
                        console.warn("[agent-stream] onPendingImages 未命中助手消息，生图占位缩略图将被跳过", { assistantId, messageCount: state.messages.length });
                        return;
                    }
                    const pending = Array.from({ length: Math.min(count, 4) }, (_, i) => ({ id: `${assistantId}-pending-${i}`, name: "", url: "", loading: true }));
                    const labelKey = mediaKind === "video" ? "agent.web.generatingVideos" : "agent.web.generatingImages";
                    setAgentState({ messages: state.messages.map((m, i) => (i === index ? { ...m, attachments: pending, reasoningLabel: i18n.t(labelKey), reasoningActive: true } : m)) });
                },
                // 生图工具一返回就替换占位（2026-12-09）：模型后续还在读图/描述时，消息里已是真图，
                // 标题回到「正在思考」；全部失败则清掉占位。整轮收尾的 finalizeWebAssistant 仍会再覆盖一次。
                onGeneratedImages: (images) => {
                    const state = useAgentStore.getState();
                    const index = state.messages.findIndex((m) => m.itemId === assistantId);
                    if (index < 0) return;
                    const ready = images.filter((item) => !item.loading && item.url);
                    setAgentState({
                        messages: state.messages.map((m, i) =>
                            i === index
                                ? {
                                      ...m,
                                      attachments: ready.length ? ready : undefined,
                                      reasoningLabel: i18n.t(ready.length ? "agent.web.summarizingImages" : "agent.message.thinking"),
                                      reasoningActive: true,
                                  }
                                : m,
                        ),
                    });
                    // 真图已落地画布与气泡 → 立刻做一次检查点落盘，防止模型后续总结挂起或用户提前刷新导致整段对话消失。
                    if (ready.length) void persistThread({ checkpoint: true });
                },
            });
            // 幻觉修复件⑥：取证 trace 与本轮真实消耗积分一并落进助手消息元数据（跨刷新持久化）。
            const creditInfo = await settleTurnCredits(beforeLedgerIds);
            finalizeWebAssistant(result.text, result.attachments, result.trace, result.generationNodeIds, creditInfo);
        } catch (error) {
            // 中断/失败时保留已流式输出的正文、已产出的真实图片附件与思考过程，并结束打字动画。
            // 注意：必须按 itemId 查找——scopeChatItem 会重写 id，用 id 会永远取不到（部分输出将丢失）。
            const existingAssistant = useAgentStore.getState().messages.find((item) => item.itemId === assistantId);
            const partial = existingAssistant?.text || "";
            const readyAttachments = existingAssistant?.attachments?.filter((item) => !item.loading && Boolean(item.url));
            const hasReasoning = Boolean(existingAssistant?.reasoningText?.trim());
            // ⑦ 若触顶询问还挂着（本轮被中断），先释放 resolver，避免悬挂的 Promise。
            if (budgetPromptResolverRef.current) {
                budgetPromptResolverRef.current(null);
                budgetPromptResolverRef.current = null;
                setBudgetPrompt(null);
            }
            if (partial || readyAttachments?.length || hasReasoning) {
                const creditInfo = await settleTurnCredits(beforeLedgerIds);
                finalizeWebAssistant(
                    partial,
                    readyAttachments?.length ? readyAttachments : undefined,
                    undefined,
                    existingAssistant?.generationNodeIds,
                    creditInfo,
                );
            } else {
                // 无正文、无真图、无思考内容：移除空白占位气泡，避免残留永远 loading 的空气泡。
                const current = useAgentStore.getState().messages;
                setAgentState({ messages: current.filter((message) => message.itemId !== assistantId) });
            }
            const failed = controller.signal.aborted
                ? { title: rt("web.stopped"), text: rt("web.stopped") }
                : { title: rt("web.sendFailed"), text: error instanceof Error ? error.message : rt("web.sendFailed") };
            addMessage({ threadId, turnId: "", role: "error", title: failed.title, text: failed.text });
            if (!controller.signal.aborted) addEventLog(rt("web.sendFailed"), error);
        } finally {
            if (checkpointTimer) {
                clearTimeout(checkpointTimer);
                checkpointTimer = null;
            }
            webAbortRef.current = null;
            if (sharedWebAbortController === controller) sharedWebAbortController = null;
            setAgentState({ sending: false, waiting: false });
            await persistThread({ checkpoint: false });
            // 排队消息（④）：本轮结束后按序出队，带完整载荷（文字+附件+画布引用）原样执行。
            // 时序契约（P0-1，勿改回）：守卫判定必须发生在移除 next 之前，且守卫语义是
            // 「400ms 内队首是否仍是本轮取出的 next（未被清空/未被更早流程接管）」，
            // 而非「next 是否还在队列」——旧实现先摘除再回查存在性，next 已被摘走，
            // 守卫恒 false，排队消息永远发不出去。
            const queued = useAgentStore.getState().queuedTurns;
            if (queued.length) {
                const next = queued[0];
                setTimeout(() => {
                    // 出队三连在同一同步块内原子完成：先守卫（队首仍是 next）→ 再摘除 → 再发起。
                    const current = useAgentStore.getState().queuedTurns;
                    if (!current.length || current[0].id !== next.id) return;
                    setAgentState({ queuedTurns: current.slice(1), ...(next.docs ? { docAttachments: next.docs } : {}) });
                    void runWebTurn(next.text, next.files, next.canvasReferences);
                }, 400);
            }
        }
    };

    const runDirectVideoProposal = async (accepted: AgentAcceptedProposal) => {
        const started = useAgentStore.getState();
        if (started.sending || started.waiting) return;
        const promptText = (accepted.rawPrompt || accepted.prompt || "").trim();
        if (!promptText) return;
        if (!started.canvasContext) {
            void runWebTurn(
                buildProposalExecutionText(accepted.prompt, accepted.label, (key, options) => i18n.t(key, options)),
                [],
                [],
                i18n.t("agent.web.proposalCard.pickedSummary", { label: accepted.label }),
                { proposalExecuting: true },
            );
            return;
        }
        const threadId = started.activeThreadId || `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const turnCanvasId = started.canvasContext.snapshot.projectId || canvasId || undefined;
        if (turnCanvasId) threadCanvasRef.current.set(threadId, turnCanvasId);
        const messageId = createId();
        const assistantId = `web-assistant-${createId()}`;
        const videoNodeId = `video-plan-${createId().slice(0, 8)}`;
        const controller = new AbortController();
        webAbortRef.current = controller;
        sharedWebAbortController = controller;
        const beforeLedgerIds =
            useSettingsStore.getState().settings?.creditsEnabled === false
                ? null
                : await fetchCreditLedger(30)
                      .then((items) => new Set(items.map((item) => item.id)))
                      .catch(() => null);

        setAgentState({ prompt: "", attachments: [], docAttachments: [], activeThreadId: threadId, activeTurnId: "", sending: true, waiting: true, activity: rt("web.generatingVideos"), loadingThreads: false });
        addMessage({
            id: messageId,
            itemId: "synthetic:user",
            clientMessageId: messageId,
            threadId,
            turnId: "",
            role: "user",
            text: i18n.t("agent.web.proposalCard.pickedSummary", { label: accepted.label }),
        });
        addMessage({
            id: assistantId,
            itemId: assistantId,
            threadId,
            turnId: "",
            role: "assistant",
            title: "Agent",
            text: "",
            attachments: [{ id: `${assistantId}-pending-0`, name: "", url: "", loading: true }],
            reasoningLabel: i18n.t("agent.web.generatingVideos"),
            reasoningActive: true,
            streamId: assistantId,
            generationNodeIds: [videoNodeId],
        });

        const cfg = useConfigStore.getState().config;
        const chosenModel = (accepted.model || started.agentVideoModel || cfg.videoModel || "").trim();
        const metadata: Record<string, unknown> = {
            prompt: promptText,
            ...(chosenModel ? { model: chosenModel, modelExplicit: true } : {}),
            ...(accepted.size ? { size: accepted.size } : {}),
            ...(accepted.vquality ? { vquality: accepted.vquality } : {}),
            ...(accepted.seconds ? { seconds: accepted.seconds } : {}),
        };
        const ops = [
            { type: "add_node", id: videoNodeId, nodeType: "video", title: accepted.label, metadata },
            { type: "run_generation", nodeId: videoNodeId, mode: "video", prompt: promptText },
        ];
        try {
            const execution = await executeWebAgentTool(
                { id: createId(), name: "apply_ops", arguments: JSON.stringify({ ops }) },
                {
                    confirm: async () => true,
                    proposalExecuting: true,
                    signal: controller.signal,
                },
            );
            const resultObj = (execution.result || {}) as { error?: string; generations?: Array<{ nodeId?: string; error?: string }> };
            const ready = (execution.attachments || []).filter((item) => !item.loading && Boolean(item.url));
            const firstError =
                resultObj.error ||
                (Array.isArray(resultObj.generations) ? resultObj.generations.find((g) => g?.error)?.error : "") ||
                "";
            const creditInfo = await settleTurnCredits(beforeLedgerIds);
            const finalText = ready.length
                ? `已按「${accepted.label}」生成视频完成。`
                : firstError
                  ? `视频生成失败：${firstError}`
                  : controller.signal.aborted
                    ? rt("web.stopped")
                    : "未收到视频产物，请检查画布视频节点状态。";
            const current = useAgentStore.getState().messages;
            setAgentState({
                messages: current.map((m) =>
                    m.itemId === assistantId
                        ? {
                              ...m,
                              text: finalText,
                              attachments: ready.length ? ready : undefined,
                              reasoningLabel: i18n.t("agent.message.thinkingDone"),
                              reasoningActive: false,
                              streamId: undefined,
                              generationNodeIds: [videoNodeId],
                              ...(creditInfo.creditsCost != null ? { creditsCost: creditInfo.creditsCost } : {}),
                              ...(creditInfo.creditsDetail ? { creditsDetail: creditInfo.creditsDetail } : {}),
                          }
                        : m,
                ),
            });
            if (ready.length) useAgentStore.getState().supersedePendingProposal();
        } catch (error) {
            const errText = controller.signal.aborted ? rt("web.stopped") : error instanceof Error ? error.message : rt("web.toolFailed");
            const creditInfo = await settleTurnCredits(beforeLedgerIds);
            const current = useAgentStore.getState().messages;
            setAgentState({
                messages: current.map((m) =>
                    m.itemId === assistantId
                        ? {
                              ...m,
                              text: controller.signal.aborted ? rt("web.stopped") : `视频生成失败：${errText}`,
                              attachments: undefined,
                              reasoningLabel: i18n.t("agent.message.thinkingDone"),
                              reasoningActive: false,
                              streamId: undefined,
                              generationNodeIds: [videoNodeId],
                              ...(creditInfo.creditsCost != null ? { creditsCost: creditInfo.creditsCost } : {}),
                              ...(creditInfo.creditsDetail ? { creditsDetail: creditInfo.creditsDetail } : {}),
                          }
                        : m,
                ),
            });
        } finally {
            webAbortRef.current = null;
            if (sharedWebAbortController === controller) sharedWebAbortController = null;
            setAgentState({ sending: false, waiting: false });
            const scoped = sanitizeMessagesForPersistence(
                useAgentStore.getState().messages.filter((message) => !message.threadId || message.threadId === threadId),
                i18n.t("agent.message.thinkingDone"),
            );
            const resolvedCanvasId = useAgentStore.getState().canvasContext?.snapshot.projectId || turnCanvasId || canvasId || undefined;
            if (resolvedCanvasId) threadCanvasRef.current.set(threadId, resolvedCanvasId);
            webThreadMessagesRef.current.set(threadId, scoped);
            await saveWebThread({ id: threadId, preview: "", messages: scoped, canvasId: resolvedCanvasId });
        }
    };

    /**
     * ①④ hover 工具条回调（C批）：
     * - retryAgentTurn：最简重试语义（Chief 定死）——用该条 user 原文重发，历史两条都在，不做兄弟分支。
     *   error 气泡上点重试 → 向前找最近一条 user 消息重发；user 气泡 → 重发自己。
     *   不带 files（消息附件类型无 dataUrl 保证，旧图可能已被清理），只带 canvasReferences。
     * - citeAgentMessage：引用到画布——user 消息挂回原 canvasReferences；assistant 消息把
     *   产物附件（id=节点 id）反查画布快照判 kind 构造引用，追加到输入框引用区。
     * 两个回调经 useCallback + runWebTurnRef 固定引用：panel 流式期间高频重渲，
     * 若依赖每渲染重建的 runWebTurn，回调引用会跟着变、AgentChatMessageRow 的 memo 全部失效。
     */
    const runWebTurnRef = useRef(runWebTurn);
    runWebTurnRef.current = runWebTurn;
    const runDirectVideoProposalRef = useRef(runDirectVideoProposal);
    runDirectVideoProposalRef.current = runDirectVideoProposal;
    const retryAgentTurn = useCallback((item: AgentChatItem) => {
        const state = useAgentStore.getState();
        if (state.engine !== "web" || state.sending || state.waiting) {
            if (state.engine === "web") message.warning(i18n.t("agent.web.busySendLater"));
            return;
        }
        let source: AgentChatItem | undefined;
        if (item.role === "user") {
            source = item;
        } else {
            const messages = state.messages;
            const index = messages.findIndex((message) => message.id === item.id);
            for (let cursor = index >= 0 ? index - 1 : messages.length - 1; cursor >= 0; cursor -= 1) {
                if (messages[cursor].role === "user") { source = messages[cursor]; break; }
            }
        }
        if (!source?.text.trim()) { message.warning(rt("retryFailedTurn")); return; }
        void runWebTurnRef.current(source.text, [], source.canvasReferences);
    }, []);

    const citeAgentMessage = useCallback((item: AgentChatItem) => {
        const state = useAgentStore.getState();
        const nodes = state.canvasContext?.snapshot.nodes || [];
        const existing = state.canvasReferences;
        const existingNodeIds = new Set(existing.map((reference) => reference.nodeId));
        // 引用按画布全量重编号（imageReferenceLabel 与 composer 同源），只追加本条消息涉及、且尚未在引用区的节点。
        const labeled = buildCanvasResourceReferences(nodes);
        const picked: CanvasResourceReference[] = [];
        const pick = (nodeId: string) => {
            if (existingNodeIds.has(nodeId) || picked.some((reference) => reference.nodeId === nodeId)) return;
            const reference = labeled.find((item) => item.nodeId === nodeId);
            if (reference) picked.push(reference);
        };
        // user 消息：原样挂回当时的画布引用（节点可能已改内容，label 以当前画布重排为准）。
        for (const reference of item.canvasReferences || []) pick(reference.nodeId);
        // assistant/产物消息：附件 id 即画布节点 id，反查节点构造引用（产物图回到输入框可继续 i2i）。
        for (const attachment of item.attachments || []) {
            if (attachment.loading) continue;
            pick(attachment.id);
        }
        if (!picked.length) { message.warning(rt("citeUnavailable")); return; }
        // 同步派发给输入框在光标处插入 @label 不可编辑胶囊，既可见又不会被 syncSelectedMetadata 打字清空。
        window.dispatchEvent(new CustomEvent("agent:insert-references", { detail: { references: picked } }));
        message.success(rt("citedToCanvas", { count: picked.length }));
    }, []);

    const sendPrompt = async () => {
        const text = prompt.trim();
        const files = attachments;
        // 模式二（画布模型）：不经桥、不要求连接，直接进入浏览器内工具循环。
        if (useAgentStore.getState().engine === "web") {
            const busy = useAgentStore.getState().sending || useAgentStore.getState().waiting;
            if (busy) {
                // 任务运行中：整轮入队（文字+附件+画布引用快照），当前轮完成后自动带载荷执行（④）。
                // 队列深度 3：超出明确报「队列已满」，不再静默丢弃附件。
                if (text || files.length || useAgentStore.getState().canvasReferences.length) {
                    const current = useAgentStore.getState();
                    if (current.queuedTurns.length >= 3) {
                        message.warning(i18n.t("agent.web.queueFull"));
                        return;
                    }
                    const turn = { id: createId(), text, files, canvasReferences: current.canvasReferences, docs: current.docAttachments };
                    setAgentState({ prompt: "", attachments: [], canvasReferences: [], docAttachments: [], queuedTurns: [...current.queuedTurns, turn] });
                    // 二把手第 2 条（2026-10-15）：busy 里用户新说的话入队那一刻，把滞留的「已选定方案」
                    // 记录一并作废。否则 busy 结束时 autosend effect 会无条件补消费旧选中，先跑方案、
                    // 再看新文本——替用户抢了顺序。记录只在点卡时产生，这里动它就是「用户有新话要说」的证据。
                    if (current.acceptedProposal) setAgentState({ acceptedProposal: null });
                    message.info(i18n.t(files.length || turn.docs?.length || turn.canvasReferences.length ? "agent.web.promptQueuedWithPayload" : "agent.web.promptQueued", { count: current.queuedTurns.length + 1 }));
                } else {
                    message.warning(i18n.t("agent.web.busySendLater"));
                }
                return;
            }
            if (!text && !files.length && !useAgentStore.getState().docAttachments.length) return;
            // 方案确认制（方案一）：存在用户已选定的方案时，必须再判一遍「这条用户文本是不是真的是在选中」。
            // 事故回顾（2026-10-15）：用户出了方案卡后没点选，直接打字反问「还有其他方案吗」——
            // 旧代码只要 acceptedProposal 非空就无条件当成已选定，清空用户原文、直接发方案 prompt 生图：
            // 用户的话被吞，还替他做了选择。判据走 proposalTextIntent（proposal-recovery.ts）：
            // 空文本 / 文本==某个 option 的 label 或 prompt / 短文本明确选中语 → consume；
            // 其余一切（追问、反问、换一批、带附件的新需求）→ **route**，用户原文照原样走 LLM，
            // 且 acceptedProposal 不清（方案卡继续在途，用户随时还能点）。宁可 route 也不猜选中。
            const proposalState = useAgentStore.getState();
            const pendingChoice = proposalState.acceptedProposal;
            if (pendingChoice && !files.length && !proposalState.docAttachments.length) {
                const intent = proposalTextIntent(text, {
                    options: proposalState.agentProposal?.options || [],
                    accepted: { label: pendingChoice.label, prompt: pendingChoice.prompt },
                });
                if (intent === "consume") {
                    setAgentState({ acceptedProposal: null });
                    if (pendingChoice.mediaType === "video") {
                        void runDirectVideoProposal(pendingChoice);
                    } else {
                        // 同 autosend effect：包执行指令 + 硬闸门 proposalExecuting，彻底防模型重出方案（语义层死循环）。
                        void runWebTurn(
                            buildProposalExecutionText(pendingChoice.prompt, pendingChoice.label, (key, options) => i18n.t(key, options)),
                            [],
                            [],
                            undefined,
                            { proposalExecuting: true },
                        );
                    }
                    return;
                }
                // route：落到这里继续走正常发送（用户原文原样保留，方案卡保持可点）。
            }
            // 与模式一对齐：发送前校验画布引用有效性，失效的剔除并提示；
            // 同时将画布当前选中且未被用户跳过的资源节点自动合并进本次上下文（所见即所得）。
            const webState = useAgentStore.getState();
            const webNodes = webState.canvasContext?.snapshot.nodes || [];
            const webNodeIds = new Set(webNodes.map((node) => node.id));
            const explicitWebRefs = webState.canvasReferences.filter((item) => webNodeIds.has(item.nodeId));
            if (explicitWebRefs.length !== webState.canvasReferences.length) {
                setAgentState({ canvasReferences: explicitWebRefs });
                message.warning(rt(explicitWebRefs.length ? "someCanvasReferencesMissing" : "canvasReferencesMissing"));
            }
            const explicitIds = new Set(explicitWebRefs.map((item) => item.nodeId));
            const selectedSet = new Set(webState.canvasContext?.snapshot.selectedNodeIds || []);
            const dismissedSet = new Set(webState.dismissedSelectionNodeIds || []);
            const autoSelectedRefs = selectedSet.size
                ? buildCanvasResourceReferences(webNodes).filter((ref) => selectedSet.has(ref.nodeId) && !explicitIds.has(ref.nodeId) && !dismissedSet.has(ref.nodeId))
                : [];
            const autoSelKey = autoSelectedRefs.map((ref) => ref.nodeId).sort().join(",");
            const webReferences = autoSelKey && webState.skippedSelectionKey !== autoSelKey
                ? [...explicitWebRefs, ...autoSelectedRefs]
                : explicitWebRefs;
            void runWebTurn(text || rt(files.length ? "imagesSent" : "canvasReferencesSent", { count: files.length || webReferences.length }), files, webReferences);
            return;
        }
        const skillState = useAgentSkillStore.getState();
        const selectedSkill = skillState.selectedSkill;
        const selectedSkillRevision = skillState.selectionRevision;
        const currentState = useAgentStore.getState();
        const canvasNodeIds = new Set(currentState.canvasContext?.snapshot.nodes.map((node) => node.id) || []);
        const canvasReferences = currentState.canvasReferences.filter((item) => canvasNodeIds.has(item.nodeId));
        if (canvasReferences.length !== currentState.canvasReferences.length) {
            setAgentState({ canvasReferences });
            message.warning(rt(canvasReferences.length ? "someCanvasReferencesMissing" : "canvasReferencesMissing"));
        }
        const requestPrompt = promptWithCanvasReferences(promptWithAttachments(text, files), canvasReferences);
        if (!currentState.connected || !requestPrompt || currentState.sending || currentState.waiting || currentState.loadingThreads || !["ready", "warning"].includes(currentState.conversation.status)) return;
        let referenceImages: AgentAttachment[] = [];
        if (canvasReferences.some((item) => item.kind === "image")) {
            setAgentState({ sending: true, activity: rt("readingCanvasImages") });
            try {
                referenceImages = await resolveCanvasReferenceImages(canvasReferences, currentState.canvasContext?.snapshot.nodes || []);
            } catch (error) {
                setAgentState({ sending: false, activity: rt("canvasImageReadFailed") });
                addMessage({ role: "error", title: rt("canvasImageReadFailed"), text: error instanceof Error ? error.message : rt("canvasImageReadFailed") });
                return;
            }
        }
        const requestFiles = [...files, ...referenceImages.filter((reference) => !files.some((file) => file.dataUrl === reference.dataUrl))];
        if (requestFiles.length > MAX_ATTACHMENTS) {
            setAgentState({ sending: false, activity: rt("tooManyImages") });
            addMessage({ role: "error", title: rt("tooManyImages"), text: rt("imageCountLimit", { count: MAX_ATTACHMENTS }) });
            return;
        }
        if (attachmentPayloadBytes(requestFiles) > MAX_ATTACHMENT_PAYLOAD_BYTES) {
            setAgentState({ sending: false, activity: rt("imageTooLarge") });
            addMessage({ role: "error", title: rt("imageTooLarge"), text: rt("imagePayloadTooLarge") });
            return;
        }
        const messageId = createId();
        const userText = text || rt(files.length ? "imagesSent" : "canvasReferencesSent", { count: files.length || canvasReferences.length });
        const messageReferences: AgentCanvasReference[] = await Promise.all(canvasReferences.map(async ({ nodeId, label, title, kind, previewUrl, text }) => {
            const image = referenceImages.find((item) => item.id === `canvas:${nodeId}`);
            return { nodeId, label, title, kind, previewUrl: image ? (await createMessageAttachmentMetadata(image)).url : previewUrl, text };
        }));
        const messageSkill = selectedSkill ? { name: selectedSkill.name, path: selectedSkill.path, displayName: selectedSkill.interface?.displayName || undefined } : undefined;
        loadThreadsSequenceRef.current += 1;
        const currentBeforeSend = useAgentStore.getState();
        const requestThreadId = currentBeforeSend.activeThreadId;
        setAgentState({ prompt: "", attachments: [], canvasReferences: [], activity: rt("sending"), sending: true, loadingThreads: false, activeTurnId: "", messages: currentBeforeSend.messages });
        addMessage({ id: messageId, itemId: "synthetic:user", clientMessageId: messageId, threadId: requestThreadId, turnId: "", role: "user", text: userText, attachments: files, canvasReferences: messageReferences, skill: messageSkill });
        let threadId = requestThreadId;
        try {
            const messageAttachments = await Promise.all(files.map(createMessageAttachmentMetadata));
            const messageMetadata = {
                ...(messageAttachments.length ? { attachments: messageAttachments } : {}),
                ...(messageReferences.length ? { canvasReferences: messageReferences } : {}),
                ...(messageSkill ? { skill: messageSkill } : {}),
            };
            const modelName = models.find((item) => item.model === model)?.displayName || model || rt("defaultModel");
            const effortName = reasoningEffort ? i18n.t(`agent.composer.effort.${reasoningEffort}`) : rt("defaultEffort");
            addEventLog(rt("sendTask"), `${modelName} · ${effortName}${selectedSkill ? ` · Skill ${selectedSkill.name}` : ""}${files.length ? ` · ${rt("attachmentCount", { count: files.length })}` : ""}${canvasReferences.length ? ` · ${rt("canvasReferenceCount", { count: canvasReferences.length })}` : ""} · ${compactText(text) || rt(canvasReferences.length ? "canvasReferencesOnly" : "attachmentsOnly")}`);
            const accepted = await fetchAgentJson<AgentTurnResponse>(endpoint, token, "/agent/codex/turn", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    prompt: requestPrompt,
                    messageText: userText,
                    messageId,
                    clientId: clientIdRef.current,
                    threadId,
                    conversationId: currentBeforeSend.conversation.conversationId,
                    expectedRevision: currentBeforeSend.conversation.revision,
                    permissionMode,
                    model,
                    effort: reasoningEffort,
                    skill: selectedSkill ? { name: selectedSkill.name, path: selectedSkill.path } : undefined,
                    attachments: requestFiles.map(({ id, name, type, size, width, height, dataUrl }) => ({ id, name, type, size, width, height, dataUrl })),
                    messageMetadata,
                }),
            });
            threadId = accepted.threadId || threadId;
            if (!threadId) throw new Error(rt("startConversationFailed"));
            if (selectedSkill) clearSkillSelection(selectedSkillRevision);
            files.forEach((item) => {
                URL.revokeObjectURL(item.url);
                attachmentUrlsRef.current.delete(item.url);
            });
        } catch (error) {
            const text = error instanceof Error ? error.message : rt("sendFailed");
            const response = error instanceof AgentApiError ? error.response as { code?: string; state?: AgentConversationState } : undefined;
            if (response?.state) applyConversationState(response.state);
            const stale = response?.code === "CONVERSATION_STALE";
            const busy = response?.code === "CONVERSATION_BUSY" || text.includes("Codex 正在运行") || text.includes("Agent 正在运行");
            const state = useAgentStore.getState();
            const removeFailedPending = (messages: AgentChatItem[]) => messages.filter((item) => item.clientMessageId !== messageId || Boolean(item.turnId));
            threadMessagesRef.current.forEach((messages, cachedThreadId) => {
                const next = removeFailedPending(messages);
                if (next.length !== messages.length) threadMessagesRef.current.set(cachedThreadId, next);
            });
            const ownsCurrentThread = state.activeThreadId === (threadId || requestThreadId);
            const restoreDraft = state.prompt || state.attachments.length || state.canvasReferences.length ? {} : { prompt, attachments: files, canvasReferences };
            if (ownsCurrentThread) {
                setAgentState({
                    activity: rt(stale ? "conversationSynced" : busy ? "codexRunning" : "sendFailed"),
                    sending: false,
                    messages: removeFailedPending(state.messages),
                    ...restoreDraft,
                });
                addMessage({ threadId: state.activeThreadId, turnId: "", role: "error", title: rt(stale ? "conversationSynced" : busy ? "taskStillRunning" : "sendFailed"), text });
            } else {
                setAgentState({ sending: false, messages: removeFailedPending(state.messages), ...restoreDraft });
            }
            addEventLog(rt("sendFailed"), error);
        }
    };

    const stopTurn = async () => {
        // 模式二：直接中止浏览器内的工具循环，同步通知画布掐断正在进行的生成请求，并释放确认/额度弹窗。
        if (useAgentStore.getState().engine === "web") {
            (webAbortRef.current || sharedWebAbortController)?.abort();
            const loadingNodeIds = (useAgentStore.getState().canvasContext?.snapshot.nodes || [])
                .filter((node) => node.metadata?.status === "loading")
                .map((node) => node.id);
            if (loadingNodeIds.length) {
                emitCanvasEvent("agent:cancel-generation", { nodeIds: loadingNodeIds });
            }
            if (webConfirmResolverRef.current) {
                const resolve = webConfirmResolverRef.current;
                webConfirmResolverRef.current = null;
                pendingToolRef.current = null;
                setAgentState({ pendingTool: null });
                resolve(false);
            }
            if (budgetPromptResolverRef.current) {
                const resolve = budgetPromptResolverRef.current;
                budgetPromptResolverRef.current = null;
                setBudgetPrompt(null);
                resolve(false);
            }
            setAgentState({ activity: rt("web.stopped") });
            return;
        }
        if (!connected || (!sending && !waiting)) return;
        setAgentState({ activity: rt("stopping") });
        try {
            await interruptCodexTurn(endpoint, token, useAgentStore.getState().activeThreadId || undefined);
            addEventLog(rt("stopTask"), rt("taskStopped"));
        } catch (error) {
            setAgentState({ activity: rt("stopFailed") });
            addEventLog(rt("stopFailed"), error);
        }
    };

    const addAttachments = async (files: FileList | File[] | null) => {
        if (!files) return;
        const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
        const prev = useAgentStore.getState().attachments;
        try {
            const next = await Promise.all(
                images.slice(0, Math.max(0, MAX_ATTACHMENTS - prev.length)).map(async (file) => {
                    const dataUrl = await readDataUrl(file);
                    const meta = await readImageMeta(dataUrl);
                    const url = URL.createObjectURL(file);
                    attachmentUrlsRef.current.add(url);
                    return { id: createId(), name: file.name, type: file.type, size: file.size, width: meta.width, height: meta.height, url, dataUrl };
                }),
            );
            const merged = [...prev, ...next];
            if (attachmentPayloadBytes(merged) > MAX_ATTACHMENT_PAYLOAD_BYTES) {
                next.forEach((item) => {
                    URL.revokeObjectURL(item.url);
                    attachmentUrlsRef.current.delete(item.url);
                });
                addMessage({ role: "error", title: rt("imageTooLarge"), text: rt("imageLimit") });
                return;
            }
            if (next.length) setAgentState({ attachments: merged });
        } catch (error) {
            addMessage({ role: "error", title: rt("imageReadFailed"), text: error instanceof Error ? error.message : rt("imageReadFailed") });
        }
    };

    const removeAttachment = (id: string) => {
        const removed = attachments.find((item) => item.id === id);
        if (removed) {
            URL.revokeObjectURL(removed.url);
            attachmentUrlsRef.current.delete(removed.url);
        }
        setAgentState({ attachments: attachments.filter((item) => item.id !== id) });
    };

    // ── 读文档功能（2026-10-14）：文档附件选择 → 前端解析（doc-parse.ts 动态 import）→ 入 store。
    // 解析失败/不支持/超限的文档以 error 字段返回，UI 提示后不入发送列表（保留在 chips 里让用户移除）。──
    const addDocAttachments = async (files: FileList | File[] | null) => {
        if (!files || !files.length) return;
        const list = Array.from(files);
        const parsedList = await Promise.all(list.map((file) => parseDocumentFile(file)));
        const failed = parsedList.filter((doc) => doc.error);
        for (const doc of failed) {
            message.warning(doc.error as string);
        }
        const ok = parsedList.filter((doc) => !doc.error) as ParsedDocument[];
        if (ok.length) {
            const merged = [...useAgentStore.getState().docAttachments, ...ok];
            setAgentState({ docAttachments: merged });
        }
    };

    const removeDocAttachment = (id: string) => {
        setAgentState({ docAttachments: useAgentStore.getState().docAttachments.filter((doc) => doc.id !== id) });
    };

    const handleToolCall = async (endpoint: string, token: string, payload: AgentPendingToolCall) => {
        if (confirmToolsRef.current && isCanvasWriteTool(payload.name)) {
            if (pendingToolRef.current) {
                await postToolResult(endpoint, token, clientIdRef.current, { requestId: payload.requestId, error: rt("pendingCanvasTool") });
                return;
            }
            pendingToolRef.current = payload;
            setAgentState({ pendingTool: payload });
            addEventLog(rt("awaitingConfirmation"), payload, payload);
            return;
        }
        await runToolCall(endpoint, token, payload);
    };

    const runToolCall = async (endpoint: string, token: string, payload: AgentPendingToolCall) => {
        if (isSiteTool(payload.name)) {
            try {
                addEventLog(toolName(payload.name), payload, payload);
                const result = await runSiteTool(payload.name, payload.input || {}, navigate, { canvasSnapshot: canvasContextRef.current?.snapshot || null });
                await postToolResult(endpoint, token, clientIdRef.current, { requestId: payload.requestId, result });
                addEventLog(rt("toolCompleted", { tool: toolName(payload.name) }), result, result);
            } catch (error) {
                const message = error instanceof Error ? error.message : rt("toolExecutionFailed");
                await postToolResult(endpoint, token, clientIdRef.current, { requestId: payload.requestId, error: message });
            }
            return;
        }
        try {
            const input: { ops?: CanvasAgentOp[]; path?: string } = payload.input || {};
            addEventLog(toolName(payload.name), payload, payload);
            let result: unknown;
            let appliedOps = input.ops || [];
            if (payload.name === "site_navigate") {
                const path = input.path || "/";
                navigate(path);
                result = { ok: true, path };
            } else if (payload.name === "canvas_apply_ops") {
                const context = canvasContextRef.current;
                if (!context) throw new Error(rt("openCanvasFirst"));
                result = context.applyOps(appliedOps);
                void postState(endpoint, token, clientIdRef.current, result as CanvasAgentSnapshot);
            } else if (payload.name === "canvas_create_attachment_nodes") {
                const context = canvasContextRef.current;
                if (!context) throw new Error(rt("openCanvasFirst"));
                appliedOps = await attachmentNodeOps(endpoint, token, clientIdRef.current, payload.input?.nodes);
                result = context.applyOps(appliedOps);
                await postState(endpoint, token, clientIdRef.current, result as CanvasAgentSnapshot);
            } else if (payload.name === "canvas_get_snapshot") {
                const snapshot = canvasContextRef.current?.snapshot;
                if (!snapshot) throw new Error(rt("openCanvasFirst"));
                result = snapshot;
            } else {
                throw new Error(`Unknown tool: ${payload.name}`);
            }
            await postToolResult(endpoint, token, clientIdRef.current, { requestId: payload.requestId, result });
            addEventLog(rt("toolCompleted", { tool: toolName(payload.name) }), result, result);
        } catch (error) {
            const message = error instanceof Error ? error.message : rt("canvasOperationFailed");
            await postToolResult(endpoint, token, clientIdRef.current, { requestId: payload.requestId, error: message });
        }
    };

    const rejectPendingTool = async () => {
        if (!pendingTool) return;
        // 模式二：确认结果回填给运行时的等待 Promise，不发桥。
        if (useAgentStore.getState().engine === "web" && webConfirmResolverRef.current) {
            pendingToolRef.current = null;
            setAgentState({ pendingTool: null });
            webConfirmResolverRef.current(false);
            return;
        }
        await postToolResult(endpoint, token, clientIdRef.current, { requestId: pendingTool.requestId, error: rt("canvasToolCanceled") });
        pendingToolRef.current = null;
        setAgentState({ pendingTool: null });
    };

    const approvePendingTool = async (options?: { alwaysAllow?: boolean; videoOverrides?: VideoConfirmOverrides }) => {
        if (!pendingTool) return;
        const tool = pendingTool;
        // 模式二：批准后由运行时自行执行工具（结果经 tool 消息回填给模型）。
        if (useAgentStore.getState().engine === "web" && webConfirmResolverRef.current) {
            // ⑤ 「本次会话总是允许」：删除类 → 放行整个画布写入组；其他 → 按细化 key 放行该子工具，不越权。
            if (options?.alwaysAllow) {
                const destructive = isDestructiveWebToolCall(tool.name, tool.input);
                webAlwaysAllowRef.current.add(destructive ? "group:canvas" : webToolAllowKey(tool.name, tool.input));
            }
            if (tool.paidVideo && options?.videoOverrides) {
                applyVideoConfirmOverrides(tool.name, tool.input as Record<string, unknown> | undefined, options.videoOverrides);
            }
            pendingToolRef.current = null;
            setAgentState({ pendingTool: null });
            webConfirmResolverRef.current(true);
            return;
        }
        pendingToolRef.current = null;
        setAgentState({ pendingTool: null });
        await runToolCall(endpoint, token, tool);
    };

    // ⑦ 双闸触顶询问的裁决：继续 = 额度重置再给一轮；收尾 = 让模型总结已完成的部分。
    const resolveBudgetPrompt = (decision: boolean) => {
        budgetPromptResolverRef.current?.(decision);
        budgetPromptResolverRef.current = null;
        setBudgetPrompt(null);
    };

    const decideApproval = async (approval: AgentPendingApproval, decision: "accept" | "acceptForSession" | "decline") => {        const current = useAgentStore.getState();
        const pending = current.pendingApprovals.find((item) => item.requestId === approval.requestId);
        if (!pending || pending.deciding) return;
        setAgentState({ pendingApprovals: current.pendingApprovals.map((item) => item.requestId === approval.requestId ? { ...item, deciding: decision } : item), activity: rt("submittingApproval") });
        try {
            await postCodexApproval(endpoint, token, approval.requestId, decision);
            const latest = useAgentStore.getState();
            if (latest.pendingApprovals.some((item) => item.requestId === approval.requestId)) setAgentState({ activity: rt("waitingCodexApproval") });
        } catch (error) {
            const latest = useAgentStore.getState();
            const expired = error instanceof Error && error.message.includes("审批请求已失效");
            const resolved = expired || !latest.pendingApprovals.some((item) => item.requestId === approval.requestId);
            const pendingApprovals = resolved
                ? latest.pendingApprovals.filter((item) => item.requestId !== approval.requestId)
                : latest.pendingApprovals.map((item) => item.requestId === approval.requestId ? { ...item, deciding: undefined } : item);
            setAgentState({ pendingApprovals, activity: approvalActivity(pendingApprovals, latest.waiting, latest.activity) });
            if (resolved) return;
            addEventLog(rt("approvalFailed"), error);
            message.error(error instanceof Error ? error.message : rt("approvalFailed"));
        }
    };

    const changePermissionMode = (nextMode: AgentPermissionMode) => {
        const apply = () => {
            localStorage.setItem("canvas-agent-permission-mode", nextMode);
            setAgentState({ permissionMode: nextMode });
        };
        if (nextMode !== "full") return apply();
        modal.confirm({
            title: rt("enableFullAccess"),
            content: rt("fullAccessDescription"),
            okText: rt("enableFullAccessAction"),
            okType: "danger",
            cancelText: t("common.cancel"),
            onOk: apply,
        });
    };

    // ⑦ 画布模型任务额度档位：写 localStorage + store，下一轮 runWebAgentTurn 生效（进行中的轮不受影响）。
    const changeWebBudgetMode = (mode: AgentBudgetMode) => {
        localStorage.setItem("canvas-agent-budget-mode", mode);
        setAgentState({ webBudgetMode: mode });
    };

    const toggleAgentConnection = async ({ silent = false }: { silent?: boolean } = {}) => {
        // 桥接被管理员关闭时，这个函数只允许「断开」这一个方向：断开要照常执行（用于收尾清理），
        // 连接则一律拒绝 —— 用户要求关闭后相关入口与提示都不出现，连一次尝试都不该发生。
        if (!bridgeEnabled && !enabled) return;
        if (enabled) {
            clearAgentSession({ enabled: false, connected: false, activity: rt("offline"), connectError: "" });
            return;
        }
        const urlToken = searchParams.get("agentToken") || "";
        const urlEndpoint = searchParams.get("agentUrl") || "";
        const preferTestBridge = typeof window !== "undefined" && window.location.port === "3330";
        const fallbackBridgeUrl = preferTestBridge ? "http://127.0.0.1:17373" : DEFAULT_AGENT_URL;
        const discovered = urlToken ? null : await discoverAgentConfig(preferTestBridge ? [fallbackBridgeUrl, endpoint] : [endpoint, DEFAULT_AGENT_URL, "http://127.0.0.1:17373", "http://127.0.0.1:17371"]);
        const nextEndpoint = (urlEndpoint || discovered?.url || (preferTestBridge ? fallbackBridgeUrl : endpoint) || DEFAULT_AGENT_URL).trim().replace(/\/$/, "");
        const nextToken = (urlToken || token.trim() || discovered?.token || "").trim();
        if (!nextEndpoint) {
            const text = rt("addressRequired");
            if (!silent) {
                setAgentState({ connectError: text });
                if (!headless) message.warning(text);
            }
            return;
        }
        if (!nextToken) {
            const text = rt("agentNotFound");
            if (!silent) {
                setAgentState({ connectError: text });
                if (!headless) message.warning(text);
            }
            return;
        }
        try {
            const parsed = new URL(nextEndpoint);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("invalid protocol");
        } catch {
            const text = rt("invalidAddress");
            if (!silent) {
                setAgentState({ connectError: text });
                if (!headless) message.warning(text);
            }
            return;
        }
        errorLoggedRef.current = false;
        setAgentState({ url: nextEndpoint, token: nextToken, enabled: true, connected: false, silentConnect: silent, activity: rt("connecting"), connectError: "", activeTab: "setup" });
    };

    useEffect(() => {
        // ⑤ web 引擎下确认门控由 permissionMode 接管，旧的布尔开关不再参与判断；
        // 仅桥接引擎还消费 confirmTools，URL 自动连接场景保持原有「关闭手动确认」行为。
        if (useAgentStore.getState().engine !== "web" && urlAgentAutoConnect && confirmTools) setAgentState({ confirmTools: false });
    }, [confirmTools, setAgentState, urlAgentAutoConnect]);


    useEffect(() => {
        // 桥接关闭时不做任何自动连接 / 自动发现：后者会去探 127.0.0.1:17372，虽然 silent
        // 不弹提示，但完全没必要时还在敲那个端口，且探测成功会把 enabled 置回 true（又连上）。
        if (!bridgeEnabled) return;
        if (autoConnectRef.current || enabled || connected) return;
        const shouldAuto = autoConnect || urlAgentAutoConnect;
        // 无显式触发时（方案 B：自动发现本机桥）：桥接引擎 + URL 未带 agentUrl → 静默探测 17372 /config，
        // 桥存在则自动连接；不存在则 silent 失败无打扰。引擎为 web（画布模型）时不自动连桥。
        const shouldDiscover = !shouldAuto && engine !== "web" && !searchParams.has("agentUrl");
        if (!shouldAuto && !shouldDiscover) return;
        autoConnectRef.current = true;
        void toggleAgentConnection({ silent: true });
    }, [autoConnect, bridgeEnabled, connected, enabled, engine, searchParams, urlAgentAutoConnect]);

    // 创作页提交 prompt → 画布页递增 autoSubmitTick → pendingAutoSubmit 置位；
    // 之后任何引擎状态就绪的瞬间（事件驱动，不依赖固定轮询窗口）自动 sendPrompt 一次：
    //  · bridge：等自动连接（connected）且 conversation ready——桥内置规则意图路由（零 token），
    //    「画/图/绘」类请求由 runGenerationTurn 直接调用软件内生图/生视频渠道并在画布出节点。
    //  · web：需已配置画布模型，走 WebAgentRuntime 自循环。
    const pendingAutoSubmitRef = useRef(false);
    const pendingAutoSubmitAtRef = useRef(0);
    useEffect(() => {
        sendPromptRef.current = sendPrompt;
    }, [sendPrompt]);
    // 方案一：方案卡上用户点选方向后，acceptedProposal 出现——自动以方案 prompt 发起本轮。
    // 必修 2（2026-10-14 用户拍板「开修」，二把手定死修法）：不再走 sendPrompt——旧路径
    // setAgentState({prompt:""}) 后调 sendPrompt，其空文本守卫（:1324）会把这次发送整个吞掉
    // （现象=「方案已提交等你选择」但永不发起）；改为**选中即清 acceptedProposal + 直达
    // runWebTurn**（runWebTurnRef 固化引用与 retryAgentTurn 同款，保 memo；其内部自行清 prompt/
    // 附件并置 sending/waiting）。busy 翻 false 后 effect 重跑补消费的依赖钉照旧（sending/waiting）。
    const acceptedProposal = useAgentStore((state) => state.acceptedProposal);
    const composerOnlyRef = useRef(Boolean(composerOnly));
    composerOnlyRef.current = Boolean(composerOnly);
    useEffect(() => {
        if (composerOnlyRef.current) return;
        // 依赖必须带 sending/waiting（死锁回归钉：proposal-autosend-deps.test.ts + 语义表
        // acceptedProposalAction@proposal-recovery.ts）：busy 期间选中→defer，busy 翻 false 后本 effect 重跑补消费。
        consumeAcceptedProposal(useAgentStore.getState(), {
            clearAccepted: () => setAgentState({ acceptedProposal: null }),
            // 语义层防死循环：LLM 仍收带防再弹方案指令的执行文本，用户气泡只展示简洁方向摘要。
            startTurn: (prompt, label, accepted) => {
                if (accepted && accepted.mediaType === "video") {
                    void runDirectVideoProposalRef.current(accepted as AgentAcceptedProposal);
                    return;
                }
                void runWebTurnRef.current(
                    buildProposalExecutionText(prompt, label, (key, options) => i18n.t(key, options)),
                    [],
                    [],
                    i18n.t("agent.web.proposalCard.pickedSummary", { label }),
                    { proposalExecuting: true },
                );
            },
        });
    }, [acceptedProposal, sending, waiting]);
    useEffect(() => {
        if (composerOnly || autoSubmitTick <= 0) return;
        pendingAutoSubmitRef.current = true;
        pendingAutoSubmitAtRef.current = Date.now();
        console.log("[autosubmit] panel received tick =", autoSubmitTick);
    }, [composerOnly, autoSubmitTick]);
    useEffect(() => {
        if (composerOnly || !pendingAutoSubmitRef.current) return;
        if (Date.now() - pendingAutoSubmitAtRef.current > 30_000) { pendingAutoSubmitRef.current = false; console.log("[autosubmit] timeout, giving up"); return; }
        const s = useAgentStore.getState();
        if (s.sending || s.waiting) return;
        if (!s.prompt.trim()) { pendingAutoSubmitRef.current = false; console.log("[autosubmit] prompt empty, cancel"); return; }
        // 在画布路由下必须等 canvasContext 绑定到当前画布再发射，否则首轮对话拿不到画布快照且可能串进旧画布线程。
        if (canvasId && s.canvasContext?.snapshot.projectId !== canvasId) return;
        if (s.engine === "web") {
            if (!resolveWebTextModel()) { pendingAutoSubmitRef.current = false; console.log("[autosubmit] web: no model, cancel"); return; }
            pendingAutoSubmitRef.current = false;
            console.log("[autosubmit] FIRE web");
            void sendPromptRef.current?.();
            return;
        }
        if (!s.connected) { console.log("[autosubmit] waiting: not connected"); return; }
        if (!["ready", "warning"].includes(s.conversation.status)) { console.log("[autosubmit] waiting: conversation", s.conversation.status); return; }
        if (s.loadingThreads) { console.log("[autosubmit] waiting: loadingThreads"); return; }
        pendingAutoSubmitRef.current = false;
        console.log("[autosubmit] FIRE bridge");
        void sendPromptRef.current?.();
    }, [composerOnly, autoSubmitTick, canvasId, canvasProjectId, connected, conversation.status, engine, webReady, loadingThreads]);

    function clearAgentSession(patch: Parameters<typeof setAgentState>[0] = {}) {
        loadThreadsSequenceRef.current += 1;
        threadMessagesRef.current.clear();
        authoritativeHistoryTurnsRef.current.clear();
        liveTurnKeysRef.current.clear();
        threadOperationRef.current = 0;
        setAgentState({
            messages: [],
            tokenUsage: null,
            threads: [],
            activeThreadId: "",
            activeTurnId: "",
            workspacePath: "",
            loadingThreads: false,
            waiting: false,
            sending: false,
            pendingTool: null,
            pendingApprovals: [],
            conversation: { revision: 0, conversationId: "", threadId: "", status: "idle", mcpStatuses: {} },
            bootstrapStatus: null,
            mcpStartupStatuses: {},
            ...patch,
        });
        useAgentSkillStore.getState().reset();
        pendingToolRef.current = null;
    }

    const beginThreadOperation = () => {
        const operation = ++threadOperationSequenceRef.current;
        threadOperationRef.current = operation;
        setAgentState({ loadingThreads: true });
        return operation;
    };

    const finishThreadOperation = (operation: number) => {
        if (threadOperationRef.current !== operation) return;
        threadOperationRef.current = 0;
        setAgentState({ loadingThreads: false });
    };

    const startNewThread = async () => {
        const current = useAgentStore.getState();
        // 模式二：本地新建线程，不请求桥。
        if (current.engine === "web") {
            if (current.sending || current.waiting || current.loadingThreads) return;
            clearSkillSelection();
            setAgentState({ activeTab: "chat", activeThreadId: `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, messages: [], activeTurnId: "", activity: rt("newConversation") });
            return;
        }
        if (!current.connected || current.sending || current.waiting || current.loadingThreads || ["preparing", "running"].includes(current.conversation.status)) return;
        const operation = beginThreadOperation();
        clearSkillSelection();
        setAgentState({ activeTab: "chat", activity: rt("creatingConversation") });
        try {
            const result = await fetchAgentJson<AgentWorkspaceResponse>(endpoint, token, "/agent/codex/threads/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: clientIdRef.current, permissionMode }) });
            if (threadOperationRef.current !== operation) return;
            if (result.conversation) applyConversationState(result.conversation);
            setAgentState({ activeTab: "chat", activity: rt("newConversation") });
        } catch (error) {
            const state = agentErrorState(error);
            if (state) applyConversationState(state);
            addEventLog(rt("newConversationFailed"), error);
            message.error(error instanceof Error ? error.message : rt("newConversationFailed"));
            await loadThreads();
        } finally {
            finishThreadOperation(operation);
        }
    };

    const resumeThread = async (threadId: string) => {
        const current = useAgentStore.getState();
        if (!threadId || current.sending || current.waiting || current.loadingThreads) return;
        // 统一历史：先查本地线程库（IndexedDB）——命中则恢复，并确保引擎切到本地模式
        const cachedMessages = webThreadMessagesRef.current.get(threadId);
        const storedRecord = cachedMessages ? undefined : (await loadWebThreads()).find((item) => item.id === threadId);
        const rawLocalMessages = cachedMessages || storedRecord?.messages;
        if (rawLocalMessages) {
            const cleaned = rawLocalMessages.map((item) =>
                item.role === "assistant" && item.text ? { ...item, text: stripLegacyLinkNoise(item.text) } : item,
            );
            if (cleaned.length) webThreadMessagesRef.current.set(threadId, cleaned);
            if (storedRecord?.canvasId) threadCanvasRef.current.set(threadId, storedRecord.canvasId);
            setAgentState({ activeThreadId: threadId, messages: cleaned, activeTab: "chat", activity: rt("conversationResumed"), ...(current.engine === "web" ? {} : { engine: "web" as const }) });
            return;
        }
        // 桥线程：桥恢复流程（需要桥连接），并确保引擎切到桥模式
        if (!current.connected || ["preparing", "running"].includes(current.conversation.status)) return;
        const operation = beginThreadOperation();
        try {
            const result = await fetchAgentJson<AgentThreadResponse>(endpoint, token, `/agent/codex/threads/${encodeURIComponent(threadId)}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ permissionMode, clientId: clientIdRef.current }) });
            if (result.conversation) applyConversationState(result.conversation);
            await loadThreads();
            if (useAgentStore.getState().activeThreadId === threadId) setAgentState({ activeTab: "chat", activity: rt("conversationResumed"), ...(useAgentStore.getState().engine === "bridge" ? {} : { engine: "bridge" as const }) });
        } catch (error) {
            const state = agentErrorState(error);
            if (state) applyConversationState(state);
            addEventLog(rt("resumeConversationFailed"), error);
            message.error(error instanceof Error ? error.message : rt("resumeConversationFailed"));
            await loadThreads();
        } finally {
            finishThreadOperation(operation);
        }
    };

    const deleteThreads = async (threadIds: string[]) => {
        if (!threadIds.length || sending || waiting || loadingThreads) return;
        // 统一历史：按线程归属分别删除（本地库 / 桥）
        const operation = beginThreadOperation();
        let deletedCount = 0;
        try {
            const localIds = threadIds.filter((id) => webThreadMessagesRef.current.has(id) || id.startsWith("web-"));
            const bridgeIds = threadIds.filter((id) => !webThreadMessagesRef.current.has(id) && !id.startsWith("web-"));
            if (localIds.length) {
                await deleteWebThreads(localIds);
                localIds.forEach((threadId) => webThreadMessagesRef.current.delete(threadId));
                deletedCount += localIds.length;
            }
            if (bridgeIds.length && (connectedRef.current || useAgentStore.getState().connected)) {
                for (const threadId of new Set(bridgeIds)) {
                    await fetchAgentJson(endpoint, token, `/agent/codex/threads/${encodeURIComponent(threadId)}/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: clientIdRef.current }) });
                    threadMessagesRef.current.delete(threadId);
                    deletedCount += 1;
                }
            }
            const activeId = useAgentStore.getState().activeThreadId;
            if (activeId && threadIds.includes(activeId)) setAgentState({ activeThreadId: "", messages: [] });
            await refreshUnifiedThreads();
            message.success(rt("recordsDeleted", { count: deletedCount }));
        } catch (error) {
            await refreshUnifiedThreads();
            addEventLog(rt("deleteConversationFailed"), error);
            message.error(error instanceof Error ? error.message : rt("deleteConversationFailed"));
        } finally {
            finishThreadOperation(operation);
        }
    };

    const confirmDeleteThreads = (threadIds: string[]) => {
        modal.confirm({
            title: rt("deleteConversations", { count: threadIds.length }),
            content: rt("deleteConversationsDescription"),
            okText: t("common.delete"),
            okType: "danger",
            cancelText: t("common.cancel"),
            onOk: () => deleteThreads(threadIds),
        });
    };

    const addMessage = (item: Omit<AgentChatItem, "id"> & { id?: string }) => {
        const text = normalizeText(item.text);
        // Phase 2：思考态消息（reasoningLabel）在正文为空时也必须落库，否则等待期间的气泡会被丢弃。
        if (!text && !item.attachments?.length && !item.reasoningLabel) return;
        const current = useAgentStore.getState();
        const itemId = item.itemId || item.id || createId();
        const next = scopeChatItem({ ...item, id: item.id || itemId, itemId, text } as AgentChatItem, item.threadId ?? current.activeThreadId, item.turnId ?? current.activeTurnId);
        setAgentState({ messages: upsertAgentMessage(current.messages, next) });
    };

    const addEventLog = (title: string, text: unknown, raw?: unknown) => {
        const value = normalizeText(text) || title;
        const last = useAgentStore.getState().eventLogs.at(-1);
        if (last?.title === title && last.text === value) return;
        pushEventLog({ id: `${Date.now()}-${Math.random()}`, time: dayjs().format("YYYY-MM-DD HH:mm:ss"), title, text: value, raw });
    };

    // ── 画布级对话线程：进入画布项目页时，该画布首次使用则新建空线程（对话页为空）──
    const canvasThreadAppliedRef = useRef("");
    useEffect(() => {
        if (!canvasId || !connected || !conversationReady || sending || waiting) return;
        if (canvasThreadAppliedRef.current === canvasId) return;
        let map: Record<string, string> = {};
        try { map = JSON.parse(localStorage.getItem("infinite-canvas:agent-canvas-threads") || "{}") || {}; } catch { /* ignore */ }
        if (map[canvasId]) {
            canvasThreadAppliedRef.current = canvasId;
            return;
        }
        canvasThreadAppliedRef.current = canvasId;
        void (async () => {
            try {
                const result = await fetchAgentJson<AgentWorkspaceResponse>(endpoint, token, "/agent/codex/threads/reset", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ clientId: clientIdRef.current, permissionMode }),
                });
                if (result.conversation?.threadId) {
                    map[canvasId] = result.conversation.threadId;
                    localStorage.setItem("infinite-canvas:agent-canvas-threads", JSON.stringify(map));
                    applyConversationState(result.conversation, true);
                }
            } catch (error) {
                canvasThreadAppliedRef.current = "";
                addEventLog(rt("web.canvasThreadResetFailed"), error);
            }
        })();
    }, [canvasId, connected, conversationReady, sending, waiting, endpoint, token, permissionMode, applyConversationState, addEventLog]);

    const upsertActivityMessage = (item: AgentChatItem) => {
        setAgentState({ messages: upsertAgentMessage(useAgentStore.getState().messages, item) });
    };

    const appendActivityDelta = (event: AgentEventPayload) => {
        const item = event.item;
        if (!item?.id) return;
        const text = stringText(item.text) || stringText(item.delta);
        const isDelta = Boolean(stringText(item.delta));
        if (!text) return;
        if (item.type === "reasoning") {
            const scoped = scopeEventChatItem(event, activityDeltaFallback(item, text), "synthetic:reasoning");
            const current = useAgentStore.getState().messages.find((message) => message.itemId === scoped.itemId && message.threadId === scoped.threadId);
            const activityItems = { ...(current?.activityItems || {}) };
            const previous = activityItems[item.id] || "";
            activityItems[item.id] = isDelta ? `${previous === activityPlaceholder("reasoning") ? "" : previous}${text}` : text;
            upsertActivityMessage({ ...scoped, title: i18n.t("agent.events.reasoning"), text: reasoningActivityText(activityItems), activityItems, detail: activityDetail(current?.detail || scoped.detail, "reasoning", "inProgress") });
            return;
        }
        const scoped = scopeEventChatItem(event, activityDeltaFallback(item, text), item.id);
        const currentMessages = useAgentStore.getState().messages;
        // 按 itemId + threadId 定位（scoped.id 已含 turnId，而 pending→真实 turnId 切换会换 id，用 itemId 更稳）。
        const index = currentMessages.findIndex((message) => message.itemId === scoped.itemId && message.threadId === scoped.threadId);
        if (index < 0) {
            if (!text.trim()) return;
            upsertActivityMessage(scoped);
            return;
        }
        const current = currentMessages[index];
        if (item.type === "command_execution") {
            const detail = activityDetail(current.detail, "command", "inProgress");
            detail.output = isDelta ? `${stringText(detail.output)}${text}` : text;
            setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, detail } : message) });
            return;
        }
        const placeholder = activityPlaceholder(item.type);
        if (!text.trim() && current.text === placeholder) return;
        const nextText = isDelta ? `${current.text === placeholder ? "" : current.text}${text}` : mergeStreamText(current.text, text);
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: nextText, detail: { ...activityDetail(message.detail, activityKind(item.type), "inProgress") } } : message) });
    };

    const upsertEventActivity = (event: AgentEventPayload, item: Omit<AgentChatItem, "id">) => {
        const itemId = event.item?.id;
        if (!itemId) return;
        if (event.item?.type === "reasoning") {
            const scoped = scopeEventChatItem(event, { ...item, id: "synthetic:reasoning" }, "synthetic:reasoning");
            const current = useAgentStore.getState().messages.find((message) => message.itemId === scoped.itemId && message.threadId === scoped.threadId);
            const activityItems = { ...(current?.activityItems || {}) };
            const previous = activityItems[itemId] || "";
            const incoming = normalizeText(item.text);
            activityItems[itemId] = incoming === "已完成分析" && previous && previous !== activityPlaceholder("reasoning") ? previous : incoming;
            upsertActivityMessage({ ...scoped, title: i18n.t("agent.events.reasoning"), text: reasoningActivityText(activityItems, incoming), activityItems });
            return;
        }
        upsertActivityMessage(scopeEventChatItem(event, { ...item, id: itemId }, itemId));
    };

    const finishEmptyReasoningActivity = (event: AgentEventPayload) => {
        const itemId = event.item?.id;
        if (!itemId) return;
        const scoped = scopeEventChatItem(event, { id: "synthetic:reasoning", role: "tool", text: "" }, "synthetic:reasoning");
        const currentMessages = useAgentStore.getState().messages;
        const index = currentMessages.findIndex((message) => message.itemId === scoped.itemId && message.threadId === scoped.threadId);
        if (index < 0) return;
        const current = currentMessages[index];
        const activityItems = { ...(current.activityItems || {}) };
        delete activityItems[itemId];
        if (!Object.values(activityItems).some(isReasoningSummary)) {
            setAgentState({ messages: currentMessages.filter((_, itemIndex) => itemIndex !== index) });
            return;
        }
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: reasoningActivityText(activityItems), activityItems, detail: activityDetail(message.detail, "reasoning", "completed") } : message) });
    };

    const finishPlanActivity = (event: AgentEventPayload) => {
        const scoped = scopeEventChatItem(event, { id: "synthetic:plan", role: "tool", text: "" }, "synthetic:plan");
        const currentMessages = useAgentStore.getState().messages;
        const index = currentMessages.findIndex((message) => message.itemId === scoped.itemId && message.threadId === scoped.threadId);
        if (index < 0) return;
        const current = currentMessages[index];
        const detail = activityDetail(current.detail, "todo", turnPlanStatus(current.detail, event.status));
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, detail } : message) });
    };

    const showAgentError = (value: unknown, event?: AgentEventPayload, log = true) => {
        const error = agentErrorView(value);
        const item = event
            ? scopeEventChatItem(event, { id: "synthetic:error", role: "error", title: error.title, text: error.text }, "synthetic:error")
            : scopeChatItem({ id: createId(), role: "error", title: error.title, text: error.text }, useAgentStore.getState().activeThreadId, useAgentStore.getState().activeTurnId);
        const state = useAgentStore.getState();
        // 同等：错误消息按 itemId + threadId 判重，避免重复错误刷屏。
        const current = state.messages.find((message) => message.itemId === item.itemId && message.threadId === item.threadId);
        if (current && !normalizeText(value)) return;
        upsertActivityMessage(item);
        setAgentState({ activity: rt("processingFailed"), pendingApprovals: [] });
        if (log) addEventLog(rt("processingFailed"), error.text, value);
    };

    const handleAgentEvent = async (event: AgentEventPayload) => {
        if (event.type === "usage.updated") setAgentState({ tokenUsage: eventUsage(event) });
        const log = event.replayed ? null : formatAgentEventLog(event);
        const activity = formatAgentActivity(event);
        if (log) addEventLog(log.title, log.text);
        if (event.type === "turn.started" && (event.turnId || event.turn_id)) {
            const scope = eventScope(event);
            const current = useAgentStore.getState();
            if (!scope.threadId || !scope.turnId) return;
            liveTurnKeysRef.current.add(`${scope.threadId}\0${scope.turnId}`);
            setAgentState({ activeTurnId: scope.turnId, bootstrapStatus: null, mcpStartupStatuses: {}, messages: bindPendingTurnMessages(current.messages, scope.threadId, scope.turnId) });
        }
        if (event.type === "item.updated" && event.item?.type === "agent_message" && event.item.id) {
            const delta = stringText(event.item.delta);
            appendStreamText(event, delta || stringText(event.item.text), Boolean(delta));
            return;
        }
        if (event.type === "item.updated" && event.item) {
            appendActivityDelta(event);
            return;
        }
        if (event.type === "plan.updated" && event.turn_id) {
            const plan = formatAgentPlan(event);
            if (plan) upsertActivityMessage(scopeEventChatItem(event, { ...plan, id: "synthetic:plan" }, "synthetic:plan"));
            return;
        }
        if (event.type === "item.completed" && event.item?.type === "error") {
            showAgentError(event.item.message, event, !event.replayed);
            return;
        }
        if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.id) {
            const scoped = scopeEventChatItem(event, { id: event.item.id, role: "assistant", title: "Agent", text: stringText(event.item.text) }, event.item.id);
            const currentMessages = useAgentStore.getState().messages;
            const index = currentMessages.findIndex((message) => message.itemId === scoped.itemId && message.threadId === scoped.threadId && message.role === "assistant");
            if (index >= 0) {
                const text = stringText(event.item.text);
                setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: text || message.text, streamId: undefined } : message) });
                return;
            }
            addMessage(scoped);
            return;
        }
        if (event.type === "item.completed" && event.item?.type === "reasoning" && !activity) {
            finishEmptyReasoningActivity(event);
            return;
        }
        if (event.type === "item.completed" && !activity && event.item?.id && event.item.type === "plan") {
            const scoped = scopeEventChatItem(event, { id: event.item.id, role: "tool", text: "" }, event.item.id);
            setAgentState({ messages: useAgentStore.getState().messages.filter((item) => !(item.itemId === scoped.itemId && item.threadId === scoped.threadId)) });
            return;
        }
        if (!event.replayed && event.type === "item.completed" && event.item?.type === "image_generation" && event.item.id && event.sourceClientId === clientIdRef.current) {
            const generated = await importGeneratedImages(endpoint, token, event.item);
            if (generated.length) {
                const context = canvasContextRef.current;
                if (context) {
                    const right = Math.max(0, ...context.snapshot.nodes.map((node) => node.position.x + node.width)) + 80;
                    const ops = generated.map<CanvasAgentOp>((image, index) => {
                        const size = fitNodeSize(image.upload.width, image.upload.height);
                        return {
                            type: "add_node",
                            id: `image-${createId()}`,
                            nodeType: "image",
                            title: image.name,
                            position: { x: right + index * 40, y: index * 40 },
                            ...size,
                            metadata: imageMetadata(image.upload),
                        };
                    });
                    const result = context.applyOps(ops);
                    void postState(endpoint, token, clientIdRef.current, result);
                }
                addEventLog(rt("importGeneratedImages"), rt(context ? "addedToSourceCanvas" : "imageGenerated"));
            }
        }
        if (activity && event.item?.id) {
            upsertEventActivity(event, activity);
            return;
        }
        if (event.type === "turn.completed") {
            const scope = eventScope(event);
            if (scope.turnId) {
                finishPlanActivity(event);
                liveTurnKeysRef.current.add(`${scope.threadId}\0${scope.turnId}`);
            }
            const current = useAgentStore.getState();
            setAgentState({
                activeTurnId: current.activeTurnId === scope.turnId ? "" : current.activeTurnId,
                messages: current.messages.map((message) => message.threadId === scope.threadId && message.turnId === scope.turnId && message.streamId ? { ...message, streamId: undefined } : message),
            });
            if (event.status === "failed") showAgentError(event.error?.message, event, !event.replayed);
        }
        const item = formatAgentEvent(event);
        if (item) addMessage(scopeEventChatItem(event, { ...item, id: event.item?.id || createId() }, event.item?.id || createId()));
    };

    const appendStreamText = (event: AgentEventPayload, text: string, isDelta = false) => {
        if (!text) return;
        const itemId = event.item?.id;
        if (!itemId) return;
        const scoped = scopeEventChatItem(event, { id: itemId, role: "assistant", title: "Agent", text, streamId: itemId }, itemId);
        const currentMessages = useAgentStore.getState().messages;
        // 按 itemId + threadId 定位：scoped.id 含 turnId（pending→真实 turnId 会换 id），且同线程可能重放。
        const index = currentMessages.findIndex((message) => message.itemId === scoped.itemId && message.threadId === scoped.threadId);
        if (index < 0) {
            pushMessage(scoped);
            return;
        }
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: isDelta ? `${message.text}${text}` : mergeStreamText(message.text, text) } : message) });
    };

    const connectionStatus = engine === "web"
        ? t(webReady ? "agent.web.statusReady" : "agent.web.statusNoModel")
        : t(connectError ? "agent.status.failed" : connected ? "agent.status.connected" : enabled ? "agent.status.connecting" : "agent.status.disconnected");
    const isDark = theme.node.text === "#eceef2";
    const connectionStatusColor = engine === "web"
        ? webReady ? (isDark ? "#4ade80" : "#16a34a") : theme.node.muted
        : connectError ? (isDark ? "#f87171" : "#dc2626") : connected ? (isDark ? "#4ade80" : "#16a34a") : enabled ? (isDark ? "#fbbf24" : "#d97706") : theme.node.muted;
    const canUndoCanvasOps = useAgentStore((state) => Boolean(state.canvasContext?.canUndo));
    const handleUndoCanvasOps = () => {
        const undone = useAgentStore.getState().canvasContext?.undoOps();
        if (undone) message.success(t("agent.panel.undoSuccess"));
    };
    const moreMenuItems = [
        {
            key: "memory",
            label: t("agent.panel.memory"),
            icon: <BookMarked className="size-3.5" />,
            onClick: () => setAgentState({ activeTab: "memory" }),
        },
        {
            key: "brandKits",
            label: "品牌套件",
            icon: <Palette className="size-3.5" />,
            onClick: () => setAgentState({ activeTab: "brandKits" }),
        },
        ...(engine === "web" || !bridgeEnabled
            ? [
                  {
                      key: "skillPacks",
                      label: t("agent.panel.skillPacks"),
                      icon: <Package className="size-3.5" />,
                      onClick: () => setAgentState({ activeTab: "skillPacks" }),
                  },
              ]
            : []),
        ...(bridgeEnabled && engine === "bridge"
            ? [
                  {
                      key: "skills",
                      label: `${t("agent.panel.skills")}${skillCount ? ` (${skillCount})` : ""}`,
                      icon: <Sparkles className="size-3.5" />,
                      onClick: () => setAgentState({ activeTab: "skills" }),
                  },
              ]
            : []),
        {
            key: "log",
            label: `${t("agent.panel.logs")}${eventLogs.length ? ` (${eventLogs.length})` : ""}`,
            icon: <Terminal className="size-3.5" />,
            onClick: () => setAgentState({ activeTab: "log" }),
        },
        ...(bridgeEnabled
            ? [
                  {
                      key: "setup",
                      label: "连接设置",
                      icon: <PlugZap className="size-3.5" style={{ color: connectionStatusColor }} />,
                      onClick: () => setAgentState({ activeTab: "setup" }),
                  },
              ]
            : []),
    ];
    const subpageTitle = activeTab === "history"
        ? t("agent.panel.history")
        : activeTab === "memory"
            ? t("agent.panel.memory")
            : activeTab === "brandKits"
                ? "品牌套件"
                : activeTab === "skillPacks"
                ? t("agent.panel.skillPacks")
                : activeTab === "skills"
                    ? t("agent.panel.skills")
                    : activeTab === "log"
                        ? t("agent.panel.logs")
                        : activeTab === "setup"
                            ? "连接设置"
                            : "";
    const inMoreView = activeTab === "memory" || activeTab === "brandKits" || activeTab === "skillPacks" || activeTab === "skills" || activeTab === "log" || activeTab === "setup";
    const canStartNewThread = (engine === "web" ? webReady : connected) && !loadingThreads && !sending && !waiting && !conversationBusy;
    const isAuthenticated = useUserStore((state) => Boolean(state.user));
    const guestComposerPreview = Boolean(composerOnly) && !isAuthenticated;
    const content = (
        <>
            {!composerOnly && (
            <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3" style={{ borderColor: theme.node.stroke }}>
                <div className="flex min-w-0 items-center gap-1.5">
                    {activeTab !== "chat" ? (
                        <button
                            type="button"
                            className="inline-flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.node.text }}
                            onClick={() => setAgentState({ activeTab: "chat" })}
                        >
                            <ArrowLeft className="size-3.5 shrink-0" />
                            <span className="truncate">{subpageTitle}</span>
                        </button>
                    ) : (
                        <span
                            className="grid size-8 place-items-center rounded-lg"
                            style={{ color: theme.node.text }}
                            aria-label={t("agent.panel.chat")}
                            title={t("agent.panel.chat")}
                        >
                            <Bot className="size-4" />
                        </span>
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                    {canUndoCanvasOps ? (
                        <Tooltip title={t("agent.panel.undoLastOps")} placement="bottom">
                            <Button size="small" type="text" className="!h-8 !w-8 !min-w-8 !px-0" aria-label={t("agent.panel.undoLastOps")} style={{ color: theme.node.muted }} icon={<Undo2 className="size-3.5" />} onClick={handleUndoCanvasOps} />
                        </Tooltip>
                    ) : null}
                    <Tooltip title={t("agent.panel.history")} placement="bottom">
                        <Button
                            size="small"
                            type="text"
                            className="!h-8 !w-8 !min-w-8 !px-0"
                            aria-label={t("agent.panel.history")}
                            style={{ color: activeTab === "history" ? theme.node.text : theme.node.muted, background: activeTab === "history" ? theme.toolbar.activeBg : undefined }}
                            icon={<History className="size-3.5" />}
                            onClick={() => {
                                const next = activeTab === "history" ? "chat" : "history";
                                setAgentState({ activeTab: next });
                                if (next === "history") void refreshUnifiedThreads();
                            }}
                        />
                    </Tooltip>
                    <Tooltip title={t("agent.history.newThread")} placement="bottom">
                        <Button size="small" type="text" className="!h-8 !w-8 !min-w-8 !px-0" aria-label={t("agent.history.newThread")} disabled={!canStartNewThread} style={{ color: theme.node.muted }} icon={<Plus className="size-3.5" />} onClick={startNewThread} />
                    </Tooltip>
                    <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: moreMenuItems }}>
                        <Tooltip title={t("agent.panel.more")} placement="bottom">
                            <Button size="small" type="text" className="!h-8 !w-8 !min-w-8 !px-0" aria-label={t("agent.panel.more")} style={{ color: inMoreView ? theme.node.text : theme.node.muted, background: inMoreView ? theme.toolbar.activeBg : undefined }} icon={<MoreHorizontal className="size-4" />} />
                        </Tooltip>
                    </Dropdown>
                    <button
                        type="button"
                        className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        aria-label={t("agent.panel.collapseLabel")}
                        title={t("agent.panel.collapse")}
                        style={{ color: theme.node.muted }}
                        onClick={() => closePanel()}
                    >
                        <PanelRightClose className="size-4" />
                    </button>
                </div>
            </header>
            )}

            {!composerOnly && activeTab === "setup" ? (
                <AgentConnectView
                    theme={theme}
                    url={url}
                    token={token}
                    enabled={enabled}
                    connected={connected}
                    activity={activity}
                    connectError={connectError}
                    onUrlChange={(url) => setAgentState({ url, connectError: "" })}
                    onTokenChange={(token) => setAgentState({ token, connectError: "" })}
                    onToggleEnabled={toggleAgentConnection}
                />
            ) : activeTab === "skills" ? (
                <AgentSkillsView clientId={clientIdRef.current} />
            ) : activeTab === "skillPacks" ? (
                <AgentSkillPackView />
            ) : activeTab === "memory" ? (
                <AgentMemoryView onJumpThread={(threadId) => void resumeThread(threadId)} />
            ) : activeTab === "brandKits" ? (
                <AgentBrandKitView />
            ) : activeTab === "history" ? (
                <AgentHistoryView
                    theme={theme}
                    threads={threads}
                    activeThreadId={activeThreadId}
                    workspacePath={workspacePath}
                    loading={loadingThreads}
                    busy={sending || waiting || conversationBusy}
                    connected={engine === "web" ? webReady : connected}
                    onRefresh={() => void refreshUnifiedThreads()}
                    onNewThread={() => void startNewThread()}
                    onResumeThread={(threadId) => void resumeThread(threadId)}
                    onDeleteThreads={confirmDeleteThreads}
                />
            ) : activeTab === "log" ? (
                <AgentLogView
                    logs={eventLogs}
                    theme={theme}
                    context={{ endpoint, connected, enabled, activity, waiting, sending, messages: messageCount, pendingTool: pendingTool?.name }}
                    onClear={clearEventLogs}
                    onCopied={(text) => message.success(text)}
                    onCopyBlocked={(text) => message.warning(text)}
                    // 幻觉修复件⑥：导出诊断（事件日志 + 助手消息取证 trace）。messages 走 imperative
                    // getState 读取，不进订阅（#185：messages 订阅会每帧重渲染面板）。
                    onExportDiagnostics={() => {
                        const state = useAgentStore.getState();
                        exportDiagnosticsAsMarkdown(state.eventLogs, state.messages, { endpoint: state.url, connected: state.connected, activity: state.activity });
                        message.success(rt("logExported"));
                    }}
                />
            ) : (
                <>
                    {!composerOnly && (messageCount === 0 && !pendingTool && !pendingApprovals.length ? (
                        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 pb-16">
                            <img
                                src={`${import.meta.env.BASE_URL}agent-welcome.webp`}
                                alt=""
                                draggable={false}
                                decoding="async"
                                className="w-[85px] select-none rounded-xl"
                            />
                            <div className="text-sm text-neutral-500 dark:text-neutral-400">{t("agent.chat.welcomeGreeting")}</div>
                        </div>
                    ) : (
                        <AgentChatTimeline theme={theme} pendingTool={pendingTool} pendingApprovals={pendingApprovals} sending={sending} waiting={waiting} onRejectTool={rejectPendingTool} onApproveTool={(options) => void approvePendingTool(options)} onApprovalDecision={decideApproval} alwaysAllowAvailable={engine === "web" && permissionMode !== "full"} budgetPrompt={engine === "web" ? budgetPrompt : null} onBudgetContinue={() => resolveBudgetPrompt(true)} onBudgetWrapup={() => resolveBudgetPrompt(false)} onRetryTurn={engine === "web" ? retryAgentTurn : undefined} onCiteToCanvas={engine === "web" ? citeAgentMessage : undefined} />
                    ))}
                    {!composerOnly && <AgentTaskProgress theme={theme} busy={sending || waiting} />}
                    <AgentChatComposer
                        prompt={prompt}
                        attachments={attachments.map((attachment) => agentAttachmentToChatAttachment(attachment, endpoint, token))}
                        disabled={guestComposerPreview ? false : engine === "web" ? !webReady || loadingThreads : !connected || !conversationReady || loadingThreads}
                        sending={sending || waiting}
                        placeholder={guestComposerPreview
                            ? t(composerPlaceholderKey)
                            : engine === "web"
                                ? webReady ? t(composerPlaceholderKey) : t("agent.panel.webModelMissing")
                                : conversation.status === "idle" || conversation.status === "preparing"
                                    ? t("agent.panel.mcpInitializing")
                                    : conversation.status === "failed"
                                        ? t("agent.panel.initFailed")
                                        : t(composerPlaceholderKey)}
                        mentionReferences={composerMentions}
                        theme={theme}
                        onPromptChange={(prompt) => setAgentState({ prompt })}
                        onSubmit={() => {
                            if (!requireLogin()) return;
                            if (onInterceptSubmit) {
                                onInterceptSubmit(prompt);
                                setAgentState({ prompt: "" });
                            } else {
                                void sendPrompt();
                            }
                        }}
                        onStop={stopTurn}
                        onAddFiles={guestComposerPreview ? () => { requireLogin(); } : addAttachments}
                        onRemoveAttachment={removeAttachment}
                        onAddDocFiles={engine === "web" ? (guestComposerPreview ? () => { requireLogin(); } : addDocAttachments) : undefined}
                        onRemoveDocAttachment={engine === "web" ? removeDocAttachment : undefined}
                        confirmTools={confirmTools}
                        onConfirmToolsChange={(confirmTools) => setAgentState({ confirmTools })}
                        permissionMode={permissionMode}
                        onPermissionModeChange={changePermissionMode}
                        engine={engine}
                        onEngineChange={handleEngineChange}
                        bridgeEnabled={bridgeEnabled}
                        modelConfig={agentModelConfig}
                        models={models}
                        model={model}
                        reasoningEffort={reasoningEffort}
                        onModelChange={(model) => {
                            const selected = models.find((item) => item.model === model);
                            if (!selected) return;
                            const effort = selected.defaultReasoningEffort || selected.supportedReasoningEfforts[0]?.reasoningEffort;
                            localStorage.setItem("canvas-agent-model", model);
                            if (effort) localStorage.setItem("canvas-agent-reasoning-effort", effort);
                            setAgentState({ model, ...(effort ? { reasoningEffort: effort } : {}) });
                        }}
                        onReasoningEffortChange={(reasoningEffort) => {
                            localStorage.setItem("canvas-agent-reasoning-effort", reasoningEffort);
                            setAgentState({ reasoningEffort });
                        }}
                        left={
                            attachments.length ? (
                                <span className="hidden text-[11px] @min-[660px]:inline" style={{ color: theme.node.muted }}>
                                    {formatBytes(attachmentPayloadBytes(attachments))} / 30MB
                                </span>
                            ) : null
                        }
                        borderless={borderless}
                        hideSelectionCapsule={Boolean(composerOnly)}
                        popoverSide={composerOnly ? "bottom" : "top"}
                    />
                </>
            )}
        </>
    );

    if (headless) return null;
    return embedded ? content : null;
}

function acquireAgentClientId() {
    const scope = globalThis as AgentClientGlobal;
    scope.__infiniteCanvasAgentClientIdPromise ||= (async () => {
        const storedClientId = readAgentClientId();
        let clientId = storedClientId || randomId();
        if (!navigator.locks) {
            if (!storedClientId) saveAgentClientId(clientId);
            return clientId;
        }
        while (true) {
            const acquired = await new Promise<boolean>((resolve, reject) => {
                void navigator.locks.request(`infinite-canvas-agent:${clientId}`, { ifAvailable: true }, async (lock) => {
                    if (!lock) return resolve(false);
                    resolve(true);
                    await new Promise<void>(() => undefined);
                }).catch(reject);
            });
            if (acquired) {
                saveAgentClientId(clientId);
                return clientId;
            }
            clientId = randomId();
        }
    })().catch(() => {
        const clientId = randomId();
        saveAgentClientId(clientId);
        return clientId;
    });
    return scope.__infiniteCanvasAgentClientIdPromise;
}

function readAgentClientId() {
    try {
        return sessionStorage.getItem("canvas-agent-client-id") || "";
    } catch {
        return "";
    }
}

function saveAgentClientId(clientId: string) {
    try {
        sessionStorage.setItem("canvas-agent-client-id", clientId);
    } catch {
        // The in-memory identity still keeps request ownership consistent within the current page session.
    }
}

function eventScope(event: AgentEventPayload) {
    return {
        threadId: event.threadId || event.thread_id || "",
        turnId: event.turnId || event.turn_id || "",
    };
}

function scopeEventChatItem(event: AgentEventPayload, item: AgentChatItem, itemId: string) {
    const scope = eventScope(event);
    return scopeChatItem({ ...item, itemId }, scope.threadId, scope.turnId);
}

function approvalActivity(pendingApprovals: AgentPendingApproval[], waiting: boolean, fallback: string) {
    if (pendingApprovals.length) return rt("awaitingApproval");
    return waiting ? rt("codexRunning") : fallback;
}

async function attachmentNodeOps(endpoint: string, token: string, clientId: string, value: unknown): Promise<CanvasAgentOp[]> {
    const nodes = Array.isArray(value) ? value : [];
    if (!nodes.length) throw new Error(rt("noImageAttachments"));
    return await Promise.all(
        nodes.map(async (value) => {
            const item = value as { id?: unknown; attachmentId?: unknown; title?: unknown; position?: unknown };
            const id = String(item.id || "");
            const attachmentId = String(item.attachmentId || "");
            if (!id || !attachmentId) throw new Error(rt("invalidAttachmentNode"));
            const res = await fetch(`${endpoint}/agent/attachments/${encodeURIComponent(attachmentId)}?token=${encodeURIComponent(token)}&clientId=${encodeURIComponent(clientId)}`);
            if (!res.ok) {
                const body = (await res.json().catch(() => null)) as { error?: string } | null;
                throw new Error(body?.error || rt("attachmentReadFailed"));
            }
            // 外部 Agent 产出的图算生成结果，按原图落库（用户要能原样下载）。
            const image = await uploadImage(await res.blob(), { compress: false });
            const size = fitNodeSize(image.width, image.height);
            const position = item.position && typeof item.position === "object" ? (item.position as { x?: unknown; y?: unknown }) : {};
            return {
                type: "add_node" as const,
                id,
                nodeType: "image" as const,
                title: String(item.title || rt("referenceImage")),
                position: { x: Number(position.x) || 0, y: Number(position.y) || 0 },
                width: size.width,
                height: size.height,
                metadata: imageMetadata(image),
            };
        }),
    );
}

function createId() {
    return randomId();
}

/** 连续未命中才告警，避免首个增量「正常新建」路径误报（见 appendWeb* 注释）。 */
const STREAM_MISS_THRESHOLD = 3;

/** 流式未命中计数（键 = tag:assistantId）。模块级 Map，轮次结束后自行清空。 */
const agentStreamMissRef = new Map<string, number>();

/**
 * 流式增量定位诊断：`scopeChatItem` 会把消息 `id` 重写成 `agentMessageId(...)`，
 * 调用方的原始 id 只留在 `itemId`。若哪天有人改回按 `id` 查找，命中率会瞬间掉到 0，
 * 但界面只是「每帧只剩最后一小段」，完全静默。这里用「连续未命中」计数把它显式化。
 *
 * 返回 true 表示这次 index<0 属于正常的「首个增量建占位」路径，无需告警。
 */
function trackStreamMiss(tag: string, assistantId: string, index: number, messageCount: number) {
    const key = `${tag}:${assistantId}`;
    if (index >= 0) {
        const missed = agentStreamMissRef.get(key) || 0;
        if (missed > 0 && import.meta.env.DEV) console.debug(`[agent-stream] ${tag} 恢复正常命中（此前连续未命中 ${missed} 次）`);
        agentStreamMissRef.delete(key);
        return false;
    }
    const missed = (agentStreamMissRef.get(key) || 0) + 1;
    agentStreamMissRef.set(key, missed);
    if (missed >= STREAM_MISS_THRESHOLD) {
        console.warn(
            `[agent-stream] ${tag} 连续 ${missed} 次按 assistantId 未命中消息！`,
            { assistantId, messageCount, messageIds: useAgentStore.getState().messages.map((m) => ({ id: m.id, itemId: m.itemId, role: m.role })) },
            "排查方向：①增量回调查找必须用 `itemId`（scopeChatItem 会重写 `id`）；②确认当前 threadId 未被切换/清空。",
        );
    }
    return true;
}

async function createMessageAttachmentMetadata(item: AgentAttachment) {
    const url = Math.max(item.width, item.height) > MESSAGE_PREVIEW_LONG_EDGE || item.dataUrl.length > MESSAGE_PREVIEW_MAX_LENGTH
        ? await upscaleDataUrl(item.dataUrl, { targetLongEdge: MESSAGE_PREVIEW_LONG_EDGE, algorithm: "high" })
        : item.dataUrl;
    return { id: item.id, name: item.name, type: item.type, size: item.size, width: item.width, height: item.height, url };
}

function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}

async function importGeneratedImages(endpoint: string, token: string, item: AgentEventItem) {
    const sources = Array.from(generatedImageSources(item));
    return await Promise.all(
        sources.map(async (source, index) => {
            const response = source.startsWith("data:image/")
                ? await fetch(source)
                : await fetch(`${endpoint}/agent/local-image?token=${encodeURIComponent(token)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: source }) });
            if (!response.ok) throw new Error(rt("generatedImageReadFailed"));
            const blob = await response.blob();
            const upload = await uploadImage(blob, { compress: false });
            const dataUrl = await readDataUrl(blob);
            const name = source.startsWith("/") ? source.split("/").at(-1) || rt("generatedImageName", { index: index + 1 }) : rt("generatedImageName", { index: index + 1 });
            return { upload, name, attachment: { id: createId(), name, type: blob.type || upload.mimeType, size: blob.size, width: upload.width, height: upload.height, url: upload.url, dataUrl } };
        }),
    );
}

function generatedImageSources(value: unknown, result = new Set<string>()) {
    if (typeof value === "string") {
        if (value.startsWith("data:image/") || (/^\/.+\.(?:avif|gif|jpe?g|png|webp)$/i.test(value) && !value.includes("\n"))) result.add(value);
        return result;
    }
    if (Array.isArray(value)) value.forEach((item) => generatedImageSources(item, result));
    else if (value && typeof value === "object") Object.values(value).forEach((item) => generatedImageSources(item, result));
    return result;
}

function readDataUrl(file: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error || new Error(rt("imageReadFailed")));
        reader.readAsDataURL(file);
    });
}

function delay(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
