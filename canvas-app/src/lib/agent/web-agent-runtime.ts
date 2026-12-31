import localforage from "localforage";

import i18n from "@/i18n";

import {
    executeWebAgentTool,
    truncateToolResult,
    WEB_AGENT_TOOLS,
    webAgentToolContract,
    webToolLabel,
    type WebAgentToolCall,
} from "./agent-tools";
import { detectUnbackedClaims, emptyTurnReality, type TurnReality } from "./claim-verify";
import { isQuestionWithoutExecutionIntent } from "./question-gate";
import { isMultiStepGenerationRequest, resolveTurnMaxGenerationWaves, TurnGenerationGuard } from "./generation-guard";
import { IMAGE_DATAURL_MAX_CHARS, TURN_IMAGE_LIMIT, TurnVisionPool, type VisionImageItem } from "./vision-injection";
export { TURN_IMAGE_LIMIT };
import { buildCanvasSystemPrompt, buildDesignRules, isImageRequest, parseGenerationHints, snapshotSummary } from "./system-prompt";
import { appendProjectMemory, buildMemoryPromptSection, loadProjectMemory } from "./agent-memory";
import { buildBrandPromptSection, getActiveBrandKit } from "./brand-kits";
import { composeCraftSection, inferCraftRuleIds } from "./craft-rules";
import {
    hasPersistedThreadContent,
    mergeWebThreadRecords,
    sanitizeMessagesForPersistence,
    sortWebThreads,
    WEB_THREADS_MAX,
    type WebAgentThreadRecord,
} from "./web-thread-persistence";
import { scopedKey } from "@/lib/storage-scope";
import { buildApiUrl, canonicalModelKey, decodeChannelModel, encodeChannelModel, GATEWAY_CHANNEL_ID, isBuiltinChannelModel, isGeminiProtocolModel, isModelHiddenViaGateway, modelMatchesCapability, modelOptionLabel, resolveModelRequestConfig, selectableModelsByCapability, useConfigStore } from "@/stores/use-config-store";
import { useAgentStore, type AgentBudgetMode, type AgentChatItem, type AgentMessageAttachment } from "@/stores/use-agent-store";

/**
 * 模式二「画布模型」运行时：浏览器内直接调用配置页的 text 模型完成多轮对话 + 自主工具循环。
 * 执行后端与桥接 Agent（模式一）完全独立，共用同一套页面执行器（canvasContext）。
 */
const MAX_TOOL_ROUNDS = 12;
/** 单轮上下文字符预算（粗略 token 代理）：工具结果累积超限时强制收尾，避免撑爆模型上下文。 */
const TURN_CONTEXT_CHAR_BUDGET = 90_000;
/** 「长任务」档：轮数与上下文预算放宽，供大任务显式开启（store.webBudgetMode="long"）。 */
const MAX_TOOL_ROUNDS_LONG = 30;
const TURN_CONTEXT_CHAR_BUDGET_LONG = 200_000;
/** 统一采用长任务预算（30 轮 / 200k 字），不再区分标准/长任务档位。 */
export function resolveBudget(_mode?: AgentBudgetMode) {
    return { maxRounds: MAX_TOOL_ROUNDS_LONG, contextBudget: TURN_CONTEXT_CHAR_BUDGET_LONG };
}
const HISTORY_MESSAGE_LIMIT = 12;
/** 历史字符预算：超出则触发旧消息 LLM 摘要压缩（约 4 字符/token 的粗估，30k 字符 ≈ 7.5k token）。 */
const HISTORY_CHAR_BUDGET = 30_000;
/** 压缩时保留最近几条消息原文（不参与摘要）。 */
const HISTORY_KEEP_RECENT = 4;
/** 视觉注入前压缩目标：最长边像素。4K 原图 base64 可达 5-7MB，缩到 1024 后 token/流量降约 90%。 */
const VISION_IMAGE_LONG_EDGE = 1024;
/** 压缩输出 JPEG 质量。 */
const VISION_IMAGE_JPEG_QUALITY = 0.85;

export type WebAgentTurnInput = { text: string; threadId: string; images?: Array<{ dataUrl: string; label?: string; nodeId?: string }> };
export type WebAgentHistoryItem = { role: "user" | "assistant"; text: string };
export type WebAgentCallbacks = {
    /** 流式增量：每个 chunk 一段文本；非流式（或降级）时整段回调一次。 */
    onAssistantDelta(text: string): void;
    /** 推理模型的思考增量（reasoning_content）：实时推送，前端渲染在思考区块里，避免「像没响应」。 */
    onAssistantReasoning?(text: string): void;
    /** 工具活动：带 phase/callId 时前端渲染成「进行中 → 已完成」的结构化卡片，否则退回事件日志。 */
    onToolActivity(a: { title: string; detail?: string; phase?: "start" | "done"; callId?: string }): void;
    onBusy(b: boolean): void;
    /** 非致命提示（上下文已压缩 / 图片压缩跳过 / vision 降级等），前端走事件日志。 */
    onNotice?(text: string): void;
    /** apply_ops 含生图/生视频任务时，在等待生成前通知面板挂「生成中」占位缩略图并按 mediaKind 显示对应状态标题。 */
    onPendingImages?(count: number, mediaKind?: "image" | "video"): void;
    /** apply_ops 生图返回后立即回调本轮已收集的真实产物（可能为空 = 全部失败），面板据此把「生成中」占位换成真图或清掉。
     *  不等整轮收尾：模型拿到结果后常还要读图/描述/被闸门重答，期间画布早已出图，占位不能一直挂着（2026-12-09 实测）。 */
    onGeneratedImages?(attachments: AgentMessageAttachment[]): void;
};
/** 幻觉修复件④：单轮取证 trace——「声称 vs 实况」闸门的落盘凭据，随 result 返回、进消息元数据。 */
export type AgentTurnTrace = {
    /** 闸门最终状态：none 未触发 / corrected 第 1 次命中已纠正重发 / unresolved 第 2 次命中仍未纠正 */
    claimGate: "none" | "corrected" | "unresolved";
    /** 本轮实况（apply_ops 轨迹，与闸门共用同一份数据源） */
    reality: TurnReality;
    /** 触发时间戳（ISO） */
    at: string;
    /**
     * P1 provenance（2026-10-14 审查员实测）：本轮模型自行 load_skill 的技能名。
     * 技能流被快速通道截胡的根因是守卫只看末条 assistant 正文里的字面【停，
     * 而模型实答不照抄包文标记（agnes 写「停 A · 设定卡」、glm 写「第 1 步 · 角色设定卡（草拟，等你确认）」）。
     * 消费端（quick-generation-intent.ts 的 skillFlowPendingStop）改用 provenance 判定「线程进过技能流程」；
     * 但 user 消息的 skill 字段只覆盖「用户打 /技能名 或 $技能名」这一路，模型自选 load_skill 零 provenance，
     * 故在此记录。搭 trace 通道而非新增存储字段：trace 跨刷新存活已由审查员 V3 实证，store/formatters 零改动。
     */
    skillLoaded?: string;
};
export type WebAgentTurnResult = { text: string; attachments: AgentMessageAttachment[]; generationNodeIds?: string[]; trace?: AgentTurnTrace };
export type WebAgentTurnOptions = WebAgentCallbacks & {
    history: WebAgentHistoryItem[];
    signal: AbortSignal;
    /** 写操作确认门控：resolve false 时工具以 {rejected:true} 回填。 */
    confirmTool: (name: string, input: Record<string, unknown>) => Promise<boolean>;
    /** 工具额度双闸触顶时的用户选择权：resolve true = 继续（额度重置后再给一轮），false/null = 立即收尾总结。 */
    onBudgetReached?: (info: { rounds: number; contextChars: number; kind: "rounds" | "context" }) => Promise<boolean | null>;
    /** 本轮是否由用户在方案卡点击「直接生成」触发（禁用重出方案，豁免质疑闸门）。 */
    proposalExecuting?: boolean;
};

type ChatToolCall = { id: string; type?: string; function?: { name?: string; arguments?: string } };
/** 多模态 content：OpenAI 兼容格式（文本段 + 图片段）。纯文本消息仍用 string。 */
type ChatContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
/** reasoning_content：推理模型（deepseek-r1 类）的思考过程字段，正文可能为空而思考非空。 */
type ChatMessage = { role: "system" | "user" | "assistant" | "tool"; content: string | Array<ChatContentPart> | null; reasoning_content?: string; tool_calls?: ChatToolCall[]; tool_call_id?: string };

// ── 模型解析 ─────────────────────────────────────────────────────────

/** 当前生效的画布模型：优先面板选择的 webModel，回落配置页默认文本模型。 */
export function resolveWebTextModel(): { value: string; label: string } | null {
    const config = useConfigStore.getState().config;
    // 用户指定过对话模型则优先（模型配置面板），未指定回落配置页默认 textModel。
    // 被网关隐藏清单淘汰的条目（含管理员本机的直连孪生条目）直接跳过 —— 否则「界面选不到、实际还在用」。
    const candidates = ([useAgentStore.getState().webModel, config.textModel].filter(Boolean) as string[]).filter((candidate) => !isModelHiddenViaGateway(config, candidate));
    for (const candidate of candidates) {
        if (modelMatchesCapability(config, candidate, "text")) return { value: candidate, label: modelOptionLabel(config, candidate) };
    }
    // 回落同样跳过被隐藏条目：整渠道关掉后，第一个可用项不该是它的直连孪生条目。
    const fallback = selectableModelsByCapability(config, "text").find((value) => !isModelHiddenViaGateway(config, value));
    if (fallback && modelMatchesCapability(config, fallback, "text")) return { value: fallback, label: modelOptionLabel(config, fallback) };
    return null;
}

/** 该模型选项是否来自内置网关渠道（值形如 `gateway::模型名`）。 */
function isGatewayModelOption(value: string) {
    return decodeChannelModel(value)?.channelId === GATEWAY_CHANNEL_ID;
}

/**
 * 模式二模型下拉选项：text 能力模型；非 openai 格式（gemini/ark）灰显暂不支持。
 *
 * 去重（否则下拉出现两条一模一样的选项，用户无法分辨）：
 * 内置网关的模型名本身就是「模型名（来源渠道）」格式（见 gateway-channel 的 syncGatewayChannel），
 * 与自定义渠道按「模型名（渠道名）」拼出的 label 完全一致 —— 两者往往指向同一上游（例如 agnes）。
 * 这里与画布节点下拉 canvasModelsByCapability 保持同一约定：同名时以自定义渠道为准，
 * 网关那条不再重复展示；网关独有、或同名直连条目不可用（非 openai 格式灰显）时仍保留网关那条。
 *
 * `keepValue` 传当前选中值：它可能正是被去重掉的那条（例如内置网关那条）。不特殊保留的话，
 * Select 找不到匹配项会回落到第一项显示，与 store 里实际生效的模型不一致（用户以为换了模型）。
 */
export function webTextModelOptions(keepValue?: string): Array<{ value: string; label: string; disabled?: boolean }> {
    const config = useConfigStore.getState().config;
    const gatewayOnlyChannels = new Set(config.gatewayOnlyChannels || []);
    const all = config.channels
        .filter((channel) => channel.models.some((model) => model.capability === "text"))
        .filter((channel) => channel.id === GATEWAY_CHANNEL_ID || !gatewayOnlyChannels.has(channel.name))
        .flatMap((channel) =>
            channel.models
                .filter((model) => model.capability === "text")
                .map((model) => {
                    const value = encodeChannelModel(channel.id, model.name);
                    return { value, label: modelOptionLabel(config, value), disabled: channel.apiFormat !== "openai" };
                }),
        )
        // 内置渠道（default，指向官方 OpenAI 且 apiKey 为空）不进下拉：与 selectableModelsByCapability、
        // canvasModelsByCapability 的处理一致。否则会列出「gpt-5.5（默认渠道）」这种选了必然失败的项。
        .filter((option) => !isBuiltinChannelModel(option.value))
        // 网关里隐藏的渠道/条目不进下拉：网关条目本身已被 syncGatewayChannel 滤掉，这里杀的是
        // 管理员本机水合的**直连孪生条目** —— 与画布下拉 canvasModelsByCapability 同口径
        //（踩过：只藏网关那条，agent 对话模型下拉里 bai 的直连条目照样可选）。
        // 注意必须在 keepValue 判定**之前**滤：被隐藏的当前选中值也不该保留显示。
        .filter((option) => !isModelHiddenViaGateway(config, option.value));
    // 可用的自定义渠道条目所占据的规范化模型键；网关同名的那些让位给它们（不靠显示文本比对，避免自定义名差异漏合）。
    const customKeys = new Set(all.filter((option) => !isGatewayModelOption(option.value) && !option.disabled).map((option) => canonicalModelKey(option.value)));
    const seenKeys = new Set<string>();
    const options: Array<{ value: string; label: string; disabled?: boolean }> = [];
    for (const option of all) {
        const baseKey = canonicalModelKey(option.value);
        const isGemini = isGeminiProtocolModel(config, option.value);
        const key = isGemini ? `gemini::${baseKey}` : baseKey;
        // 当前选中项无条件保留（并占住它的模型键），否则选中态会掉到别的条目上。
        const keep = Boolean(keepValue) && option.value === keepValue;
        if (!keep) {
            if (!isGemini && isGatewayModelOption(option.value) && customKeys.has(baseKey)) continue;
            if (seenKeys.has(key)) continue;
        }
        seenKeys.add(key);
        options.push(option);
    }
    return options;
}

/**
 * 视觉注入前压缩：最长边超过 VISION_IMAGE_LONG_EDGE 的图片用 canvas 缩到目标边长，
 * 输出 JPEG（PNG 截图类内容缩图后 JPEG 体积也远小于原 PNG）。失败/已足够小则原样返回。
 * 纯视觉分析场景下 1024px 与原图几乎无感知差异，但 token 与 413 风险大幅下降。
 */
async function compressImageForVision(dataUrl: string): Promise<string> {
    try {
        const image = await new Promise<HTMLImageElement>((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error("image load failed"));
            img.src = dataUrl;
        });
        const longEdge = Math.max(image.naturalWidth, image.naturalHeight);
        if (longEdge <= VISION_IMAGE_LONG_EDGE) return dataUrl;
        const scale = VISION_IMAGE_LONG_EDGE / longEdge;
        const width = Math.max(1, Math.round(image.naturalWidth * scale));
        const height = Math.max(1, Math.round(image.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return dataUrl;
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        // JPEG 不支持透明通道：先铺白底，避免透明区域变黑。
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);
        const compressed = canvas.toDataURL("image/jpeg", VISION_IMAGE_JPEG_QUALITY);
        return compressed.length < dataUrl.length ? compressed : dataUrl;
    } catch {
        return dataUrl;
    }
}

/** 批量压缩并按字符预算过滤。 */
/**
 * 从图片 dataUrl 读取真实宽高，推断最接近的画布比例串（1:1/4:3/3:4/16:9/9:16/3:2/2:3）。
 * 相对误差 >8% 视为非常规比例，不猜（返回 undefined 走参数继承）。
 */
function inferAspectRatioFromImage(dataUrl: string): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => {
            const ratio = image.naturalWidth / Math.max(image.naturalHeight, 1);
            const candidates: Array<[string, number]> = [["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["16:9", 16 / 9], ["9:16", 9 / 16], ["3:2", 3 / 2], ["2:3", 2 / 3]];
            let best: string | undefined;
            let bestError = Infinity;
            for (const [name, value] of candidates) {
                const error = Math.abs(ratio - value) / value;
                if (error < bestError) { bestError = error; best = name; }
            }
            resolve(bestError <= 0.08 ? best : undefined);
        };
        image.onerror = () => reject(new Error("image load failed"));
        image.src = dataUrl;
    });
}

/**
 * 去掉 AI 回复文字里的生成尺寸标注，如「（512×512）」「(1024 x 768)」。
 * 只处理带括号的完整标注，避免误伤正文里的普通数字。
 */
function stripGenerationDimensions(text: string) {
    return text.replace(/[（(]\s*\d{1,5}\s*[×xX*]\s*\d{1,5}\s*[)）]/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 剔除回复正文里的可点击链接（用户约定：产物图已在缩略图/画布上，模型输出的
 * 「[查看图片](/api/fs/raw/…)」「[查看设计方案](url)」类链接一律整体删除，不保留文字）。
 */
/**
 * 剔除裸 URL 文字（模型常输出「🔗 图片链接：/api/fs/raw/…」形态）——产物图已在缩略图/画布上。
 */
function stripBareUrls(text: string) {
    let out = text.replace(/(?:🔗\s*)?(?:图片链接|链接|查看图片|设计方案)\s*[:：]\s*\/?api\/fs\/raw\/\S+/g, "");
    out = out.replace(/(?:🔗\s*)?(?:图片链接|链接|查看图片|设计方案)\s*[:：]\s*https?:\/\/[^\s]*\/api\/fs\/raw\/\S+/g, "");
    out = out.replace(/https?:\/\/[^\s]*\/api\/fs\/raw\/\S+/g, "");
    out = out.replace(/\/?api\/fs\/raw\/\S+/g, "");
    return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** 历史消息恢复显示前的链接清理（仅清除内部产物路径链接，保留合法外部参考链接）。 */
export function stripLegacyLinkNoise(text: string): string {
    if (!text) return text;
    return stripMarkdownLinks(stripBareUrls(text));
}

function stripMarkdownLinks(text: string) {
    return text.replace(/(?<!\!)\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (full, _label: string, href: string) => {
        if (/\/api\/fs\/raw\//i.test(href) || /^data:image\//i.test(href)) return "";
        return full;
    });
}

/**
 * 模式二对齐模式一：产物图只在消息附件区出现一次。
 * 真模型常把产物 URL 以 markdown 图片（![](url)）写进回复正文，Streamdown 会渲染成内嵌大图，
 * 与消息附件缩略图造成同一张图两现。这里剔除正文中指向本次产物的图片语法，只保留文字说明。
 * 裸 URL（非 markdown 图片语法）渲染为链接而非图片，不影响「只出现一次」，不处理。
 */
function stripProductImageMarkdown(text: string, attachments: AgentMessageAttachment[]) {
    let out = text;
    for (const item of attachments) {
        if (!item.url) continue;
        const escaped = item.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // 覆盖 ![alt](url)、![alt](<url>)、![alt](url "title") 三种写法
        out = out.replace(new RegExp(`!\\[[^\\]]*\\]\\(\\s*<?${escaped}>?(?:\\s+"[^"]*")?\\s*\\)`, "g"), "");
    }
    return out.replace(/\n{3,}/g, "\n\n").trim();
}

// ── 本地线程持久化（localforage / IndexedDB）─────────────────────────
export {
    hasPersistedThreadContent,
    mergeWebThreadRecords,
    sanitizeMessagesForPersistence,
    sortWebThreads,
    WEB_THREADS_MAX,
    type WebAgentThreadRecord,
};

export const WEB_THREADS_KEY = "infinite-canvas:agent-web-threads";
export const WEB_THREAD_TOMBSTONES_KEY = `${WEB_THREADS_KEY}:deleted`;

/**
 * 对话线程按用户隔离：同一浏览器换账号登录不该看到上一个人的历史
 * （历史列表与画布级对话恢复都读这个键）。命名空间由 lib/storage-scope 维护。
 */
function scopedThreadsKey() {
    return scopedKey(WEB_THREADS_KEY);
}

function scopedThreadTombstonesKey() {
    return scopedKey(WEB_THREAD_TOMBSTONES_KEY);
}

// 串行化 IndexedDB 读写队列：防止中途检查点、回合收尾与启动同步并发读改写互相覆盖。
let threadStorageQueue: Promise<unknown> = Promise.resolve();

function enqueueThreadStorageOp<T>(task: () => Promise<T>): Promise<T> {
    const run = threadStorageQueue.then(task, task);
    threadStorageQueue = run.then(() => undefined, () => undefined);
    return run;
}

const threadChangeListeners = new Set<(changedIds: string[]) => void>();
const threadSyncedListeners = new Set<() => void>();

/** 订阅本机线程增删改事件（user-data-sync 据此增量推送到服务端）。 */
export function subscribeWebThreadsChange(listener: (changedIds: string[]) => void): () => void {
    threadChangeListeners.add(listener);
    return () => {
        threadChangeListeners.delete(listener);
    };
}

function notifyWebThreadsChange(changedIds: string[]) {
    if (!changedIds.length) return;
    threadChangeListeners.forEach((listener) => {
        try {
            listener(changedIds);
        } catch {
            /* 订阅方异常不影响落盘主链路 */
        }
    });
}

/** 订阅云端线程同步完成事件（面板据此刷新历史并补做画布对话恢复）。 */
export function subscribeWebThreadsSynced(listener: () => void): () => void {
    threadSyncedListeners.add(listener);
    return () => {
        threadSyncedListeners.delete(listener);
    };
}

export function notifyWebThreadsSynced() {
    threadSyncedListeners.forEach((listener) => {
        try {
            listener();
        } catch {
            /* 忽略单个订阅方异常 */
        }
    });
}

async function readWebThreadsRaw(): Promise<WebAgentThreadRecord[]> {
    const threads = (await localforage.getItem<WebAgentThreadRecord[]>(scopedThreadsKey())) || [];
    // 兜底清理历史遗留的空线程（无有效输出的不展示）
    // 排序：置顶（pinnedAt 倒序）优先，其余按 updatedAt 倒序。
    return sortWebThreads(threads.filter((thread) => hasPersistedThreadContent(thread.messages)));
}

export async function loadWebThreads(): Promise<WebAgentThreadRecord[]> {
    // 等待在途写入完成，保证读到的是刚落盘的最新版本。
    await threadStorageQueue.catch(() => undefined);
    return readWebThreadsRaw();
}

export async function loadWebThreadTombstones(): Promise<Record<string, number>> {
    await threadStorageQueue.catch(() => undefined);
    return (await localforage.getItem<Record<string, number>>(scopedThreadTombstonesKey())) || {};
}

export async function saveWebThreadTombstones(tombstones: Record<string, number>): Promise<void> {
    await enqueueThreadStorageOp(async () => {
        await localforage.setItem(scopedThreadTombstonesKey(), tombstones);
    });
}

/** 重命名 web 线程（空名 = 恢复用 preview）。不影响 updatedAt——重命名不该把线程顶到列表头。 */
export async function renameWebThread(id: string, name: string): Promise<void> {
    await enqueueThreadStorageOp(async () => {
        const threads = await readWebThreadsRaw();
        const next = threads.map((thread) => (thread.id === id ? { ...thread, name: name.trim() || undefined } : thread));
        await localforage.setItem(scopedThreadsKey(), next);
    });
    notifyWebThreadsChange([id]);
}

/** 置顶 / 取消置顶 web 线程。 */
export async function pinWebThread(id: string, pinned: boolean): Promise<void> {
    await enqueueThreadStorageOp(async () => {
        const threads = await readWebThreadsRaw();
        const next = sortWebThreads(threads.map((thread) => (thread.id === id ? { ...thread, pinnedAt: pinned ? Date.now() : undefined } : thread)));
        await localforage.setItem(scopedThreadsKey(), next);
    });
    notifyWebThreadsChange([id]);
}

export async function saveWebThread(
    thread: { id: string; preview: string; messages: WebAgentThreadRecord["messages"]; canvasId?: string; createdAt?: number; updatedAt?: number; name?: string; pinnedAt?: number },
    options?: { sync?: boolean },
): Promise<void> {
    let changed = false;
    await enqueueThreadStorageOp(async () => {
        const threads = await readWebThreadsRaw();
        // 没有有效 Agent 输出或工具动作的线程不保留为历史
        if (!hasPersistedThreadContent(thread.messages)) {
            const filtered = threads.filter((item) => item.id !== thread.id);
            if (filtered.length !== threads.length) {
                await localforage.setItem(scopedThreadsKey(), filtered);
            }
            return;
        }
        // 时间戳统一秒级（对齐 AgentThreadSummary / formatThreadTime 的消费约定）。
        // ⚠️ updatedAt 只在「真实对话落盘」时才取 now；同步层重存必须显式传原值。
        // 真实对话落盘若与上次落盘落在同一秒内，单调 +1 保证服务端 `excluded.updated_at > agent_threads.updated_at` 不静默拒收。
        const now = Math.floor(Date.now() / 1000);
        const existing = threads.find((item) => item.id === thread.id);
        const nextUpdatedAt = thread.updatedAt ?? (existing && now <= existing.updatedAt ? existing.updatedAt + 1 : now);
        const record: WebAgentThreadRecord = {
            id: thread.id,
            preview: thread.preview || existing?.preview || "",
            createdAt: thread.createdAt || existing?.createdAt || now,
            updatedAt: nextUpdatedAt,
            messages: thread.messages.slice(-200),
            canvasId: thread.canvasId ?? existing?.canvasId,
            // 重命名/置顶状态跨保存保留（saveWebThread 由每轮对话触发，不能抹掉用户标记）。
            name: thread.name ?? existing?.name,
            pinnedAt: thread.pinnedAt ?? existing?.pinnedAt,
        };
        const next = sortWebThreads([record, ...threads.filter((item) => item.id !== thread.id)]).slice(0, WEB_THREADS_MAX);
        await localforage.setItem(scopedThreadsKey(), next);
        changed = true;
    });
    if (changed && options?.sync !== false) notifyWebThreadsChange([thread.id]);
}

/** 原子覆盖整份本机线程列表（仅给云端合并水合使用，避免 N 次串行读改写，且不反向触发上传）。 */
export async function replaceWebThreads(threads: WebAgentThreadRecord[]): Promise<void> {
    await enqueueThreadStorageOp(async () => {
        const cleaned = sortWebThreads(threads.filter((thread) => hasPersistedThreadContent(thread.messages))).slice(0, WEB_THREADS_MAX);
        await localforage.setItem(scopedThreadsKey(), cleaned);
    });
}

export async function deleteWebThreads(ids: string[], options?: { recordTombstone?: boolean; sync?: boolean }): Promise<void> {
    if (!ids.length) return;
    await enqueueThreadStorageOp(async () => {
        const threads = await readWebThreadsRaw();
        await localforage.setItem(scopedThreadsKey(), threads.filter((thread) => !ids.includes(thread.id)));
        if (options?.recordTombstone !== false) {
            const tombstones = (await localforage.getItem<Record<string, number>>(scopedThreadTombstonesKey())) || {};
            const now = Math.floor(Date.now() / 1000);
            for (const id of ids) tombstones[id] = now;
            await localforage.setItem(scopedThreadTombstonesKey(), tombstones);
        }
    });
    if (options?.sync !== false) notifyWebThreadsChange(ids);
}

/**
 * 一次性修复（2026-10-29）：syncAgentThreadDomain 曾在每次页面加载把全部线程无差别重存一遍，
 * saveWebThread 又无条件盖 updatedAt=now，结果全库线程被刷成同一秒 —— 历史列表排序与时间显示
 * 全部失效（admin 实测 26 条全变同一时刻，最新对话被埋在列表底部，看起来像「丢了」）。
 * 判据：同一 updatedAt 上挂了 ≥2 条线程。正常使用不可能出现（发送互斥 + 秒级时间戳，
 * 两轮对话落在一秒内只有单线程；两线程同秒只可能来自批量重存）。
 * 退回值优先用线程 id 自带的创建时间（`web-<base36 毫秒>-xxx`，真实可信）；无 id 时间戳时才用
 * createdAt —— ⚠️ 老线程的 createdAt 是同步功能上线首次入库的时间（整批相同），只能保底。
 * 修复后各线程时间戳恢复互不相同，天然幂等。
 */
export async function repairHomogenizedWebThreads(): Promise<WebAgentThreadRecord[]> {
    return enqueueThreadStorageOp(async () => {
        const threads = await readWebThreadsRaw();
        if (threads.length < 2) return threads;
        const groups = new Map<number, number>();
        for (const thread of threads) groups.set(thread.updatedAt, (groups.get(thread.updatedAt) || 0) + 1);
        const homogenized = [...groups.values()].some((count) => count >= 2);
        if (!homogenized) return threads;
        const repaired = sortWebThreads(
            threads.map((thread) => {
                if ((groups.get(thread.updatedAt) || 0) < 2) return thread;
                return { ...thread, updatedAt: webThreadIdCreatedAt(thread.id) || thread.createdAt || thread.updatedAt };
            }),
        );
        await localforage.setItem(scopedThreadsKey(), repaired);
        return repaired;
    });
}

/** 线程 id 里的创建时间（秒）：`web-<Date.now().toString(36)>-随机段`。解析失败返回 0。 */
function webThreadIdCreatedAt(id: string): number {
    const match = /^web-([a-z0-9]+)-/.exec(id);
    if (!match) return 0;
    const ms = parseInt(match[1], 36);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
}

// ── 对话补全请求 ─────────────────────────────────────────────────────

/** 流式 SSE 首包 / 任意两帧有效内容之间的最大空闲时间：忽略保活心跳，超过即判定断流卡死并降级非流式重试。 */
const CHAT_STREAM_IDLE_TIMEOUT_MS = 45_000;
/** 流式 SSE 单次请求总时长上限：即使上游持续滴水或发心跳，也不允许无限挂死。 */
const CHAT_STREAM_TOTAL_TIMEOUT_MS = 180_000;
/** 非流式对话补全总超时：避免上游静默挂死导致前端永久转圈。 */
const CHAT_NON_STREAM_TIMEOUT_MS = 120_000;

async function requestChatCompletion(requestConfig: { baseUrl: string; apiKey: string }, payload: Record<string, unknown>, signal: AbortSignal): Promise<{ message: ChatMessage; finishReason: string | null }> {
    const localAbort = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => localAbort.abort();
    if (signal.aborted) localAbort.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
        timedOut = true;
        localAbort.abort();
    }, CHAT_NON_STREAM_TIMEOUT_MS);
    try {
        const response = await fetch(buildApiUrl(requestConfig.baseUrl, "/chat/completions"), {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${requestConfig.apiKey}` },
            body: JSON.stringify(payload),
            signal: localAbort.signal,
        });
        if (!response.ok) {
            const detail = (await response.text().catch(() => "")).slice(0, 300);
            throw new Error(i18n.t("agent.web.requestFailed", { status: response.status, detail }));
        }
        // 幻觉修复件②：finish_reason 是「编造 vs 流式吞 tool_calls」判定的关键字段，此前被直接丢弃。
        const data = (await response.json()) as { choices?: Array<{ message?: ChatMessage; finish_reason?: string | null }> };
        const choice = data.choices?.[0];
        const message = choice?.message;
        if (!message) throw new Error(i18n.t("agent.web.emptyResponse"));
        return { message, finishReason: choice?.finish_reason ?? null };
    } catch (error) {
        if (timedOut && !signal.aborted) {
            throw new Error(`模型响应超时（超过 ${Math.round(CHAT_NON_STREAM_TIMEOUT_MS / 1000)} 秒）`);
        }
        throw error;
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onExternalAbort);
    }
}

type StreamToolAccum = { id?: string; name?: string; arguments: string };
type StreamChunk = {
    choices?: Array<{
        delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
        finish_reason?: string | null;
    }>;
};

/**
 * 记忆自动提炼（2026-10-25，用户拍板「只做 3」）：turn 成功后在后台跑一次轻量判断——
 * 这轮对话是否出现了值得长期记住的项目约定/用户偏好/事实。有则幂等追加进项目记忆并经
 * onNotice 轻提示；绝大多数闲聊轮会 NOOP（一次便宜的非流式调用）。绝不阻塞本轮返回：
 * 用独立的 AbortController —— turn 返回后调用方的 signal 可能已 abort，接过去会被立即取消。
 */
async function distillTurnMemory(options: {
    projectId: string | null | undefined;
    userText: string;
    assistantText: string;
    requestConfig: { baseUrl: string; apiKey: string; model: string };
    onNotice?: (text: string) => void;
}): Promise<void> {
    try {
        const { projectId, userText, assistantText, requestConfig, onNotice } = options;
        if (!projectId) return;
        const userTurn = userText.trim();
        if (userTurn.length < 12) return; // 过短的命令式输入（"再来一张"）不值得跑提炼
        // 省分门控：仅当用户消息出现长期设定/偏好/风格/角色/规范/品牌/禁忌/记住等信号词时才调用后台提炼，
        // 避免普通问答、纯临时操作或礼貌回复每轮都额外消耗一次主模型积分。
        const memorySignalRe =
            /(记住|以后|统一|固定|保持|设定|规范|风格|主色|配色|色调|品牌|调性|受众|客群|主角|角色|人设|忌口|不要出现|禁止|避免|偏好|习惯|长期|定稿|就按这个|满意|不错|很好|remember|always|brand|palette|style|character|persona|avoid|never|prefer|audience|guideline)/i;
        if (!memorySignalRe.test(userTurn)) return;
        const assistantTurn = assistantText.trim().slice(0, 2000);
        if (!assistantTurn) return;
        const existing = await loadProjectMemory(projectId);
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("memory distill timeout")), 30_000));
        const prompt: ChatMessage[] = [
            {
                role: "system",
                content:
                    "你是对话记忆提炼器。判断这轮画布助手对话里是否出现了值得**长期记住**的信息：用户对本项目的偏好/约定（如品牌色、风格、口吻）、关键事实（如角色设定、项目背景）、明确的长期要求。\n规则：一次性任务指令（生成/修改某张图）不算；与已有记忆重复或相近不算；闲聊不算。\n命中时只输出一行，格式：MEMO: <记忆内容，不超过 80 字，写成可长期遵循的陈述句>；没有命中只输出 NOOP。不要输出任何其他文字。",
            },
            {
                role: "user",
                content: `【已有项目记忆（与这些重复就输出 NOOP）】\n${existing || "（空）"}\n\n【本轮对话】\n用户：${userTurn.slice(0, 1500)}\n助手：${assistantTurn}`,
            },
        ];
        const result = await Promise.race([
            requestChatCompletion(requestConfig, { model: requestConfig.model, messages: prompt, stream: false }, new AbortController().signal),
            timeout,
        ]);
        const text = messageText(result.message.content).trim();
        if (!text.startsWith("MEMO:")) return; // NOOP 或异常输出，静默
        const line = text.slice(5).trim().slice(0, 200);
        if (!line) return;
        const appended = await appendProjectMemory(projectId, line, { turnText: userTurn.slice(0, 120) });
        if (appended) onNotice?.(i18n.t("agent.web.memoryDistilled", { memo: line }));
    } catch {
        // 提炼是尽力而为的旁路：任何失败静默，不影响主对话
    }
}

/**
 * 流式对话补全：逐字回调 onDelta，同时累积出完整的 content / tool_calls。
 * 只有上游确实返回 event-stream 才走 SSE；否则按整段 JSON 处理并一次性回调（模型不支持流式时的兜底）。
 */
async function requestChatCompletionStream(requestConfig: { baseUrl: string; apiKey: string }, payload: Record<string, unknown>, signal: AbortSignal, onDelta: (text: string) => void, onReasoning?: (text: string) => void): Promise<{ message: ChatMessage; finishReason: string | null }> {
    const localAbort = new AbortController();
    let idleTimedOut = false;
    let totalTimedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const onExternalAbort = () => localAbort.abort();
    if (signal.aborted) localAbort.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
    const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            idleTimedOut = true;
            localAbort.abort();
            void activeReader?.cancel().catch(() => undefined);
        }, CHAT_STREAM_IDLE_TIMEOUT_MS);
    };
    const totalTimer = setTimeout(() => {
        totalTimedOut = true;
        localAbort.abort();
        void activeReader?.cancel().catch(() => undefined);
    }, CHAT_STREAM_TOTAL_TIMEOUT_MS);
    resetIdleTimer();
    try {
        const response = await fetch(buildApiUrl(requestConfig.baseUrl, "/chat/completions"), {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${requestConfig.apiKey}`, Accept: "text/event-stream" },
            body: JSON.stringify({ ...payload, stream: true }),
            signal: localAbort.signal,
        });
        resetIdleTimer();
        if (!response.ok) {
            const detail = (await response.text().catch(() => "")).slice(0, 300);
            throw new Error(i18n.t("agent.web.requestFailed", { status: response.status, detail }));
        }
        if (!response.body || !(response.headers.get("content-type") || "").includes("event-stream")) {
            const data = (await response.json()) as { choices?: Array<{ message?: ChatMessage; finish_reason?: string | null }> };
            const message = data.choices?.[0]?.message;
            if (!message) throw new Error(i18n.t("agent.web.emptyResponse"));
            const fallbackText = typeof message.content === "string" ? message.content : "";
            if (fallbackText) onDelta(fallbackText);
            return { message, finishReason: data.choices?.[0]?.finish_reason ?? null };
        }
        const reader = response.body.getReader();
        activeReader = reader;
        const decoder = new TextDecoder();
        let buffer = "";
        let content = "";
        let reasoningContent = "";
        let finished = false;
        let lastFinishReason: string | null = null;
        const toolAccum = new Map<number, StreamToolAccum>();
        while (!finished) {
            const { value, done } = await reader.read();
            if (idleTimedOut) throw new Error(`流式响应空闲超时（超过 ${Math.round(CHAT_STREAM_IDLE_TIMEOUT_MS / 1000)} 秒无新内容）`);
            if (totalTimedOut) throw new Error(`流式响应总时长超时（超过 ${Math.round(CHAT_STREAM_TOTAL_TIMEOUT_MS / 1000)} 秒）`);
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;
                const chunkText = trimmed.slice(5).trim();
                if (chunkText === "[DONE]") {
                    finished = true;
                    break;
                }
                if (!chunkText) continue;
                let chunk: StreamChunk;
                try {
                    chunk = JSON.parse(chunkText) as StreamChunk;
                } catch {
                    continue;
                }
                const choice = chunk.choices?.[0];
                if (!choice) continue;
                const deltaText = choice.delta?.content;
                if (typeof deltaText === "string" && deltaText) {
                    resetIdleTimer();
                    content += deltaText;
                    onDelta(deltaText);
                }
                // 推理模型的思考增量：累积供兜底，同时实时推送（onReasoning 存在时）让用户看到思考过程。
                const deltaReasoning = choice.delta?.reasoning_content;
                if (typeof deltaReasoning === "string" && deltaReasoning) {
                    resetIdleTimer();
                    reasoningContent += deltaReasoning;
                    onReasoning?.(deltaReasoning);
                }
                if (choice.delta?.tool_calls?.length) {
                    resetIdleTimer();
                    for (const call of choice.delta.tool_calls) {
                        const index = typeof call.index === "number" ? call.index : 0;
                        const current = toolAccum.get(index) || { arguments: "" };
                        toolAccum.set(index, { id: current.id || call.id, name: current.name || call.function?.name, arguments: `${current.arguments}${call.function?.arguments || ""}` });
                    }
                }
                if (choice.finish_reason) {
                    finished = true;
                    // 幻觉修复件②：流式侧的 finish_reason 此前只用于终止循环，未外传。
                    lastFinishReason = choice.finish_reason;
                }
            }
        }
        const toolCalls: ChatToolCall[] = [...toolAccum.entries()]
            .sort(([a], [b]) => a - b)
            .map(([index, value]) => ({ id: value.id || `call-${index}`, type: "function" as const, function: { name: value.name, arguments: value.arguments } }))
            .filter((call) => call.function?.name);
        const message: ChatMessage = toolCalls.length
            ? { role: "assistant", content, reasoning_content: reasoningContent || undefined, tool_calls: toolCalls }
            : { role: "assistant", content, reasoning_content: reasoningContent || undefined };
        return { message, finishReason: lastFinishReason };
    } catch (error) {
        if (idleTimedOut && !signal.aborted) {
            throw new Error(`流式响应空闲超时（超过 ${Math.round(CHAT_STREAM_IDLE_TIMEOUT_MS / 1000)} 秒无新内容）`);
        }
        if (totalTimedOut && !signal.aborted) {
            throw new Error(`流式响应总时长超时（超过 ${Math.round(CHAT_STREAM_TOTAL_TIMEOUT_MS / 1000)} 秒）`);
        }
        throw error;
    } finally {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(totalTimer);
        signal.removeEventListener("abort", onExternalAbort);
    }
}

function parseJsonProtocolCall(content: string): WebAgentToolCall | null {    const block = /```(?:json)?\s*([\s\S]*?)```/.exec(content)?.[1] || content;
    try {
        const parsed = JSON.parse(block.trim()) as { tool?: unknown; args?: unknown };
        if (typeof parsed.tool !== "string") return null;
        if (!WEB_AGENT_TOOLS.some((tool) => tool.function.name === parsed.tool)) return null;
        return { id: `json-${Date.now()}`, name: parsed.tool, arguments: JSON.stringify(parsed.args ?? {}) };
    } catch {
        return null;
    }
}

// ── 历史构建与压缩（P2-e）──────────────────────────────────────────

function messageText(content: ChatMessage["content"]) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.filter((part) => part.type === "text").map((part) => part.text).join("");
    return "";
}

/**
 * 判断错误是否疑似「模型不支持视觉输入」：400/413/422 状态码 + 常见报错关键词。
 * 只作为降级重试的触发条件（剥离图片重发一次），不用于终态判断。
 */
function looksLikeVisionError(error: unknown) {
    const text = error instanceof Error ? `${error.message}` : String(error ?? "");
    if (!/\b(400|413|422)\b/.test(text)) return false;
    return /image|vision|multimodal|visual|content part|图片|图像/i.test(text);
}

/**
 * 前端打字机：把到达的文本缓冲后按固定节奏逐字吐出。
 * 上游一次性大段返回 / 降级非流式整段推送时，观感依然是逐字输出（对齐主流 Agent）。
 */
class Typewriter {
    private queue = "";
    private timer: ReturnType<typeof setInterval> | null = null;

    // 渲染层已有 useStreamPacer 负责 60fps 逐词节拍，此处放宽至 ~20Hz 减少 store 全量克隆与重渲染。
    constructor(private onTick: (text: string) => void, private intervalMs = 48, private minChars = 4, private catchupDivisor = 18) {}

    push(text: string) {
        if (!text) return;
        this.queue += text;
        this.ensureTimer();
    }

    /** 立即排空剩余缓冲（轮次收尾/finalize 前调用，保证内容完整不丢字）。 */
    flush() {
        if (this.queue) {
            const rest = this.queue;
            this.queue = "";
            this.onTick(rest);
        }
        this.stop();
    }

    /** 丢弃未渲染的缓冲（不触发 onTick），用于兜底重发前清掉「假回答」残段。 */
    clear() {
        this.queue = "";
        this.stop();
    }

    private ensureTimer() {
        if (this.timer) return;
        this.timer = setInterval(() => {
            if (!this.queue) {
                this.stop();
                return;
            }
            // 追快策略：积压越多吐得越快（len/24），保证长文本约 0.5s 内追平，短句仍逐字感
            const step = Math.max(this.minChars, Math.ceil(this.queue.length / this.catchupDivisor));
            this.onTick(this.queue.slice(0, step));
            this.queue = this.queue.slice(step);
            if (!this.queue) this.stop();
        }, this.intervalMs);
    }

    private stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

/** 判断错误是否可退避重试：429 限流（中转站连续请求最常见）+ 5xx 服务端瞬断。 */
function looksLikeRateLimitError(error: unknown) {
    const text = error instanceof Error ? `${error.message}` : String(error ?? "");
    return /\b429\b|\b5\d\d\b|too many requests|rate limit|请求过于频繁|internal server error|bad gateway|service unavailable|gateway timeout/i.test(text);
}

/** 估算当前 messages 的字符总量（token 的粗略代理），供单轮上下文预算双闸使用。 */
function contextChars(messages: ChatMessage[]) {
    return messages.reduce((sum, message) => {
        const content = Array.isArray(message.content) ? message.content.filter((part) => part.type === "text").map((part) => part.text).join("") : message.content || "";
        return sum + content.length + (message.tool_calls ? JSON.stringify(message.tool_calls).length : 0);
    }, 0);
}

/** 把 messages 中所有多模态 content 拍平成纯文本（vision 降级用），返回是否有改动。 */
function stripImagesFromMessages(messages: ChatMessage[]) {
    let changed = false;
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!Array.isArray(message.content)) continue;
        const text = messageText(message.content);
        messages[index] = { ...message, content: text };
        changed = true;
    }
    return changed;
}

/** 历史超预算/超条数时，把旧消息合并成一次 LLM 摘要调用；失败则退回纯截断，不阻塞本轮。 */
async function buildHistoryMessages(history: WebAgentHistoryItem[], requestConfig: { baseUrl: string; apiKey: string; model: string }, signal: AbortSignal, onNotice?: (text: string) => void): Promise<ChatMessage[]> {
    const recent = history
        .filter((item) => Boolean(item.text?.trim()))
        .slice(-HISTORY_MESSAGE_LIMIT)
        .map<ChatMessage>((item) => ({ role: item.role, content: item.text }));
    const totalChars = recent.reduce((sum, item) => sum + messageText(item.content).length, 0);
    if (recent.length < HISTORY_MESSAGE_LIMIT && totalChars <= HISTORY_CHAR_BUDGET) return recent;
    // 超限：保留最近 HISTORY_KEEP_RECENT 条原文，其余折叠进摘要。
    const overflowCount = recent.length - HISTORY_KEEP_RECENT;
    if (overflowCount <= 0) return recent;
    const overflow = recent.slice(0, overflowCount);
    const kept = recent.slice(overflowCount);
    const transcript = overflow
        .map((item) => `${item.role === "user" ? "用户" : "助手"}: ${messageText(item.content).slice(0, 4000)}`)
        .join("\n\n");
    const summaryPrompt: ChatMessage[] = [
        {
            role: "system",
            content:
                "你是对话上下文压缩器。把以下画布助手历史对话压缩成一份摘要，保留：用户的目标与偏好、已完成的关键操作（节点/生成结果）、重要决定、未完成事项。用简洁的中文要点列出，不超过 400 字，不要添加评论。",
        },
        { role: "user", content: transcript.slice(0, HISTORY_CHAR_BUDGET) },
    ];
    try {
        const { message: summaryMessage } = await requestChatCompletion(requestConfig, { model: requestConfig.model, messages: summaryPrompt, stream: false }, signal);
        const summary = messageText(summaryMessage.content).trim();
        if (summary) {
            const summaryMessage2: ChatMessage = { role: "user", content: `[早前对话摘要]\n${summary}` };
            onNotice?.(i18n.t("agent.web.contextCompacted"));
            return [summaryMessage2, ...kept];
        }
    } catch {
        // 摘要调用失败 → 退回纯截断（只用最近几条），不阻塞本轮对话。
    }
    return kept;
}

const JSON_PROTOCOL_RULES = [
    i18n.t("agent.web.jsonProtocol.intro"),
    "```json",
    '{"tool": "工具名", "args": { ... 参数 ... }}',
    "```",
    i18n.t("agent.web.jsonProtocol.outro"),
].join("\n");

/**
 * 幻觉修复件①：「声称 vs 实况」闸门（两个收尾出口共用，限重发 1 次）。
 *
 * 三档（方案 1.2）：
 * - A 高置信：本轮无画布写操作（含 rejected/blocked）但正文出现完成态成果声明 → 纠正重发；
 * - B 中置信：真写画布但声称数 > 实况 + 1 → 纠正重发；
 * - C 放行：现状描述（「目前/现在/当前/已有」且无完成态动词）不判。
 *
 * 命中时：第 1 次 push 纠正 user 消息后由调用方 continue 重发；第 2 次照常返回但
 * 通过 onNotice 显形 + trace 标 claimGate: "unresolved"，绝不静默。
 *
 * 返回处理后的 text（未命中原样返回；命中且需重发时返回原文——由调用方 continue；
 * 第 2 次命中返回原文但 trace 已标记）。重发路径由调用方通过 claimGateState 判断。
 */
function applyClaimGateForTurn(text: string, reality: TurnReality, state: { retries: number; gate: "none" | "corrected" | "unresolved" }, options: { onNotice?: (text: string) => void }): { text: string; retry: boolean } {
    const verdict = detectUnbackedClaims(text, reality);
    if (!verdict.hit) return { text, retry: false };
    if (state.retries < 1) {
        state.retries += 1;
        state.gate = "corrected";
        options.onNotice?.(i18n.t("agent.web.claimGateRetry", { claimed: verdict.reason === "no_write_but_claimed" ? i18n.t("agent.web.claimGateKindNone") : String(verdict.reason === "overcount" ? Math.max(verdict.claimedNodes, verdict.claimedImages) : 0) }));
        return { text, retry: true };
    }
    // 第 2 次命中：不再重发，显形后照常返回（绝不静默）。
    state.gate = "unresolved";
    options.onNotice?.(i18n.t("agent.web.claimUnverified"));
    return { text, retry: false };
}

/**
 * 运行一轮画布模型对话：LLM 工具循环 ≤8 轮；模型不支持 function calling 时
 * 自动降级为 JSON 指令协议（首轮带 tools 报错即切换）。
 */
export async function runWebAgentTurn(input: WebAgentTurnInput, options: WebAgentTurnOptions): Promise<WebAgentTurnResult> {
    const model = resolveWebTextModel();
    if (!model) throw new Error(i18n.t("agent.panel.webModelMissing"));
    const config = useConfigStore.getState().config;
    const requestConfig = resolveModelRequestConfig(config, model.value);
    const snapshot = useAgentStore.getState().canvasContext?.snapshot || null;
    const canvasSummary = snapshotSummary(snapshot);
    // 项目记忆注入（卡5）：当前画布沉淀的约定（品牌色/风格偏好/角色设定等）进系统提示，
    // 让「专属」体现在模型天然知道项目约定，而不是靠用户每轮重复。
    const memorySection = await buildMemoryPromptSection(snapshot?.projectId);
    // 品牌套件注入（#7）：若当前画布启用了品牌套件，自动注入色板/字体/气质/禁用项。
    const activeBrand = await getActiveBrandKit(snapshot?.projectId);
    const brandSection = buildBrandPromptSection(activeBrand);
    // 生图意图自动注入设计规则（借鉴 Lovart：风格锚定优先/六维展开/自查迭代）——零操作生效。
    // 用户消息附带图片（参考图）时也注入；延续场景也算：最近 3 条历史里有生图意图
    // （「直接生成」「再来一张」这类确认语本身不带关键词，但任务是生图的延续）。
    const historyHasImageIntent = (options.history || []).slice(-3).some((item) => isImageRequest(item.text));
    const hasImgIntent = isImageRequest(input.text) || (input.images?.length ?? 0) > 0 || historyHasImageIntent;
    const designSection = hasImgIntent ? buildDesignRules() : "";
    // 通用工艺规则正交注入（#5 craft/）：按需拼装构图/配色/排版/反塑料感/动效规则。
    const craftSection = composeCraftSection(inferCraftRuleIds({ text: input.text, hasImageIntent: hasImgIntent }));
    // 用户消息硬解析生成参数（2K/16:9/高清等），作为工具层兜底的最高外部依据（防模型漏写/错写）
    const generationHints = parseGenerationHints(input.text);

    const messages: ChatMessage[] = [
        { role: "system", content: `${buildCanvasSystemPrompt()}${memorySection}${brandSection}${designSection}${craftSection}\n\n${canvasSummary}` },
        ...(await buildHistoryMessages(options.history, { ...requestConfig, model: requestConfig.model }, options.signal, options.onNotice)),
    ];

    // 本轮视觉输入池：用户附件 + 工具读图共用 TURN_IMAGE_LIMIT（16 张），注入前逐张压缩到最长边 1024。
    const rawImages = (input.images || []).filter((image) => image.dataUrl.startsWith("data:image/"));
    const visionPool = new TurnVisionPool(compressImageForVision, TURN_IMAGE_LIMIT, IMAGE_DATAURL_MAX_CHARS);
    const { accepted: initialImages, skippedCount: visionSkipped } = await visionPool.addInitialImages(rawImages);
    if (visionSkipped) options.onNotice?.(i18n.t("agent.web.imagesTooLargeSkipped", { count: visionSkipped }));
    const pendingText = initialImages.length ? `${input.text}\n\n${i18n.t("agent.web.imagesAttached", { count: initialImages.length })}` : input.text;
    // 参考图比例回填：用户没说比例但发了参考图 → 从第一张参考图的真实宽高推断比例（511dec0 体系补全），
    // 后续 apply_ops 兜底用它做 size——「照这张同款生成」场景比例自动对齐，不再默认 1:1。
    if (!generationHints.size && rawImages.length) {
        try {
            const inferred = await inferAspectRatioFromImage(rawImages[0].dataUrl);
            if (inferred) generationHints.size = inferred;
        } catch { /* 读不出尺寸就走继承/默认 */ }
    }

    // 产物附件按 nodeId 去重累积（2026-10-29）：同一节点重试/再生成时新图覆盖旧卡，不重复；
    // 读取一律走 orderedAttachments()——按画布快照节点序排序。此前是按工具调用顺序追加，
    // 模型同轮自愈补跑失败节点时，补跑的卡会垫在队尾（实测 6 分镜顺序变成 2,3,4,5,6,1，与描述/画布都不符）。
    const attachmentMap = new Map<string, AgentMessageAttachment>();
    const orderedAttachments = () => {
        const order = new Map((useAgentStore.getState().canvasContext?.snapshot.nodes || []).map((node, index) => [node.id, index]));
        return [...attachmentMap.values()].sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
    };
    // 本轮所有生成过（含失败/未起跑）的节点 id：随结果返回，面板记到消息上——用户事后在画布上
    // 手动重试成功时，据此把补产的图补回这条消息的卡片（agent:node-image-ready 事件消费端）。
    const generationNodeIds = new Set<string>();
    // 本轮 apply_ops 建过的节点类型（nodeId → nodeType）。call_node_tool 判「是不是生视频」时先查它：
    // 画布快照经 use-agent-bridge 的 useEffect 异步上报，同一轮里刚 add_node 的节点不保证已进快照，
    // 只查快照会把「本轮新建 video 节点 + call_node_tool.generate」判成生图片（2026-12-23 实测）。
    const turnAddedNodeTypes = new Map<string, string>();
    // 任务额度档位（⑦）：standard 恒等旧行为；long 放宽到 30 轮 / 200k 字。
    const budget = resolveBudget(useAgentStore.getState().webBudgetMode);
    /** 双闸触顶后用户点「继续」的次数：每继续一次给一整轮新额度（round 与 context 同时重置）。 */
    let budgetExtensions = 0;
    /** 用户消息是否已发出（首条请求前可继续并入工具读图；发出后新读图进下一轮注入）。 */
    let userMessageSent = false;
    let jsonProtocol = false;
    /** 模型不支持视觉输入时降级为纯文本（剥离所有图片段）重试，整轮不再注入图片。 */
    let visionDisabled = false;
    /** 429 限流退避重试计数（整轮共享上限 2 次）。 */
    let rateLimitRetries = 0;
    /** 流式吞工具调用重发计数：部分网关（实测 agnes）流式通道不返回 tool_calls，检测到后停用流式重发。 */
    let toolIntentRetries = 0;
    /** 上游 HTTP 200 空流兜底重发计数：流式偶发返回无正文/无思考/无工具的空结束帧时，降级非流式重试 1 次。 */
    let emptyResponseRetries = 0;
    /** 兜底重发后抑制非流式整段推送（第一遍流式的「假回答」已在面板，叠加会重复）。 */
    let deltaSuppressed = false;
    /** 流式失败过就整轮退化为非流式，避免每个 chunk 反复报错打断对话。 */
    let streamDisabled = false;
    /** 幻觉修复件①：本轮「声称 vs 实况」实况累计（工具执行轨迹），闸门与 trace 共用。 */
    const turnReality: TurnReality = emptyTurnReality();
    /** 幻觉修复件①：闸门重发计数与最终状态（trace 落盘用），限 1 次重发防死循环（与 toolIntentRetries 同构）。 */
    const claimGateState = { retries: 0, gate: "none" as "none" | "corrected" | "unresolved" };
    /** P1 provenance：本轮模型自行 load_skill 的技能名（定格进 trace.skillLoaded，随 trace 跨刷新存活）。 */
    const skillLoadTrace = { name: "" };
    /** 单轮生图防失控闸门：防同方向无限自重试，同时放行多步依赖技能。 */
    const generationGuard = new TurnGenerationGuard();
    /** 幻觉修复件④：单轮取证 trace 快照（返回时定格，reality 拷贝防引用漂移）。 */
    const turnTrace = (): AgentTurnTrace => ({ claimGate: claimGateState.gate, reality: { ...turnReality }, at: new Date().toISOString(), ...(skillLoadTrace.name ? { skillLoaded: skillLoadTrace.name } : {}) });
    // 正文打字机：无论上游 chunk 粒度如何（含降级整段返回），统一按节奏逐字渲染——
    // 对齐主流 Agent 的输出观感（大段一次性出现非常生硬）。追快系数保证长文本 ~0.5s 内追平不拖沓。
    const bodyTypewriter = new Typewriter((text) => options.onAssistantDelta(text));
    const flushDelta = () => bodyTypewriter.flush();
    const pushDelta = (text: string) => bodyTypewriter.push(text);
    options.onBusy(true);
    try {
        for (let round = 1; ; round += 1) {
            if (options.signal.aborted) throw new DOMException("aborted", "AbortError");
            // 双闸收口（借鉴 ZCode「资源边界收口」而非轮数硬停）：轮数上限或上下文超预算时，
            // 让模型基于已有工具结果做一次无工具的总结收尾——已完成的说清楚，未完成的如实交代，
            // 而不是把一整轮工作直接报错丢掉。
            const budgetMultiplier = budgetExtensions + 1;
            if (round > budget.maxRounds * budgetMultiplier || contextChars(messages) > budget.contextBudget * budgetMultiplier) {
                // ⑦ 触顶选择权：面板挂了 onBudgetReached（仅 web 模式）时先问用户「继续 / 收尾」；
                // 用户点继续 → 重置计数再给一轮完整额度。未挂回调（旧调用方）保持直接收尾，行为不变。
                // P2-3：kind 判定必须与 :681 触顶判定同口径——rounds 也要乘 budgetMultiplier，
                // 否则额度扩展后上下文触顶会被误报成 kind: "rounds"。
                const reachedRounds = round > budget.maxRounds * budgetMultiplier;
                if (options.onBudgetReached) {
                    const decision = await options.onBudgetReached({ rounds: budget.maxRounds * (budgetExtensions + 1), contextChars: contextChars(messages), kind: reachedRounds ? "rounds" : "context" }).catch(() => null);
                    if (decision === true) {
                        budgetExtensions += 1;
                        continue;
                    }
                    if (decision === false) {
                        // 用户明确选「收尾」：跳过额度判断走收尾总结。
                    }
                }
                messages.push({ role: "user", content: i18n.t("agent.web.roundsWrapup") });
                let wrapupText = "";
                try {
                    const { message: wrapup } = await requestChatCompletion(requestConfig, { model: requestConfig.model, messages, stream: false }, options.signal);
                    const wrapupContent = Array.isArray(wrapup.content) ? wrapup.content.filter((part) => part.type === "text").map((part) => part.text).join("") : wrapup.content || "";
                    // 幻觉修复件①：收尾总结分支也是模型自述，同样过闸门（两个出口共用 applyClaimGateForTurn）。
                    // wrapup 出口不重发（触顶后再 continue 会绕过触顶判定）——命中时只标记 + 显形。
                    const gatedWrapup = applyClaimGateForTurn(wrapupContent.trim(), turnReality, claimGateState, { onNotice: options.onNotice });
                    wrapupText = stripGenerationDimensions(stripProductImageMarkdown(stripMarkdownLinks(stripBareUrls(gatedWrapup.text)), orderedAttachments()));
                } catch {
                    // 收尾调用自身失败（限流/网络）：回落到旧的明确报错，至少用户知道为什么中断。
                    throw new Error(i18n.t("agent.web.maxRounds", { count: budget.maxRounds }));
                }
                if (!wrapupText) throw new Error(i18n.t("agent.web.maxRounds", { count: budget.maxRounds }));
                options.onAssistantDelta(wrapupText);
                // 记忆自动提炼：触顶收尾也是完整回答，同样挂后台提炼（降级重试路径 935/941 有意不挂）。
                void distillTurnMemory({ projectId: snapshot?.projectId, userText: input.text, assistantText: wrapupText, requestConfig: { baseUrl: requestConfig.baseUrl, apiKey: requestConfig.apiKey, model: requestConfig.model }, onNotice: options.onNotice }).catch(() => undefined);
                return { text: wrapupText, attachments: orderedAttachments(), generationNodeIds: [...generationNodeIds], trace: turnTrace() };
            }
            // 用户消息延迟到首请求前推送：带图时构造成多模态 content 数组（P2-e）。
            if (!userMessageSent) {
                userMessageSent = true;
                if (initialImages.length) {
                    const parts: Array<ChatContentPart> = [{ type: "text", text: pendingText }];
                    for (const image of initialImages) {
                        if (image.dataUrl.length > IMAGE_DATAURL_MAX_CHARS) continue;
                        // 图前标注：让模型把「@图1」这类 mention 对应到紧随其后的图片与 nodeId。
                        if (image.label) parts.push({ type: "text", text: image.label });
                        parts.push({ type: "image_url", image_url: { url: image.dataUrl } });
                    }
                    messages.push({ role: "user", content: parts });
                } else {
                    messages.push({ role: "user", content: input.text });
                }
            }
            const payload = jsonProtocol
                ? { model: requestConfig.model, messages, stream: false }
                : { model: requestConfig.model, messages, stream: false, tools: WEB_AGENT_TOOLS, tool_choice: "auto" };
            const useStream = !jsonProtocol && !streamDisabled;
            let message: ChatMessage;
            let finishReason: string | null = null;
            // Phase 2：思考态由面板层用独立区块（X Think）呈现。
            // 推理模型的 reasoning_content 实时推给 onAssistantReasoning，让用户在等待正文期间
            // 就能看到思考文本持续输出（否则首 token 迟迟不来会「看着像没响应」）。
            try {
                const completion = useStream
                    ? await requestChatCompletionStream(
                          requestConfig,
                          payload,
                          options.signal,
                          (delta) => pushDelta(delta),
                          (reasoning) => options.onAssistantReasoning?.(reasoning),
                      )
                    : await requestChatCompletion(requestConfig, payload, options.signal);
                message = completion.message;
                // 幻觉修复件②：finish_reason 采集——tool_calls 但 message.tool_calls 为空 = 流式吞实锤。
                finishReason = completion.finishReason ?? null;
                // 实况计数：API 层 tool_calls（流式聚合/非流式原生）；JSON 协议轮是 parse 产物，不含在此（后面 jsonCall 判定时再计）。
                turnReality.toolCallsReceived += message.tool_calls?.length ?? 0;
            } catch (error) {
                if (options.signal.aborted) throw error;
                // 429 限流：退避后原样重试（不改协议形态），最多 2 次（2.5s / 7s）。
                if (rateLimitRetries < 2 && looksLikeRateLimitError(error)) {
                    rateLimitRetries += 1;
                    const backoff = rateLimitRetries === 1 ? 2500 : 7000;
                    options.onNotice?.(i18n.t("agent.web.rateLimitedRetry", { attempt: rateLimitRetries, seconds: Math.round(backoff / 1000) }));
                    await new Promise((resolve) => setTimeout(resolve, backoff));
                    continue;
                }
                // 模型疑似不支持视觉输入（400/413/422 + 图片相关报错）→ 剥离全部图片段改纯文本重试一次。
                if (!visionDisabled && looksLikeVisionError(error)) {
                    visionDisabled = true;
                    if (stripImagesFromMessages(messages)) {
                        options.onNotice?.(i18n.t("agent.web.visionFallback"));
                        continue;
                    }
                }
                // 流式失败（上游不支持 / 中途断流）→ 退化非流式重试一次。
                if (useStream) {
                    streamDisabled = true;
                    continue;
                }
                if (!jsonProtocol) {
                    // 模型不支持 function calling → 降级 JSON 指令协议后重试。
                    jsonProtocol = true;
                    const systemIndex = messages.findIndex((item) => item.role === "system");
                    if (systemIndex >= 0) messages[systemIndex] = { ...messages[systemIndex], content: `${messages[systemIndex].content}\n\n${JSON_PROTOCOL_RULES}` };
                    continue;
                }
                throw error;
            }

            // 非流式响应（降级/兜底重发后）也把 reasoning 推给面板，否则思考过程会整段丢失。
            if (!useStream && typeof message.reasoning_content === "string" && message.reasoning_content.trim()) {
                options.onAssistantReasoning?.(message.reasoning_content);
            }

            const jsonCall = jsonProtocol ? parseJsonProtocolCall(typeof message.content === "string" ? message.content : "") : null;
            const toolCalls: WebAgentToolCall[] = jsonCall
                ? [jsonCall]
                : (message.tool_calls || [])
                      .filter((call) => call.function?.name && WEB_AGENT_TOOLS.some((tool) => tool.function.name === call.function!.name))
                      .map((call) => ({ id: call.id || `call-${round}-${Math.random().toString(36).slice(2, 6)}`, name: call.function!.name!, arguments: call.function!.arguments || "" }));
            // 幻觉修复件②主触发：finish_reason === "tool_calls" 但 message.tool_calls 为空 = 流式把
            // 工具调用整个吞了（实测 agnes 网关）。强信号，优先于正则兜底（正则兜底保留不删，hard req ①）。
            // 切非流式重发一次；finish_reason 之外的一律走原正则分支。
            if (!toolCalls.length && finishReason === "tool_calls" && useStream && toolIntentRetries < 1) {
                toolIntentRetries += 1;
                streamDisabled = true;
                deltaSuppressed = true;
                bodyTypewriter.clear();
                options.onNotice?.(i18n.t("agent.web.streamToolFallback"));
                continue;
            }
            if (!toolCalls.length) {
                // 少数模型返回数组 content（多模态），取文本段拼接；纯文本直接用。
                const rawContent = Array.isArray(message.content) ? message.content.filter((part) => part.type === "text").map((part) => part.text).join("") : message.content;
                const raw = (rawContent || "").trim();
                // tool_calls 计数补记：JSON 协议轮不计（jsonCall 是解析产物，非流式 tool_calls）；
                // 上面 turnReality.toolCallsReceived 已在响应处累加流式/非流式的 message.tool_calls。
                if (!raw) {
                    // 空正文 ≠ 失败：推理模型常只输出 reasoning_content；且工具循环里产物图可能已生成完毕。
                    // 兜底优先级：reasoning 思考文本 > 产物图默认文案 > 才报「模型没有返回内容」。
                    const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content.trim() : "";
                    if (reasoning) {
                        const reasoningText = stripGenerationDimensions(stripProductImageMarkdown(stripMarkdownLinks(reasoning), orderedAttachments()));
                        flushDelta();
                        if (!useStream) options.onAssistantDelta(reasoningText);
                        // 幻觉修复件①：reasoning 兜底出口同样过闸门（只标记不重发，reasoning 文本无重发语义）。
                        const gatedReasoning = applyClaimGateForTurn(reasoningText, turnReality, claimGateState, { onNotice: options.onNotice });
                        return { text: gatedReasoning.text, attachments: orderedAttachments(), generationNodeIds: [...generationNodeIds], trace: turnTrace() };
                    }
                    if (attachmentMap.size) {
                        const fallbackText = i18n.t("agent.web.generationDoneNoText", { count: attachmentMap.size });
                        flushDelta();
                        if (!useStream) options.onAssistantDelta(fallbackText);
                        return { text: fallbackText, attachments: orderedAttachments(), generationNodeIds: [...generationNodeIds], trace: turnTrace() };
                    }
                    if (useStream && emptyResponseRetries < 1) {
                        emptyResponseRetries += 1;
                        streamDisabled = true;
                        bodyTypewriter.clear();
                        options.onNotice?.(i18n.t("agent.web.streamToolFallback"));
                        continue;
                    }
                    throw new Error(i18n.t("agent.web.emptyResponse"));
                }
                // 流式吞工具调用兜底（实测 agnes 网关：非流式返回 tool_calls，流式只剩文字）：
                // 仅认强信号——「已记住」「保存到项目记忆」「调用/使用 + 具体工具名」。
                // 正则必须收紧：过宽（如裸词「已保存/已记录」）会把讨论记忆功能的普通回复误判，
                // 导致频繁切非流式 → 正文叠加、思考过程丢失（2026-09-21 实测回归教训）。限 1 次防死循环。
                // 问句结尾（模型按设计规则提议「要不要保存到项目记忆？」）不算声称，排除之。
                const claimedToolUse = !/[？?]["」』']?\s*$/.test(raw) && /已记住|(保存|写入|记录)(到|进|至)项目记忆|(调用|使用|通过)\s*\S{0,12}(save_project_memory|save_skill_pack|apply_ops|load_skill|list_skills|get_artifact|get_nodes|fetch_skill_from_url|read_canvas_image)/i.test(raw);
                if (useStream && toolIntentRetries < 1 && claimedToolUse) {
                    toolIntentRetries += 1;
                    streamDisabled = true;
                    // 本轮已流式推送过「假回答」片段，重发（非流式）后不再整段推送，避免正文叠加；
                    // 最终内容由 finalize 用 result.text 整体替换呈现。
                    deltaSuppressed = true;
                    bodyTypewriter.clear();
                    options.onNotice?.(i18n.t("agent.web.streamToolFallback"));
                    continue;
                }
                const text = stripGenerationDimensions(stripProductImageMarkdown(stripMarkdownLinks(stripBareUrls(raw)), orderedAttachments()));
                flushDelta();
                // 流式已逐字推送过，这里只在非流式（或降级）时整段回调，避免重复。
                if (!useStream && !deltaSuppressed) options.onAssistantDelta(text);
                deltaSuppressed = false;
                // 幻觉修复件①：无 toolCalls 的收尾出口过「声称 vs 实况」闸门（主出口之一）。
                const gated = applyClaimGateForTurn(text, turnReality, claimGateState, options);
                if (gated.retry) {
                    // 第 1 次命中：push 纠正 user 消息后重发。假正文已流到面板——
                    // 必须同时清打字机 + 置抑制位，重发后的正文由 finalize 按 assistantId 就地覆盖。
                    bodyTypewriter.clear();
                    deltaSuppressed = true;
                    messages.push({ role: "user", content: i18n.t("agent.web.claimCorrection") });
                    continue;
                }
                // 记忆自动提炼：本轮成功收尾后在后台跑（fire-and-forget，不阻塞返回、失败静默）。
                void distillTurnMemory({ projectId: snapshot?.projectId, userText: input.text, assistantText: gated.text, requestConfig: { baseUrl: requestConfig.baseUrl, apiKey: requestConfig.apiKey, model: requestConfig.model }, onNotice: options.onNotice }).catch(() => undefined);
                return { text: gated.text, attachments: orderedAttachments(), generationNodeIds: [...generationNodeIds], trace: turnTrace() };
            }

            // assistant 消息统一存文本：数组 content（带图回复）拍平成文本段，避免后续 slice/append 崩溃。
            const assistantContent = Array.isArray(message.content) ? message.content.filter((part) => part.type === "text").map((part) => part.text).join("") : message.content;
            messages.push({ role: "assistant", content: assistantContent ?? null, ...(jsonProtocol ? {} : { tool_calls: message.tool_calls }) });
            const roundInjectedImages: VisionImageItem[] = [];
            for (const call of toolCalls) {
                options.onToolActivity({ title: i18n.t("agent.web.callingTool", { tool: webToolLabel(call.name) }), detail: call.arguments.slice(0, 200), phase: "start", callId: call.id });
                // 解析本次工具调用是否触发了画布生图（apply_ops.run_generation 或 call_node_tool.generate），
                // 用于防失控闸门校验与生图占位显示。
                const genCallTargets: string[] = [];
                let pendingImageCount = 0;
                let pendingVideoCount = 0;
                let hasVideoGen = false;
                if (call.name === "apply_ops") {
                    try {
                        const parsed = JSON.parse(call.arguments || "{}") as { ops?: Array<{ type?: string; mode?: string; nodeId?: string; id?: string; nodeType?: string }> };
                        const addedTypes = new Map<string, string>();
                        for (const op of parsed.ops || []) {
                            if (op?.type === "add_node" && op.id && op.nodeType) {
                                addedTypes.set(op.id, op.nodeType);
                                // 同时记进本轮类型表：同一轮后面的 call_node_tool.generate 靠它认媒体类型（快照可能还没刷新）。
                                turnAddedNodeTypes.set(op.id, op.nodeType);
                            }
                        }
                        for (const op of parsed.ops || []) {
                            if (op?.type === "run_generation" && op.nodeId) {
                                genCallTargets.push(op.nodeId);
                                const isVideoOp = op.mode === "video" || addedTypes.get(op.nodeId) === "video";
                                if (isVideoOp) {
                                    hasVideoGen = true;
                                    pendingVideoCount += 1;
                                } else if (op.mode !== "audio") {
                                    pendingImageCount += 1;
                                }
                            }
                        }
                    } catch {
                        /* 参数解析失败交由执行器报错 */
                    }
                } else if (call.name === "call_node_tool") {
                    try {
                        const parsed = JSON.parse(call.arguments || "{}") as { nodeId?: string; name?: string };
                        if (parsed?.name === "generate" && parsed.nodeId) {
                            genCallTargets.push(parsed.nodeId);
                            pendingImageCount = 1;
                        }
                    } catch {
                        /* 参数解析失败交由执行器报错 */
                    }
                } else if (call.name === "remove_background" || call.name === "upscale_image") {
                    try {
                        const parsed = JSON.parse(call.arguments || "{}") as { nodeId?: string; nodeIds?: unknown[] };
                        const ids = Array.isArray(parsed?.nodeIds)
                            ? parsed.nodeIds.map(String).filter(Boolean)
                            : parsed?.nodeId
                              ? [String(parsed.nodeId)]
                              : [];
                        if (ids.length) {
                            genCallTargets.push(...ids);
                            pendingImageCount = ids.length;
                        }
                    } catch {
                        /* 参数解析失败交由执行器报错 */
                    }
                }
                const liveNodesBeforeCall = useAgentStore.getState().canvasContext?.snapshot.nodes || [];
                // 两个数据源都要查：turnAddedNodeTypes 是本轮 add_node 的同步记账（快照经 useEffect 异步上报，
                // 同一轮里刚建的节点不保证已在快照里），快照兜住「节点在上一轮或用户手动建的」情形。
                // 缺任一边，call_node_tool.generate 生视频都会被判成生图片（2026-12-23 实测）。
                if (
                    !hasVideoGen &&
                    genCallTargets.some((id) => turnAddedNodeTypes.get(id) === "video" || liveNodesBeforeCall.find((node) => node.id === id)?.type === "video")
                ) {
                    hasVideoGen = true;
                    if (pendingVideoCount === 0 && pendingImageCount > 0) {
                        pendingVideoCount = pendingImageCount;
                        pendingImageCount = 0;
                    }
                }
                const existingMediaTargetIds = new Set(
                    genCallTargets.filter((id) => {
                        const found = liveNodesBeforeCall.find((node) => node.id === id);
                        return Boolean(
                            found &&
                                (found.type === "image" || found.type === "video" || found.type === "audio") &&
                                found.metadata?.content,
                        );
                    }),
                );
                const hasSkillInTurn = Boolean(skillLoadTrace.name) || /^(?:（已加载技能包「|\(Skill pack)/i.test(input.text.trim());
                const isMultiStepTurn = isMultiStepGenerationRequest(input.text, hasSkillInTurn);
                const maxTurnWaves = resolveTurnMaxGenerationWaves(input.text, hasSkillInTurn);
                const gateVerdict = genCallTargets.length
                    ? generationGuard.checkBeforeGeneration({
                          targetNodeIds: genCallTargets,
                          existingMediaTargetIds,
                          isMultiStep: isMultiStepTurn,
                          maxWaves: maxTurnWaves,
                      })
                    : ({ allowed: true } as const);
                // 质疑/追问硬闸（2026-12-23）：本轮用户只是在问（为什么/怎么/是不是/？…）且没有
                // 明确执行词时，当轮所有生成（apply_ops run_generation、call_node_tool generate、
                // remove_background、upscale_image）拦下不执行 —— 让模型先解释并征求是否重做。
                const questionBlocked = !options.proposalExecuting && genCallTargets.length > 0 && isQuestionWithoutExecutionIntent(input.text);

                let pendingShown = false;
                let execution: Awaited<ReturnType<typeof executeWebAgentTool>>;
                if (questionBlocked) {
                    execution = {
                        result: {
                            blocked: "question_only",
                            error: i18n.t("agent.web.questionGate.blocked"),
                            hint: i18n.t("agent.web.questionGate.hint"),
                        },
                    };
                } else if (!gateVerdict.allowed) {
                    execution = {
                        result: {
                            blocked: gateVerdict.reason,
                            error: i18n.t("agent.web.generationLimitBlocked"),
                            hint: i18n.t("agent.web.generationLimitHint"),
                        },
                    };
                } else {
                    const totalPendingMedia = pendingImageCount + pendingVideoCount;
                    const triggerPending = () => {
                        if (pendingShown || totalPendingMedia <= 0 || !options.onPendingImages) return;
                        const pendingKind: "image" | "video" = pendingVideoCount > 0 && pendingImageCount === 0 ? "video" : "image";
                        options.onPendingImages(totalPendingMedia, pendingKind);
                        pendingShown = true;
                    };
                    try {
                        // ②记忆：save_project_memory 落库时带上本轮来源（对话片段 + 线程），记忆列表据此展示。
                        execution = await executeWebAgentTool(call, {
                            confirm: options.confirmTool,
                            onAfterConfirm: triggerPending,
                            generationHints,
                            proposalExecuting: options.proposalExecuting,
                            memorySource: { threadId: input.threadId, turnText: input.text.slice(0, 80) },
                            signal: options.signal,
                        });
                    } catch (error) {
                        const errorText = error instanceof Error ? error.message : i18n.t("agent.web.toolFailed");
                        execution = { result: { error: errorText } };
                    }
                }
                // 产物缩略图挂到消息附件（与模式一形态一致：文字状态 + 1 张缩略图）。
                // 真模型常把产物 URL 以 markdown 图片写进正文，Streamdown 会渲染成内嵌大图，
                // 与附件缩略图造成同一张图两现——最终返回前由 stripProductImageMarkdown 剔除正文里的重复图。
                execution.attachments?.forEach((item) => attachmentMap.set(item.id, item));
                // 本次挂过占位的生图工具一返回就把占位换成真图（或清掉），不等整轮结束。
                if (pendingShown) options.onGeneratedImages?.(orderedAttachments());
                // generations（含失败/idle 条目，见 collectGeneratedImages）里的 nodeId 全部记账，
                // 供面板事后把手动重试的补产图挂回本条消息，并登记进单轮防失控闸门。
                {
                    const genResult = (execution.result ?? {}) as { rejected?: boolean; blocked?: string; generations?: Array<{ nodeId?: unknown }> };
                    const waveProducedIds: string[] = [];
                    for (const entry of Array.isArray(genResult.generations) ? genResult.generations : []) {
                        if (entry && typeof entry === "object" && typeof (entry as { nodeId?: unknown }).nodeId === "string") {
                            const pid = (entry as { nodeId: string }).nodeId;
                            generationNodeIds.add(pid);
                            waveProducedIds.push(pid);
                        }
                    }
                    if (genCallTargets.length && gateVerdict.allowed && !genResult.rejected && !genResult.blocked) {
                        generationGuard.recordGenerationResult({
                            targetNodeIds: genCallTargets,
                            existingMediaTargetIds,
                            producedNodeIds: waveProducedIds,
                        });
                    }
                }
                // 工具读图（read_canvas_image）走 TurnVisionPool 统一管控：去重 + 压缩 + 16 张配额上限 + 节点标注；
                // 若未真正注入（触顶 / 视觉降级 / 超限跳过），如实改写 execution.result 阻止模型空转重试。
                if (execution.images?.length) {
                    const ingested = await visionPool.ingestToolImages({
                        images: execution.images,
                        imageMeta: execution.imageMeta,
                        jsonProtocol,
                        visionDisabled,
                        rawResult: execution.result,
                        messages: {
                            limitBlockedError: i18n.t("agent.web.readImageLimitBlocked", { limit: TURN_IMAGE_LIMIT }),
                            limitHint: i18n.t("agent.web.readImageLimitHint"),
                            alreadyInContextNote: i18n.t("agent.web.readImageAlreadyInContext"),
                            visionDisabledError: i18n.t("agent.web.readImageVisionDisabled"),
                            imageSkippedError: i18n.t("agent.web.readImageSkipped"),
                        },
                    });
                    execution = { ...execution, result: ingested.result };
                    roundInjectedImages.push(...ingested.injected);
                }
                // 幻觉修复件③：apply_ops 实况累加——闸门判据的数据源。
                // rejected（confirm 拒绝）/ blocked（方案闸门）算「尝试过写但没有写成功」，
                // 交给 claim-verify 判 A 档（无实况 + 完成态声明 → 命中）。
                // nodeDelta 不用 result.applied（它是 i18n 本地化摘要，解析不可靠），
                // 直接从 call.arguments 解析 add_node 条数（创建节点数上界，B 档容差 +1 兜住差异）；
                // imageCount 以 execution.attachments（success 产物）为准。
                // P1 provenance：模型自行 load_skill（用户没打 /技能名 前缀）在本轮留下凭据。
                // 判据不靠 assistant 正文里的停顿字样（模型不照抄包文标记，实测两模型写法各异），
                // 改靠结构证据：消费端 skillFlowPendingStop 读 trace.skillLoaded 认定该线程进过技能流程。
                // 只记成功加载（agent-tools.ts:797 成功回 { name, content }，失败回 { error }），
                // 避免 skill_not_found 之类的失败调用被当进过流程。整轮共享，最后一次成功加载覆盖前一次。
                if (call.name === "load_skill") {
                    const loaded = (execution.result ?? {}) as { name?: unknown; error?: unknown };
                    if (typeof loaded.name === "string" && loaded.name && loaded.error === undefined) skillLoadTrace.name = loaded.name;
                }
                if (call.name === "call_node_tool") {
                    // nodeTools 与 apply_ops 同权计入实况：call_node_tool 的 generate 真跑完并产出图，
                    // claim 闸门才认「本轮有生成」。不改这里，模型经 call_node_tool 生成后声称
                    // 「已生成」会被误判成无凭据声明。set_prompt/set_config 只算画布写入。
                    const result = (execution.result ?? {}) as { rejected?: boolean; blocked?: string; ok?: boolean; generations?: unknown[] };
                    if (result.rejected) {
                        turnReality.rejected = true;
                    } else if (result.blocked) {
                        turnReality.blocked = true;
                    } else if (result.ok) {
                        turnReality.canvasWriteApplied = true;
                        const produced = Array.isArray(result.generations) ? result.generations.length : 0;
                        turnReality.generationApplied = turnReality.generationApplied || produced > 0 || (execution.attachments?.length ?? 0) > 0;
                        turnReality.imageCount += execution.attachments?.length ?? produced;
                    }
                }
                if (call.name === "add_asset_to_canvas" || call.name === "remove_background" || call.name === "upscale_image" || call.name === "split_image_grid") {
                    const result = (execution.result ?? {}) as { rejected?: boolean; blocked?: string; ok?: boolean; produced?: unknown[]; created?: unknown[] };
                    if (result.rejected) {
                        turnReality.rejected = true;
                    } else if (result.blocked) {
                        turnReality.blocked = true;
                    } else if (result.ok) {
                        turnReality.canvasWriteApplied = true;
                        const delta = (Array.isArray(result.produced) ? result.produced.length : 0) || (Array.isArray(result.created) ? result.created.length : 0) || (execution.attachments?.length ?? 0);
                        turnReality.nodeDelta += delta;
                        if (call.name === "remove_background" || call.name === "upscale_image" || call.name === "split_image_grid") {
                            turnReality.generationApplied = true;
                            turnReality.imageCount += execution.attachments?.length ?? delta;
                        }
                    }
                }
                if (call.name === "apply_ops") {
                    const result = (execution.result ?? {}) as { rejected?: boolean; blocked?: string; ok?: boolean; generations?: unknown[] };
                    if (result.rejected) {
                        turnReality.rejected = true;
                    } else if (result.blocked) {
                        turnReality.blocked = true;
                    } else if (result.ok) {
                        turnReality.canvasWriteApplied = true;
                        try {
                            const parsed = JSON.parse(call.arguments || "{}") as { ops?: Array<{ type?: string }> };
                            turnReality.nodeDelta += (parsed.ops || []).filter((op) => op?.type === "add_node").length;
                        } catch {
                            /* 参数解析失败不计入（闸门按 0 处理，B 档容差 +1 兜住） */
                        }
                        const produced = Array.isArray(result.generations) ? result.generations.length : 0;
                        turnReality.generationApplied = turnReality.generationApplied || produced > 0 || (execution.attachments?.length ?? 0) > 0;
                        turnReality.imageCount += execution.attachments?.length ?? produced;
                    }
                }
                options.onToolActivity({ title: i18n.t("agent.web.toolCompleted", { tool: webToolLabel(call.name) }), phase: "done", callId: call.id });
                const resultText = truncateToolResult(execution.result, webAgentToolContract(call.name)?.maxResultChars);
                if (jsonProtocol) messages.push({ role: "user", content: `[工具结果] ${resultText}\n${i18n.t("agent.web.jsonProtocol.continue")}` });
                else messages.push({ role: "tool", tool_call_id: call.id, content: resultText });
            }
            // 所有 tool 结果回填完毕后，再把本轮读到的画布图合并为单条多模态 user 消息注入（每张图带 nodeId/标题标注）。
            if (!jsonProtocol && !visionDisabled && roundInjectedImages.length) {
                const parts: Array<ChatContentPart> = [{ type: "text", text: i18n.t("agent.web.imagesInjected", { count: roundInjectedImages.length }) }];
                for (const image of roundInjectedImages) {
                    if (image.label) parts.push({ type: "text", text: image.label });
                    parts.push({ type: "image_url", image_url: { url: image.dataUrl } });
                }
                messages.push({ role: "user", content: parts });
            }
        }
    } finally {
        bodyTypewriter.flush();
        options.onBusy(false);
    }
}
