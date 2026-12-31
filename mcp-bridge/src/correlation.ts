import { randomUUID } from "node:crypto";

export class BridgeError extends Error {}

export type ToolCallEvent = { requestId: string; name: string; input: unknown };

export type ActiveWriter = { id: string; send: (event: string, data: ToolCallEvent) => void } | null;

type PendingEntry = {
    clientId: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
};

const MAX_PENDING_CALLS = 128;

export class Correlation {
    private pending = new Map<string, PendingEntry>();

    constructor(
        private readonly getWriter: () => ActiveWriter,
        private readonly timeoutMs: number,
        private readonly offlineHint: () => string,
    ) {}

    async execute(name: string, input: unknown): Promise<unknown> {
        const writer = this.getWriter();
        if (!writer) throw new BridgeError(this.offlineHint());
        if (this.pending.size >= MAX_PENDING_CALLS) {
            throw new BridgeError("画布并发请求过多，请稍后重试");
        }
        const requestId = randomUUID();
        return new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(
                    new BridgeError(
                        `画布执行超时（${Math.round(this.timeoutMs / 1000)}s）。若画布内弹出了写操作确认框，请在画布中放行后重试。`,
                    ),
                );
            }, this.timeoutMs);
            this.pending.set(requestId, { clientId: writer.id, resolve, reject, timer });
            try {
                writer.send("tool_call", { requestId, name, input });
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                reject(new BridgeError(error instanceof Error ? error.message : String(error)));
            }
        });
    }

    resolveResult(requestId: string, body: { result?: unknown; error?: unknown }, clientId?: string): boolean {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        if (clientId && entry.clientId !== clientId) return false;
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        if (body.error !== undefined && body.error !== null) {
            const text = typeof body.error === "string" ? body.error : JSON.stringify(body.error);
            entry.reject(new BridgeError(text || "画布执行失败"));
        } else {
            entry.resolve(body.result ?? null);
        }
        return true;
    }

    dropClient(clientId: string): void {
        for (const [requestId, entry] of this.pending) {
            if (entry.clientId !== clientId) continue;
            clearTimeout(entry.timer);
            this.pending.delete(requestId);
            entry.reject(new BridgeError("画布连接已断开，请重新连接画布后再试"));
        }
    }
}
