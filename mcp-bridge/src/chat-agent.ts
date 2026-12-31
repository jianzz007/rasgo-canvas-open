import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { BridgeError } from "./correlation.js";

export type ChatAgentDeps = {
    execute: (name: string, input: unknown) => Promise<unknown>;
    broadcast: (event: string, data: unknown) => void;
    storageFile?: string;
};

type ChatItemAttachment = { id: string; name: string; type?: string; url?: string; width?: number; height?: number };

type ChatItem = {
    id: string;
    itemId?: string;
    clientMessageId?: string;
    threadId: string;
    turnId: string;
    role: "user" | "assistant" | "system" | "tool" | "error";
    title?: string;
    text: string;
    attachments?: ChatItemAttachment[];
};

type Thread = {
    id: string;
    preview: string;
    createdAt: number;
    updatedAt: number;
    messages: ChatItem[];
    settledTurnIds: string[];
};

type TaskStatus = { id: string; status: string; kind?: string; title?: string; errorDetails?: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const IMAGE_PROMPT_PREFIX = /^(请|帮我|麻烦|给我|我们)*(画|绘制|生成|制作|做|来)+(一张|一幅|一个|一段|只|颗|条|幅)?(图片|图|画|绘|视频|影片|动画)?(，|,|：|:|。|\s)*/;
const VIDEO_PROMPT_PREFIX = /^(请|帮我|麻烦|给我|我们)*(生成|制作|做|来|拍)+(一段|一个|只|个)?(视频|影片|动画)?(，|,|：|:|。|\s)*/;

export function routeIntent(text: string): "video" | "image" | "status" | "help" {
    const trimmed = String(text || "").trim();
    if (!trimmed) return "help";
    if (/^(?:查询|查看|查下|看看)?.*?(?:进度|状态|status)/i.test(trimmed) && !/(?:生成|制作|画|绘制|拍)/.test(trimmed)) return "status";
    // 疑问/说明类句子不误触发付费生成（如「画布怎么用」「截图报错了」）
    if (/[？?]|怎么|如何|为什么|报错|故障|失败|打不开|教程|说明/.test(trimmed)) return "help";
    if (/(?:生成|制作|做|来|拍|create|generate|make).{0,12}(?:视频|影片|动画|video)|^(?:视频|影片|video)[:：\s]/i.test(trimmed)) return "video";
    if (
        /(?:帮我|请|给我|麻烦)?\s*(?:画|绘制|生成|制作|做|来|draw|paint|generate|create|render).{0,16}(?:图|图片|插画|海报|头像|壁纸|照片|logo|icon|封面|图标|banner|image|photo|picture|illustration|只|张|幅|个)/i.test(trimmed) ||
        /^(?:画|绘制|draw|paint)\s*\S+/i.test(trimmed)
    ) {
        return "image";
    }
    if (/进度|状态|查询|status/i.test(trimmed)) return "status";
    return "help";
}

export function extractPrompt(text: string, intent: "video" | "image"): string {
    const cleaned = text.replace(intent === "video" ? VIDEO_PROMPT_PREFIX : IMAGE_PROMPT_PREFIX, "").replace(/^[，,。：:\s]+/, "").trim();
    return cleaned || text;
}

function asRecord(value: unknown): Record<string, any> {
    return value && typeof value === "object" ? (value as Record<string, any>) : {};
}

export class ChatAgent {
    private readonly threads = new Map<string, Thread>();
    private activeThreadId = "";
    private conversationId = "conv-" + randomUUID().slice(0, 8);
    private revision = 0;
    private turnSeq = 0;
    private nodeSeq = 0;
    private current: { turnId: string; threadId: string; aborted: boolean } | null = null;

    private saveTimer: NodeJS.Timeout | null = null;

    constructor(private readonly deps: ChatAgentDeps) {
        this.restore();
    }

    private restore() {
        const file = this.deps.storageFile;
        if (!file || !existsSync(file)) return;
        try {
            const raw = JSON.parse(readFileSync(file, "utf8")) as { threads?: Thread[]; activeThreadId?: string; conversationId?: string; revision?: number; turnSeq?: number };
            if (Array.isArray(raw.threads)) for (const thread of raw.threads) if (thread?.id) {
                if ((!thread.preview || thread.preview === "画布桥对话") && Array.isArray(thread.messages)) {
                    const firstUser = thread.messages.find((item) => item?.role === "user" && item.text);
                    if (firstUser) thread.preview = firstUser.text.slice(0, 30);
                }
                this.threads.set(thread.id, thread);
            }
            if (raw.activeThreadId && this.threads.has(raw.activeThreadId)) this.activeThreadId = raw.activeThreadId;
            if (raw.conversationId) this.conversationId = raw.conversationId;
            if (typeof raw.revision === "number" && raw.revision > this.revision) this.revision = raw.revision;
            if (typeof raw.turnSeq === "number") this.turnSeq = raw.turnSeq;
        } catch {
            // 历史文件损坏时备份保留现场，避免下次保存静默覆盖掉原始数据
            try {
                renameSync(file, `${file}.corrupt-${Date.now()}`);
            } catch {
                // ignore backup error
            }
        }
    }

    private scheduleSave() {
        const file = this.deps.storageFile;
        if (!file) return;
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            try {
                mkdirSync(dirname(file), { recursive: true });
                const payload = JSON.stringify({
                    threads: [...this.threads.values()],
                    activeThreadId: this.activeThreadId,
                    conversationId: this.conversationId,
                    revision: this.revision,
                    turnSeq: this.turnSeq,
                });
                const tmpFile = `${file}.tmp-${process.pid}`;
                writeFileSync(tmpFile, payload, "utf8");
                renameSync(tmpFile, file);
            } catch {
                // 持久化失败不影响内存态
            }
        }, 400);
        this.saveTimer.unref?.();
    }

    conversationState() {
        if (!this.activeThreadId) this.newThread();
        return {
            revision: this.revision,
            conversationId: this.conversationId,
            threadId: this.activeThreadId,
            status: "ready" as const,
            mcpStatuses: {},
        };
    }

    private newThread(): Thread {
        const thread: Thread = {
            id: "thread-" + randomUUID().slice(0, 8),
            preview: "画布桥对话",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: [],
            settledTurnIds: [],
        };
        this.threads.set(thread.id, thread);
        this.activeThreadId = thread.id;
        this.revision += 1;
        this.scheduleSave();
        return thread;
    }

    reset(): { ok: true; workspace: { activeThreadId: string }; conversation: ReturnType<ChatAgent["conversationState"]> } {
        const thread = this.newThread();
        const conversation = this.conversationState();
        this.deps.broadcast("conversation_changed", conversation);
        this.deps.broadcast("workspace_changed", { activeThreadId: thread.id, emptyThread: true });
        return { ok: true, workspace: { activeThreadId: thread.id }, conversation };
    }

    listThreads() {
        return {
            ok: true,
            workspace: { activeThreadId: this.activeThreadId },
            conversation: this.conversationState(),
            // 没有进行对话（0 条消息，如提交后未发出的空线程）不保留为历史
            data: [...this.threads.values()].filter((thread) => thread.messages.length > 0).map((thread) => ({ id: thread.id, preview: thread.preview, createdAt: Math.floor(thread.createdAt / 1000), updatedAt: Math.floor(thread.updatedAt / 1000) })),
        };
    }

    snapshot(threadId: string) {
        const thread = this.threads.get(threadId) ?? this.threads.get(this.activeThreadId);
        if (!thread) return { ok: false };
        return {
            ok: true,
            thread: { id: thread.id, preview: thread.preview, createdAt: Math.floor(thread.createdAt / 1000), updatedAt: Math.floor(thread.updatedAt / 1000) },
            messages: thread.messages,
            settledTurnIds: [...thread.settledTurnIds],
            historyReady: true,
        };
    }

    resume(threadId: string) {
        const thread = this.threads.get(threadId);
        if (!thread) return { ok: false };
        this.activeThreadId = thread.id;
        this.revision += 1;
        const conversation = this.conversationState();
        this.deps.broadcast("conversation_changed", conversation);
        this.scheduleSave();
        return {
            ok: true,
            workspace: { activeThreadId: thread.id },
            conversation,
            thread: { id: thread.id, preview: thread.preview, createdAt: Math.floor(thread.createdAt / 1000), updatedAt: Math.floor(thread.updatedAt / 1000) },
            messages: thread.messages,
            settledTurnIds: [...thread.settledTurnIds],
            historyReady: true,
        };
    }

    deleteThread(threadId: string) {
        this.threads.delete(threadId);
        this.scheduleSave();
        if (this.activeThreadId === threadId) {
            const thread = this.newThread();
            const conversation = this.conversationState();
            this.deps.broadcast("conversation_changed", conversation);
            return { ok: true, workspace: { activeThreadId: thread.id }, conversation };
        }
        return { ok: true };
    }

    interrupt() {
        if (this.current) this.current.aborted = true;
        this.deps.broadcast("codex_state", { busy: false, threadId: this.activeThreadId, turnId: this.current?.turnId ?? "" });
        return { ok: true };
    }

    handleTurn(body: Record<string, any>): { ok: boolean; threadId: string; error?: string } {
        const text = String(body.messageText ?? body.prompt ?? "").trim();
        let thread = (body.threadId && this.threads.get(String(body.threadId))) || this.threads.get(this.activeThreadId);
        if (!thread) thread = this.newThread();
        if (this.current) {
            return { ok: false, threadId: thread.id, error: "上一轮任务仍在执行，请先等待完成或点击停止" };
        }
        const turnId = "turn-" + (++this.turnSeq).toString().padStart(4, "0");
        if (text) {
            if (!thread.preview || thread.preview === "画布桥对话") thread.preview = text.slice(0, 30);
            thread.messages.push({
                id: String(body.messageId || "u-" + randomUUID().slice(0, 8)),
                itemId: "message-" + String(body.messageId || randomUUID()),
                clientMessageId: body.messageId ? String(body.messageId) : undefined,
                threadId: thread.id,
                turnId,
                role: "user",
                text,
            });
            thread.updatedAt = Date.now();
            this.scheduleSave();
        }
        void this.processTurn(thread, turnId, text).catch(() => undefined);
        return { ok: true, threadId: thread.id };
    }

    private pushAssistant(thread: Thread, turnId: string, text: string, attachments?: ChatItemAttachment[]) {
        const item: ChatItem = {
            id: "a-" + randomUUID().slice(0, 8),
            itemId: "item-" + randomUUID().slice(0, 8),
            threadId: thread.id,
            turnId,
            role: "assistant",
            text,
            ...(attachments?.length ? { attachments } : {}),
        };
        thread.messages.push(item);
        thread.updatedAt = Date.now();
        this.scheduleSave();
        this.deps.broadcast("chat_message", { threadId: thread.id, turnId, message: item });
    }

    private aborted(turnId: string) {
        return this.current?.turnId !== turnId || this.current.aborted;
    }

    private async pollTask(nodeId: string, turnId: string, maxMs: number): Promise<TaskStatus> {
        const deadline = Date.now() + maxMs;
        let last: TaskStatus = { id: nodeId, status: "queued" };
        while (Date.now() < deadline) {
            if (this.aborted(turnId)) return last;
            await sleep(3000);
            if (this.aborted(turnId)) return last;
            const result = asRecord(await this.deps.execute("generation_get_status", {}));
            const tasks = Array.isArray(result.tasks) ? (result.tasks as TaskStatus[]) : [];
            const task = tasks.find((item) => item.id === nodeId);
            if (task) {
                last = task;
                if (task.status === "succeeded" || task.status === "failed") return task;
            }
        }
        return { id: nodeId, status: "timeout" };
    }

    private async findMediaNode(nodeId: string) {
        const snapshot = asRecord(await this.deps.execute("canvas_get_snapshot", {}));
        const nodes = Array.isArray(snapshot.nodes) ? (snapshot.nodes as Array<Record<string, any>>) : [];
        return nodes.find((node) => node.id === nodeId);
    }

    private shortModelName(model: string) {
        return model.includes("::") ? model.split("::").pop()! : model;
    }

    private async runGenerationTurn(thread: Thread, turnId: string, text: string, mode: "image" | "video") {
        const prompt = extractPrompt(text, mode);
        const configTool = mode === "image" ? "workbench_image_get_config" : "workbench_video_get_config";
        const config = asRecord(await this.deps.execute(configTool, {}));
        const model = String(config.current?.model || (mode === "image" ? "gateway::mock-image" : "gateway::mock-video"));
        const snapshot = asRecord(await this.deps.execute("canvas_get_snapshot", {}));
        const nodes = Array.isArray(snapshot.nodes) ? (snapshot.nodes as Array<Record<string, any>>) : [];
        const nextRowY = nodes.reduce((max, node) => Math.max(max, Number(node.position?.y ?? 0) + Number(node.height ?? 0)), 0) + 120;
        const shortModel = this.shortModelName(model);
        this.pushAssistant(thread, turnId, `收到，开始生成${mode === "image" ? "图片" : "视频"}：「${prompt}」\n模型：${shortModel}`);
        const nodeId = "chat-gen-" + randomUUID().slice(0, 8);
        const size = String(config.current?.size || (mode === "image" ? "1:1" : "16:9"));
        const metadata: Record<string, unknown> = {
            generationMode: mode,
            prompt,
            model,
            generationType: "generation",
            ...(mode === "image"
                ? { size, count: String(config.current?.count || "1"), quality: String(config.current?.quality || "auto") }
                : {
                      size,
                      seconds: String(config.current?.seconds || "6"),
                      resolution: String(config.current?.resolution || "720p"),
                      generateAudio: config.current?.generateAudio ?? false,
                      watermark: config.current?.watermark ?? false,
                  }),
        };
        const ops = [
            {
                type: "add_node",
                id: nodeId,
                nodeType: mode,
                title: prompt.slice(0, 20) || `对话${mode === "image" ? "生图" : "生视频"}`,
                x: 200,
                y: nextRowY,
                width: mode === "image" ? 320 : 480,
                height: mode === "image" ? 320 : 270,
                metadata,
            },
            { type: "run_generation", nodeId, mode, prompt },
        ];
        await this.deps.execute("canvas_apply_ops", { ops });
        if (this.aborted(turnId)) return;
        const task = await this.pollTask(nodeId, turnId, mode === "video" ? 900_000 : 180_000);
        if (this.aborted(turnId)) return;
        if (task.status === "succeeded") {
            const mediaNode = asRecord(await this.findMediaNode(nodeId));
            const media = asRecord(mode === "image" && Array.isArray(mediaNode.metadata?.images) ? mediaNode.metadata.images[0] : mediaNode.metadata);
            const mediaUrl = String(media.content || "");
            const attachments: ChatItemAttachment[] | undefined =
                mode === "image" && mediaUrl
                    ? [{
                          id: media.id || randomUUID(),
                          name: `${prompt.slice(0, 40)}.png`,
                          type: "image",
                          url: mediaUrl,
                          ...(media.naturalWidth ? { width: Number(media.naturalWidth) } : {}),
                          ...(media.naturalHeight ? { height: Number(media.naturalHeight) } : {}),
                      }]
                    : undefined;
            this.pushAssistant(
                thread,
                turnId,
                `✅ ${mode === "image" ? "图片" : "视频"}已生成并添加到画布：「${prompt}」\n模型：${shortModel}`,
                attachments,
            );
        } else {
            this.pushAssistant(thread, turnId, `❌ ${mode === "image" ? "图片" : "视频"}生成未成功（${task.status}）：${task.errorDetails || "详见画布节点错误信息"}\n提示词：${prompt}`);
        }
    }

    private async runStatusTurn(thread: Thread, turnId: string) {
        const result = asRecord(await this.deps.execute("generation_get_status", {}));
        const summary = asRecord(result.summary);
        const tasks = Array.isArray(result.tasks) ? (result.tasks as TaskStatus[]) : [];
        const running = tasks.filter((item) => item.status === "running" || item.status === "queued");
        const lines = [
            `当前生成任务共 ${result.total ?? tasks.length} 个：`,
            `· 成功 ${summary.succeeded ?? 0}，失败 ${summary.failed ?? 0}，进行中 ${(summary.running ?? 0) + (summary.queued ?? 0)}`,
        ];
        if (running.length) lines.push(`进行中：${running.map((item) => item.title || item.id).join("、")}`);
        this.pushAssistant(thread, turnId, lines.join("\n"));
    }

    private async processTurn(thread: Thread, turnId: string, text: string) {
        this.current = { turnId, threadId: thread.id, aborted: false };
        this.deps.broadcast("codex_state", { busy: true, threadId: thread.id, turnId });
        try {
            const intent = text ? routeIntent(text) : "help";
            if (this.aborted(turnId)) return;
            if (intent === "image") await this.runGenerationTurn(thread, turnId, text, "image");
            else if (intent === "video") await this.runGenerationTurn(thread, turnId, text, "video");
            else if (intent === "status") await this.runStatusTurn(thread, turnId);
            else {
                this.pushAssistant(
                    thread,
                    turnId,
                    "我是画布桥接助手（MCP bridge 规则版）。可以直接对我说：\n· “画<描述>” 或 “生成一张<描述>” → 在画布生成图片\n· “生成一段<描述>的视频” → 生成视频\n· “查询生成进度” → 查看任务状态\n模型取自生图/视频工作台当前配置，产物会自动落到画布。",
                );
            }
        } catch (error) {
            const message = error instanceof BridgeError || error instanceof Error ? error.message : String(error);
            this.pushAssistant(thread, turnId, `⚠️ 处理失败：${message}`);
        } finally {
            if (!thread.settledTurnIds.includes(turnId)) thread.settledTurnIds.push(turnId);
            this.deps.broadcast("codex_state", { busy: false, threadId: thread.id, turnId });
            if (this.current?.turnId === turnId) this.current = null;
        }
    }
}
