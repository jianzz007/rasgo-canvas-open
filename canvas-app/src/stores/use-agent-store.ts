import { create } from "zustand";
import i18n from "@/i18n";

import type { CanvasAgentOp, CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { ParsedDocument } from "@/lib/agent/doc-parse";
import { appendProposalPrefsToPrompt, clearPersistedProposal, readPersistedProposal, shouldRebuildProposal, writePersistedProposal, type ProposalExecutionPrefs, type ProposalSignalMessage, type ProposalStorage, type RecoverableProposal } from "@/lib/agent/proposal-recovery";

export type AgentChatRole = "user" | "assistant" | "system" | "tool" | "error";
export type AgentAttachment = { id: string; name: string; type: string; size: number; width: number; height: number; url: string; dataUrl: string };
export type AgentMessageAttachment = Pick<AgentAttachment, "id" | "name" | "url"> & Partial<Pick<AgentAttachment, "type" | "size" | "width" | "height" | "dataUrl">> & { /** 生成中占位（无 url，渲染加载状态框，完成后被真实产物覆盖）。 */ loading?: boolean };
export type AgentCanvasReference = Pick<CanvasResourceReference, "nodeId" | "label" | "title" | "kind" | "previewUrl" | "text">;
export type AgentSkillReference = { name: string; path: string; displayName?: string; coverUrl?: string };
export type AgentChatItem = { id: string; itemId?: string; clientMessageId?: string; threadId?: string; turnId?: string; role: AgentChatRole; title?: string; text: string; meta?: string; detail?: unknown; attachments?: AgentMessageAttachment[]; canvasReferences?: AgentCanvasReference[]; skill?: AgentSkillReference; streamId?: string; activityItems?: Record<string, string>;
    /** 本轮生成过（含失败）的画布节点 id：用户事后在画布手动重试成功时，agent:node-image-ready 事件据此把补产的图补回本条消息的卡片。 */
    generationNodeIds?: string[];
    /** 思考态区块（X Think 渲染）：与正文 text 分离，避免占用正文位置。
     *  - reasoningLabel：状态标题（如「深度思考中」/「已完成思考」/「正在生成」）
     *  - reasoningText：思考全文（模型 reasoning_content），点开可见
     *  - reasoningActive：为真时 Think 显示 loading 动画（思考/生成进行中） */
    reasoningLabel?: string; reasoningText?: string; reasoningActive?: boolean;
    /** 幻觉修复件④/⑤：单轮取证 trace（闸门状态 + 实况），随消息落盘供导出诊断；inline import 避免与 runtime 的 store 依赖成环。 */
    trace?: import("@/lib/agent/web-agent-runtime").AgentTurnTrace;
    /** 本轮对话实际消耗的积分（由服务端 credit_ledger 真实流水对账，随线程持久化）。 */
    creditsCost?: number;
    /** 本轮消耗明细（如「对话 2 积分 · 生图 18 积分」），供底部悬停查看。 */
    creditsDetail?: string };
export type AgentEventLog = { id: string; time: string; title: string; text: string; raw?: unknown };
export type AgentPendingToolCall = { requestId: string; name: string; input?: { ops?: CanvasAgentOp[]; path?: string } & Record<string, unknown>; /** 付费视频确认（2026-12-23）：该卡是视频生成单独确认，不给「本会话总是允许」。 */ paidVideo?: boolean; /** 视频生成确认卡上的预估积分（算不出则缺省）。 */ estimatePoints?: number; /** 预估积分的悬停算式（如「9 积分/秒 × 6 秒」，算不出缺省）。 */ estimateLines?: string[]; /** 确认卡按当前选择重算预估积分时用的参考视频总时长（秒）。 */ estimateRefVideoSeconds?: number };
/** Agent 权限两档（2026-12-09 用户拍板去掉「请求批准」）：automatic=生成直接跑、删除/破坏性操作前仍问；full=全部自动含删除。 */
export type AgentPermissionMode = "automatic" | "full";

const PERMISSION_MODE_KEY = "canvas-agent-permission-mode";

/** 读档位并迁移存量：只认 full，其余（含旧值 request、空、未知值）一律落 automatic，并回写本地，避免留无效值。 */
function loadPermissionMode(): AgentPermissionMode {
    if (typeof window === "undefined") return "automatic";
    try {
        const stored = localStorage.getItem(PERMISSION_MODE_KEY);
        const mode: AgentPermissionMode = stored === "full" ? "full" : "automatic";
        if (stored !== mode) localStorage.setItem(PERMISSION_MODE_KEY, mode);
        return mode;
    } catch {
        return "automatic";
    }
}
export type AgentReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export type AgentModel = {
    id: string;
    model: string;
    displayName: string;
    defaultReasoningEffort: AgentReasoningEffort;
    supportedReasoningEfforts: Array<{ reasoningEffort: AgentReasoningEffort; description?: string }>;
    isDefault?: boolean;
};
export type AgentApprovalDecision = "accept" | "acceptForSession" | "decline";
export type AgentPendingApproval = { requestId: string; method: string; threadId?: string; turnId?: string; itemId?: string; reason?: string; command?: unknown; cwd?: string; grantRoot?: string; networkApprovalContext?: unknown; permissions?: unknown; deciding?: AgentApprovalDecision };
/** 任务运行中排队的完整一轮对话：文字 + 附件 + 画布引用在入队时整体快照，出队原样执行（修复旧 queuedPrompt 只存文字丢上下文）。 */
export type AgentQueuedTurn = { id: string; text: string; files: AgentAttachment[]; canvasReferences: CanvasResourceReference[]; /** 读文档功能：排队轮快照的文档附件（runWebTurn 出队时临时回填 store 注入）。 */ docs?: ParsedDocument[] };
/** 模式二（画布模型）任务额度档位：standard=12 轮/9 万字，long=30 轮/20 万字（预设值见 web-agent-runtime 的 WEB_BUDGET_PRESETS）。 */
export type AgentBudgetMode = "standard" | "long";
/** 方案确认制（方案一）：模型提交的候选方向 + 用户选定的放行记录（选定后闸门放行，prompt 即后续生图文本）。 */
export type AgentProposalChoice = { label: string; prompt: string };
export type AgentCanvasContext = { snapshot: CanvasAgentSnapshot; applyOps: (ops?: CanvasAgentOp[]) => CanvasAgentSnapshot; undoOps: () => CanvasAgentSnapshot | null; canUndo: boolean };
export type AgentThreadSummary = { id: string; preview: string; name?: string | null; pinnedAt?: number; cwd?: string; status?: string; source?: unknown; createdAt?: number; updatedAt?: number };
export type AgentTokenUsage = { input: number; cached: number; output: number };
export type AgentBootstrapStatus = { key: string; text: string; detail: string; status: "running" | "ready" | "error" };
export type AgentConversationState = {
    revision: number;
    conversationId: string;
    threadId: string;
    status: "idle" | "preparing" | "ready" | "warning" | "running" | "failed";
    mcpStatuses: Record<string, { status: "starting" | "ready" | "failed" | "cancelled"; error?: string | null; failureReason?: string | null }>;
    sourceClientId?: string;
    error?: string;
};
export type AgentPanelTab = "chat" | "setup" | "history" | "skills" | "skillPacks" | "memory" | "brandKits" | "log";

const CONNECT_TIMEOUT_MS = 6000;
let agentSource: EventSource | null = null;
let connectTimer: ReturnType<typeof setTimeout> | null = null;

// ── 幻觉修复件⑤：事件日志（AgentLogView 数据源）写穿 localStorage ─────────────
// 事件日志此前只在内存（slice(-160)，刷新即丢），幻觉取证链依赖它留存——写穿落盘。
// raw 字段可能很大且非白名单，落盘时剥离；容量上限沿用 160 条。
const EVENT_LOGS_STORAGE_KEY = "infinite-canvas:agent-event-logs";
const EVENT_LOGS_KEEP = 160;

const proposalStorage: ProposalStorage | null = typeof window === "undefined" ? null : localStorage;

function loadPersistedEventLogs(): AgentEventLog[] {
    if (typeof window === "undefined") return [];
    try {
        const parsed = JSON.parse(localStorage.getItem(EVENT_LOGS_STORAGE_KEY) || "[]") as AgentEventLog[];
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter((item) => item && typeof item.id === "string" && typeof item.time === "string" && typeof item.title === "string" && typeof item.text === "string")
            .slice(-EVENT_LOGS_KEEP);
    } catch {
        return [];
    }
}

/** 取证日志尽力落盘：白名单字段序列化，配额满等写入失败静默（不阻塞主流程）。 */
function persistEventLogs(logs: AgentEventLog[]) {
    if (typeof window === "undefined") return;
    try {
        localStorage.setItem(EVENT_LOGS_STORAGE_KEY, JSON.stringify(logs.slice(-EVENT_LOGS_KEEP).map((item) => ({ id: item.id, time: item.time, title: item.title, text: item.text }))));
    } catch {
        /* 落盘失败不阻塞（内存里仍有） */
    }
}

type AgentStore = {
    width: number;
    panelOpen: boolean;
    panelMounted: boolean;
    panelClosing: boolean;
    canvasContext: AgentCanvasContext | null;
    /** Agent 引擎：bridge = 桥接 Agent（模式一），web = 画布模型（模式二，浏览器内直调 text 模型）。 */
    engine: "bridge" | "web";
    /** 模式二使用的画布模型（channelId::modelName 编码）；空值回落配置页默认文本模型。 */
    webModel: string;
    /** 自定义模式下的生图模型（channelId::modelName 编码）；空值回落配置页默认生图模型。 */
    agentImageModel: string;
    /** 自定义模式下的生视频模型；空值回落配置页默认生视频模型。 */
    agentVideoModel: string;
    url: string;
    token: string;
    connected: boolean;
    enabled: boolean;
    silentConnect: boolean;
    prompt: string;
    /** 创作页提交时递增；面板 effect 看到即尝试按当前引擎自动 send（仅 web 模式会真正自循环生成）。 */
    autoSubmitTick: number;
    attachments: AgentAttachment[];
    canvasReferences: CanvasResourceReference[];
    /** 画布右键「引用画布素材」待注入队列：首次懒加载打开 Agent 面板时由输入框挂载后消费，避免 setTimeout 竞态丢引用。 */
    pendingInsertReferences: CanvasResourceReference[];
    /** 读文档功能（2026-10-14）：待发送的文档附件（前端解析后的纯文本），与图片附件分开存。不持久化（content 体积大，刷新丢弃优于静默丢失）。 */
    docAttachments: ParsedDocument[];
    sending: boolean;
    waiting: boolean;
    /** 任务运行中用户发送的消息队列：当前轮完成后自动按序发出（Codex 式排队）。整轮快照（文字+附件+引用），深度 3，不持久化（附件 dataUrl 体积大，刷新丢弃优于静默丢失）。 */
    queuedTurns: AgentQueuedTurn[];
    messages: AgentChatItem[];
    tokenUsage: AgentTokenUsage | null;
    eventLogs: AgentEventLog[];
    threads: AgentThreadSummary[];
    activeThreadId: string;
    activeTurnId: string;
    workspacePath: string;
    loadingThreads: boolean;
    /** 用户在输入框上方点「×」跳过自动带入的画布选区指纹（切换选区自动重置）。 */
    skippedSelectionKey: string;
    /** 用户在多选预览条中逐个移出的节点 ID，切换画布选区时自动重置。 */
    dismissedSelectionNodeIds: string[];
    activeTab: AgentPanelTab;
    confirmTools: boolean;
    permissionMode: AgentPermissionMode;
    /** 模式二任务额度档位（轮数/上下文预算），standard | long；localStorage 持久化。 */
    webBudgetMode: AgentBudgetMode;
    /** 方案确认制：模型最近一次经 propose_generation_plan 提交的方案（未选定时非空）；选定后转 acceptedProposal。 */
    agentProposal: import("@/lib/agent/agent-tools").AgentGenerationProposal | null;
    /** 方案确认制：用户选定的方案（非空时生图闸门放行，一轮结束后清空）。 */
    acceptedProposal: import("@/lib/agent/agent-tools").AgentAcceptedProposal | null;
    models: AgentModel[];
    model: string;
    reasoningEffort: AgentReasoningEffort | "";
    activity: string;
    conversation: AgentConversationState;
    bootstrapStatus: AgentBootstrapStatus | null;
    mcpStartupStatuses: Record<string, AgentBootstrapStatus>;
    connectError: string;
    pendingTool: AgentPendingToolCall | null;
    pendingApprovals: AgentPendingApproval[];
    setAgentState: (patch: Partial<Omit<AgentStore, "setAgentState" | "connectAgent" | "disconnectAgent" | "addMessage" | "addEventLog" | "clearEventLogs" | "openPanel" | "closePanel" | "togglePanel" | "setCanvasContext" | "resetForLogout">>) => void;
    openPanel: () => void;
    closePanel: () => void;
    togglePanel: () => void;
    setCanvasContext: (context: AgentCanvasContext | null) => void;
    connectAgent: (options?: { silent?: boolean }) => void;
    disconnectAgent: (patch?: Partial<Omit<AgentStore, "setAgentState" | "connectAgent" | "disconnectAgent" | "addMessage" | "addEventLog" | "clearEventLogs" | "openPanel" | "closePanel" | "togglePanel" | "setCanvasContext" | "resetForLogout">>) => void;
    /** 登出/切号时清空内存里的账号级会话数据，防止同标签页换账号后串号。 */
    resetForLogout: () => void;
    addMessage: (item: AgentChatItem) => void;
    /** 方案确认制：用户点选方案卡上的某个方向——登记放行记录并清掉在途方案（方案卡 UI 随之消失）。 */
    chooseProposal: (planId: string, index: number, prefs?: ProposalExecutionPrefs) => void;
    /** 方案确认制：丢弃在途方案（换一批/用户忽略），不产生放行记录。 */
    dismissProposal: () => void;
    /**
     * 方案确认制 · 在途方案的刷新恢复（2026-10-14 二把手拍板 ①+③）。
     * 判据与持久化读写全在 proposal-recovery.ts（纯函数、可 node 跑用例）；这里只做 store 接线：
     * 提交即落盘（绑定当前线程）、两个决策出口与生成轮接管即清盘、切回线程时按判据重建卡。
     * 不自动恢复的代价=用户刷新后卡没了、选择无从点起；乱恢复的代价=历史线程被旧方案卡骚扰。
     */
    setProposal: (proposal: { id: string; options: Array<{ label: string; prompt: string }>; note?: string; mediaType?: "image" | "video" }) => void;
    /** 有已完成的生成轮接管流程时调用：清掉在途方案的持久化（此后不再恢复旧卡）。 */
    supersedePendingProposal: () => void;
    /**
     * 刷新/切线程恢复：按判据决定是否把持久化方案重建为在途卡。
     * 返回是否重建；调用方只传线程 id 与该线程消息（已过滤、时间正序）。
     */
    recoverProposalForThread: (threadId: string, messages: readonly ProposalSignalMessage[]) => boolean;
    addEventLog: (item: AgentEventLog) => void;
    clearEventLogs: () => void;
};

export const CANVAS_AGENT_PANEL_MOTION_MS = 500;
let panelCloseTimer: ReturnType<typeof setTimeout> | null = null;

export const useAgentStore = create<AgentStore>((set, get) => ({
    width: typeof window === "undefined" ? 440 : Number(localStorage.getItem("canvas-agent-panel-width")) || 440,
    panelOpen: false,
    // 默认不挂载：panelMounted=true 会让 UserLayout 首屏就渲染 AgentPanel，
    // 连带拉 agent-chat → agent-chat-message → streamdown → vendor-markdown（533KB）。
    // 只有 openPanel() 或用户主动展开时才置 true（2026-12-06 审查员实测首屏仍在下载 markdown）。
    panelMounted: false,
    panelClosing: false,
    canvasContext: null,
    engine: typeof window === "undefined" ? "bridge" : (localStorage.getItem("infinite-canvas:agent-engine") as "bridge" | "web") || "bridge",
    webModel: typeof window === "undefined" ? "" : localStorage.getItem("infinite-canvas:agent-web-model") || "",
    agentImageModel: typeof window === "undefined" ? "" : localStorage.getItem("infinite-canvas:agent-image-model") || "",
    agentVideoModel: typeof window === "undefined" ? "" : localStorage.getItem("infinite-canvas:agent-video-model") || "",
    url: (() => {
        if (typeof window === "undefined") return "http://127.0.0.1:17372";
        const fallback = window.location.port === "3330" ? "http://127.0.0.1:17373" : "http://127.0.0.1:17372";
        const saved = localStorage.getItem("canvas-agent-url")?.trim();
        return !saved || saved === "http://127.0.0.1:17371" ? fallback : saved;
    })(),
    token: typeof window === "undefined" ? "" : localStorage.getItem("canvas-agent-token") || "",
    connected: false,
    enabled: false,
    silentConnect: false,
    prompt: "",
    autoSubmitTick: 0,
    attachments: [],
    canvasReferences: [],
    pendingInsertReferences: [],
    docAttachments: [],
    sending: false,
    waiting: false,
    queuedTurns: [],
    messages: [],
    tokenUsage: null,
    eventLogs: loadPersistedEventLogs(),
    threads: [],
    activeThreadId: "",
    activeTurnId: "",
    workspacePath: "",
    loadingThreads: false,
    skippedSelectionKey: "",
    dismissedSelectionNodeIds: [],
    activeTab: "chat",
    confirmTools: false,
    permissionMode: loadPermissionMode(),
    webBudgetMode: "long",
    agentProposal: null,
    acceptedProposal: null,
    models: [],
    model: typeof window === "undefined" ? "" : localStorage.getItem("canvas-agent-model") || "",
    reasoningEffort: typeof window === "undefined" ? "" : (localStorage.getItem("canvas-agent-reasoning-effort") as AgentReasoningEffort) || "",
    activity: i18n.t("agent.state.ready"),
    conversation: { revision: 0, conversationId: "", threadId: "", status: "idle", mcpStatuses: {} },
    bootstrapStatus: null,
    mcpStartupStatuses: {},
    connectError: "",
    pendingTool: null,
    pendingApprovals: [],
    setAgentState: (patch) => set(patch),
    // 打开面板默认落在对话页签；连接设置仅通过面板内状态按钮进入。
    openPanel: () => {
        if (panelCloseTimer) {
            clearTimeout(panelCloseTimer);
            panelCloseTimer = null;
        }
        set({ panelOpen: true, panelMounted: true, panelClosing: false, activeTab: "chat" });
    },
    closePanel: () => {
        if (!get().panelOpen) return;
        if (panelCloseTimer) {
            clearTimeout(panelCloseTimer);
            panelCloseTimer = null;
        }
        // 收起时把留在面板里的焦点还掉。面板收起后不卸载（宽度收到 0），而画布背景点击是
        // preventDefault 的、不会转移焦点 —— 不还的话焦点会一直卡在已隐藏的聊天输入框里，
        // 之后画布上的 Ctrl+V 会被当成「输入框内粘贴」静默吞掉（键盘快捷键同样全哑）。
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest("[data-agent-panel-root]")) active.blur();
        set({ panelOpen: false, panelClosing: true });
        panelCloseTimer = setTimeout(() => {
            panelCloseTimer = null;
            if (get().panelClosing) set({ panelClosing: false });
        }, CANVAS_AGENT_PANEL_MOTION_MS);
    },
    togglePanel: () => (get().panelOpen ? get().closePanel() : get().openPanel()),
    setCanvasContext: (canvasContext) => set({ canvasContext }),
    connectAgent: (options) => {
        const silent = options?.silent ?? false;
        const endpoint = get().url.trim().replace(/\/$/, "");
        const token = get().token.trim();
        if (!endpoint || !token) return set({ connectError: silent ? "" : i18n.t("agent.state.connectionRequired") });
        try {
            const parsed = new URL(endpoint);
            if (!["http:", "https:"].includes(parsed.protocol)) throw new Error();
        } catch {
            return set({ connectError: silent ? "" : i18n.t("agent.state.invalidUrl") });
        }
        localStorage.setItem("canvas-agent-url", endpoint);
        localStorage.setItem("canvas-agent-token", token);
        // Only set enabled here; LocalAgentPanel's effect owns SSE initialization.
        set({ url: endpoint, token, enabled: true, silentConnect: silent, activity: i18n.t("agent.status.connecting"), connectError: "" });
    },
    disconnectAgent: (patch = {}) => {
        agentSource?.close();
        agentSource = null;
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = null;
        set({ enabled: false, connected: false, silentConnect: false, activity: i18n.t("agent.state.offline"), conversation: { revision: 0, conversationId: "", threadId: "", status: "idle", mcpStatuses: {} }, bootstrapStatus: null, mcpStartupStatuses: {}, ...patch });
    },
    addMessage: (item) => set((state) => ({ messages: [...state.messages, item] })),
    chooseProposal: (planId, index, prefs) =>
        set((state) => {
            if (!state.agentProposal || state.agentProposal.id !== planId) return state;
            const choice = state.agentProposal.options[index];
            if (!choice) return state;
            // 用户已决策（选定）→ 在途方案不再有恢复资格：清持久化。
            clearPersistedProposal(proposalStorage);
            const finalPrompt = appendProposalPrefsToPrompt(choice.prompt, prefs);
            return {
                agentProposal: null,
                acceptedProposal: {
                    planId,
                    index,
                    label: choice.label,
                    prompt: finalPrompt,
                    rawPrompt: choice.prompt.trim(),
                    ...(prefs?.mediaType ? { mediaType: prefs.mediaType } : state.agentProposal.mediaType ? { mediaType: state.agentProposal.mediaType } : {}),
                    ...(prefs?.model ? { model: prefs.model } : {}),
                    ...(prefs?.size ? { size: prefs.size } : {}),
                    ...(prefs?.rawVquality ? { vquality: prefs.rawVquality } : {}),
                    ...(prefs?.rawSeconds ? { seconds: prefs.rawSeconds } : {}),
                    createdAt: Date.now(),
                },
            };
        }),
    dismissProposal: () => {
        // 用户已决策（忽略/换一批）→ 同样清持久化，刷新后不得把这张卡弹回来。
        clearPersistedProposal(proposalStorage);
        set({ agentProposal: null });
    },
    setProposal: (proposal) => {
        const threadId = get().activeThreadId;
        // 无活跃线程时不恢复（threadId 空串的卡永远不该重建）；内存态照常设置。
        const next: RecoverableProposal = { ...proposal, threadId, createdAt: Date.now() };
        if (threadId) writePersistedProposal(proposalStorage, next);
        else clearPersistedProposal(proposalStorage);
        set({ agentProposal: next });
    },
    supersedePendingProposal: () => {
        if (get().agentProposal) set({ agentProposal: null });
        clearPersistedProposal(proposalStorage);
    },
    recoverProposalForThread: (threadId, messages) => {
        const persisted = readPersistedProposal(proposalStorage);
        if (!persisted) return false;
        if (!shouldRebuildProposal(persisted, threadId, messages)) return false;
        set({ agentProposal: persisted });
        return true;
    },
    addEventLog: (item) =>
        set((state) => {
            const logs = [...state.eventLogs.slice(-EVENT_LOGS_KEEP + 1), item];
            // 幻觉修复件⑤：日志写穿 localStorage（取证链不随刷新丢失）。
            persistEventLogs(logs);
            return { eventLogs: logs };
        }),
    clearEventLogs: () => {
        persistEventLogs([]);
        set({ eventLogs: [] });
    },
    resetForLogout: () => {
        clearPersistedProposal(proposalStorage);
        set({
            prompt: "",
            attachments: [],
            canvasReferences: [],
            docAttachments: [],
            sending: false,
            waiting: false,
            queuedTurns: [],
            messages: [],
            tokenUsage: null,
            threads: [],
            activeThreadId: "",
            activeTurnId: "",
            loadingThreads: false,
            skippedSelectionKey: "",
            dismissedSelectionNodeIds: [],
            agentProposal: null,
            acceptedProposal: null,
            pendingTool: null,
            pendingApprovals: [],
        });
    },
}));

// 调试用：暴露到 window 供自动化测试观测（本地单用户应用，无敏感暴露面）
if (typeof window !== "undefined") {
    (window as unknown as Record<string, unknown>).__agentStore = useAgentStore;
}
