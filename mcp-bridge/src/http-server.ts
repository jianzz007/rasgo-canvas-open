import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { codexStubs } from "./codex-stub.js";
import type { ActiveWriter, Correlation } from "./correlation.js";
import { evaluateOrigin, localIpv4Addresses, normalizeOrigin, type OriginVerdict } from "./origin-policy.js";
import { createSkill, deleteSkill, setSkillEnabled, skillDetailResponse, skillsListResponse, updateSkill } from "./skills.js";

export type CanvasSnapshot = Record<string, unknown>;

type SseClient = {
    id: string;
    res: ServerResponse;
    keepalive: NodeJS.Timeout;
    hasCanvas: boolean;
    lastActivatedAt: number;
};

export type ProtocolServerOptions = {
    port: number;
    host: string;
    token: string;
    /** 允许跨源访问的源集合（由 index.ts 用 origin-policy 构建）。 */
    allowedOrigins: ReadonlySet<string>;
    protocolVersion: number;
    correlation: Correlation;
    onActiveWriterChange: (writer: ActiveWriter) => void;
    onListening: (port: number) => void;
    chat: {
        conversationState: () => Record<string, unknown>;
        reset: () => Record<string, unknown>;
        listThreads: () => Record<string, unknown>;
        snapshot: (threadId: string) => Record<string, unknown>;
        deleteThread: (threadId: string) => Record<string, unknown>;
        resume: (threadId: string) => Record<string, unknown>;
        interrupt: () => Record<string, unknown>;
        handleTurn: (body: Record<string, any>) => Record<string, unknown>;
    };
};

export class ProtocolServer {
    private readonly server: Server;
    private readonly clients = new Map<string, SseClient>();
    private latestSnapshot: CanvasSnapshot | null = null;
    private actualPort = 0;

    constructor(private readonly options: ProtocolServerOptions) {
        this.server = createServer((req, res) => {
            void this.handle(req, res);
        });
    }

    get url(): string {
        return `http://127.0.0.1:${this.actualPort}`;
    }

    get snapshot(): CanvasSnapshot | null {
        return this.latestSnapshot;
    }

    async start(): Promise<void> {
        for (let attempt = 0; attempt < 10; attempt++) {
            const port = this.options.port + attempt;
            try {
                await this.listenOn(port);
                this.actualPort = port;
                this.options.onListening(port);
                return;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== "EADDRINUSE") throw error;
                console.error(`[bridge] 端口 ${port} 已被占用，尝试 ${port + 1}`);
            }
        }
        throw new Error(`端口 ${this.options.port}~${this.options.port + 9} 均不可用，请用 --port 指定其他端口`);
    }

    private listenOn(port: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const onError = (error: Error) => {
                cleanup();
                reject(error);
            };
            const onListening = () => {
                cleanup();
                resolve();
            };
            const cleanup = () => {
                this.server.off("error", onError);
                this.server.off("listening", onListening);
            };
            this.server.once("error", onError);
            this.server.once("listening", onListening);
            this.server.listen(port, this.options.host);
        });
    }

    private activeWriter(): ActiveWriter {
        const clients = [...this.clients.values()].filter((c) => !c.res.writableEnded && !c.res.destroyed);
        if (!clients.length) return null;
        clients.sort((a, b) => {
            if (a.hasCanvas !== b.hasCanvas) return a.hasCanvas ? -1 : 1;
            return b.lastActivatedAt - a.lastActivatedAt;
        });
        const best = clients[0];
        return {
            id: best.id,
            send: (event, data) => {
                if (best.res.writableEnded || best.res.destroyed) {
                    throw new Error("画布连接已关闭");
                }
                best.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            },
        };
    }

    broadcast(event: string, data: unknown): void {
        const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const client of this.clients.values()) {
            if (client.res.writableEnded || client.res.destroyed) continue;
            try {
                client.res.write(payload);
            } catch {
                // 写失败交由 close 回调清理，避免单客户端断连中断广播
            }
        }
    }

    /**
     * 只对白名单内的 Origin 回写 ACAO。
     *
     * 命中白名单 → 回写具体 Origin（不能用 `*`，因为要配合凭证/精确源）。
     * 无 Origin 头（curl / node / MCP client / launcher 探活）→ 不设头，放行。
     * 白名单外或 `null` → 由 handle() 返回 403，这里不设任何 CORS 头。
     */
    private applyCors(req: IncomingMessage, res: ServerResponse, verdict: OriginVerdict): void {
        if (verdict === "allow") {
            const origin = normalizeOrigin(String(req.headers.origin ?? ""));
            if (origin) {
                res.setHeader("Access-Control-Allow-Origin", origin);
                res.setHeader("Vary", "Origin");
            }
        }
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Bridge-Token");
    }

    private static readonly MAX_BODY_BYTES = 8 * 1024 * 1024;

    private readBody(req: IncomingMessage): Promise<string> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            let total = 0;
            let failed = false;
            req.on("data", (chunk: Buffer) => {
                if (failed) return;
                total += chunk.length;
                if (total > ProtocolServer.MAX_BODY_BYTES) {
                    failed = true;
                    const err = new Error("payload too large") as Error & { status?: number };
                    err.status = 413;
                    reject(err);
                    req.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            req.on("end", () => {
                if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
            });
            req.on("error", (err) => {
                if (!failed) reject(err);
            });
        });
    }

    private parseJson(raw: string): Record<string, unknown> | null {
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
        } catch {
            return null;
        }
    }

    private replyJson(res: ServerResponse, status: number, body: unknown): void {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
    }

    /** 恒定时间比较：先哈希成定长摘要，显式长度守卫保证 timingSafeEqual 的等长前提且不泄露原长度。 */
    private static safeEqual(a: string, b: string): boolean {
        const left = createHash("sha256").update(a, "utf8").digest();
        const right = createHash("sha256").update(b, "utf8").digest();
        if (left.length !== right.length) return false;
        return timingSafeEqual(left, right);
    }

    /**
     * 取请求携带的 token：`?token=`（EventSource 只能走 query，必须保留）
     * → `Authorization: Bearer` → `X-Bridge-Token`。
     */
    private requestToken(req: IncomingMessage, url: URL): string {
        const query = url.searchParams.get("token");
        if (query) return query;
        const header = req.headers.authorization;
        if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7).trim();
        const custom = req.headers["x-bridge-token"];
        const value = Array.isArray(custom) ? custom[0] : custom;
        return value ?? "";
    }

    private tokenOk(req: IncomingMessage, url: URL): boolean {
        const presented = this.requestToken(req, url);
        if (!presented) return false;
        return ProtocolServer.safeEqual(presented, this.options.token);
    }

    /** 唯一无需 token 的公开路由：`GET /config`（画布页自动发现入口）。 */
    private isPublicRoute(route: string): boolean {
        return route === "GET /config";
    }

    /**
     * DNS rebinding 防护：Host 白名单 = 回环名 + 本机非内部 IPv4（覆盖局域网 IP 打开的场景）。
     * 攻击者把 evil.example 解析到 127.0.0.1 时，浏览器发的 Host 是 evil.example:17372，
     * 在这里被拒。Origin 白名单挡"跨源 fetch"，Host 校验挡"同源化的 rebind"，两者互补。
     * 端口：缺省放行（HTTP/1.0 / 代理剥离场景），带了则必须与本桥实际监听端口一致
     * （端口冲突自动 +1 的实例不会误拒）。
     */
    private isAllowedHost(req: IncomingMessage): boolean {
        const host = req.headers.host;
        if (host === undefined) return true; // HTTP/1.0 无 Host 头：本地 CLI 客户端，放行
        const raw = (Array.isArray(host) ? host[0] : host).toLowerCase().trim();
        let name: string;
        let port: string | undefined;
        if (raw.startsWith("[")) {
            const close = raw.indexOf("]");
            if (close < 0) return false;
            name = raw.slice(1, close);
            port = raw.slice(close + 1).startsWith(":") ? raw.slice(close + 2) : undefined;
        } else {
            const parts = raw.split(":");
            name = parts[0] ?? raw;
            port = parts.length > 1 ? parts[1] : undefined;
        }
        if (port !== undefined && port !== "" && Number(port) !== this.actualPort) return false;
        if (name === "127.0.0.1" || name === "localhost" || name === "::1") return true;
        return localIpv4Addresses().includes(name);
    }

    /**
     * 安全 decode：畸形百分号序列（如 %E0%A4%A）会让 decodeURIComponent 抛 URIError。
     * 这两处 decode 在 try 之外，异常会冒泡出 handle() 且 void 调用无人捕获 —— 可打死单实例桥。
     * 失败返回 null，调用方回 400。
     */
    private safeDecode(raw: string): string | null {
        try {
            return decodeURIComponent(raw);
        } catch {
            return null;
        }
    }

    /**
     * /config 响应体三档（Chief 02:2x 裁定）：
     * - 白名单 Origin（有/无 token）→ 含 token（前端自动发现链路）
     * - 无 Origin + 无 token → 剥离 token 字段，hasToken:false（堵本机脚本直读口令）
     * - 无 Origin + 有效 token → 含 token（MCP client / 探针合法通路）
     * hasToken 语义 =「本次响应是否返回了 token 字段」。ok:true / protocolVersion / url 恒在（K1）。
     */
    private configResponseBody(req: IncomingMessage, url: URL): Record<string, unknown> {
        const base = { ok: true, protocolVersion: this.options.protocolVersion, url: this.url };
        const originVerdict = evaluateOrigin(req.headers.origin, this.options.allowedOrigins);
        if (originVerdict === "allow") {
            // 白名单 Origin：无论是否带 token 都回（保自动发现；带 token 也无害）
            return { ...base, token: this.options.token, hasToken: true };
        }
        // 无 Origin（none）或异常情况：带了有效 token 才回（MCP client / 探针通路）
        if (this.tokenOk(req, url)) {
            return { ...base, token: this.options.token, hasToken: true };
        }
        // 无 Origin 且无 token：剥离（堵本机脚本直读口令）
        return { ...base, hasToken: false };
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const originVerdict = evaluateOrigin(req.headers.origin, this.options.allowedOrigins);
        this.applyCors(req, res, originVerdict);

        // 白名单外的 Origin 一律 403：只"不回 ACAO"挡不住跨站表单 POST
        // （表单提交不受 CORS 响应拦截约束），必须服务端拒绝。
        if (originVerdict === "deny") {
            this.replyJson(res, 403, { ok: false, error: "origin not allowed" });
            return;
        }

        if (!this.isAllowedHost(req)) {
            this.replyJson(res, 403, { ok: false, error: "invalid host" });
            return;
        }

        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        // URL 解析必须在 try 内：畸形请求行（如 `GET //`、`/%`）会让 new URL 抛出，
        // 异常冒泡出 handle() 且 createServer 回调的 void 调用无人捕获 ⇒ 单实例桥被打死
        // （P0-A：Chrome 一条 <img src="http://127.0.0.1:17372//"> 即可复现）。
        // 解析失败回 400，与 safeDecode 同一拒绝路径。
        let url: URL;
        try {
            url = new URL(req.url ?? "/", "http://localhost");
        } catch {
            this.replyJson(res, 400, { ok: false, error: "malformed request line" });
            return;
        }
        const route = `${req.method} ${url.pathname}`;

        // ── 统一鉴权闸门 ──
        // 曾经只有 /events 与 /mcp/call 查 token，而 /canvas/state、/canvas/activate 是
        // "带了 token 才校验"（等于不带就放行），/canvas/result、/agent/codex/* 与技能分支
        // 则完全不查 —— 攻击者无需 /config 即可直接改画布快照、驱动 agent。
        // 这里改为白名单式放行：公开路由只有 GET /config，其余一律要求有效 token，
        // 新增路由默认受保护，避免再次"漏一个 case"。
        if (!this.isPublicRoute(route) && !this.tokenOk(req, url)) {
            this.replyJson(res, 401, { ok: false, error: "invalid token" });
            return;
        }

        // 本地多源技能（codex/cursor/workbuddy 的 <name>/SKILL.md）
        const skillParamMatch = /^\/agent\/codex\/skills\/([^/]+)(?:\/(delete|enabled))?$/.exec(url.pathname);
        if (skillParamMatch && req.method === "GET") {
            const skillName = this.safeDecode(skillParamMatch[1]);
            if (skillName === null) {
                this.replyJson(res, 400, { ok: false, error: "malformed uri" });
                return;
            }
            this.replyJson(res, 200, skillDetailResponse(skillName));
            return;
        }
        if (skillParamMatch && req.method === "POST") {
            const skillName = this.safeDecode(skillParamMatch[1]);
            if (skillName === null) {
                this.replyJson(res, 400, { ok: false, error: "malformed uri" });
                return;
            }
            const name = skillName;
            const action = skillParamMatch[2];
            const body = this.parseJson(await this.readBody(req));
            if (action === "delete") {
                const result = deleteSkill(name);
                this.broadcast("skills_changed", { forceReload: true });
                this.replyJson(res, 200, result);
                return;
            }
            if (action === "enabled") {
                const result = setSkillEnabled(name, Boolean(body?.enabled));
                this.broadcast("skills_changed", { forceReload: true });
                this.replyJson(res, 200, result);
                return;
            }
            const result = updateSkill(name, (body || {}) as never);
            this.broadcast("skills_changed", { forceReload: true });
            this.replyJson(res, 200, result);
            return;
        }
        try {
            switch (route) {
                case "GET /config":
                    // 公开路由（设计决定，非漏加鉴权）：
                    // ① server/index.js 探活只判 j.ok —— 必须始终 ok:true，否则 server 会再 spawn 一个桥；
                    // ② 白名单 Origin 的无 token 请求必须照回 token —— discoverAgentConfig()
                    //    （canvas-agent.ts:126）跨源不带 token 打 /config，剥离会让首次用户
                    //    自动连接 100% 断链（P0-B 复发）。
                    // ③ 白名单外 Origin 已在 handle() 顶部被 403（:237），拿不到响应体。
                    // 三档（Chief 02:2x 裁定）：
                    //   - 白名单 Origin（有/无 token）→ 回 token（保自动发现）
                    //   - 无 Origin（本机脚本/curl）且无 token → 剥离 token 字段，hasToken:false
                    //     （堵「本机一条 curl 拿走明文口令」——Origin 白名单覆盖不到的路）
                    //   - 无 Origin 但带了有效 token → 回 token（MCP client / 探针的合法通路）
                    this.replyJson(res, 200, this.configResponseBody(req, url));
                    return;
                case "GET /events":
                    this.handleEvents(req, url, res);
                    return;
                case "POST /canvas/state": {
                    const body = this.parseJson(await this.readBody(req));
                    const clientId = url.searchParams.get("clientId") ?? "";
                    const hasCanvas = body?.hasCanvas === true;
                    if (body && hasCanvas) this.latestSnapshot = body;
                    if (clientId) {
                        const client = this.clients.get(clientId);
                        if (client) {
                            client.hasCanvas = hasCanvas;
                            if (hasCanvas) client.lastActivatedAt = Date.now();
                            this.options.onActiveWriterChange(this.activeWriter());
                        }
                    }
                    res.writeHead(204);
                    res.end();
                    return;
                }
                case "POST /canvas/activate": {
                    const clientId = url.searchParams.get("clientId") ?? "";
                    if (clientId) {
                        const client = this.clients.get(clientId);
                        if (client) {
                            client.lastActivatedAt = Date.now();
                            this.options.onActiveWriterChange(this.activeWriter());
                        }
                    }
                    res.writeHead(204);
                    res.end();
                    return;
                }
                case "POST /canvas/result": {
                    const body = this.parseJson(await this.readBody(req));
                    const clientId = url.searchParams.get("clientId") ?? "";
                    const requestId = typeof body?.requestId === "string" ? body.requestId : "";
                    if (!requestId) {
                        this.replyJson(res, 400, { ok: false, error: "requestId required" });
                        return;
                    }
                    const accepted = this.options.correlation.resolveResult(
                        requestId,
                        {
                            result: body?.result,
                            error: body?.error,
                        },
                        clientId || undefined,
                    );
                    if (!accepted) {
                        this.replyJson(res, 409, { ok: false, error: "request not found or client mismatch" });
                        return;
                    }
                    this.replyJson(res, 200, { ok: true });
                    return;
                }
                case "POST /agent/codex/threads/reset":
                    this.replyJson(res, 200, this.options.chat.reset());
                    return;
                case "GET /agent/codex/threads":
                    this.replyJson(res, 200, this.options.chat.listThreads());
                    return;
                case "GET /agent/codex/models":
                    this.replyJson(res, 200, codexStubs.models);
                    return;
                case "GET /agent/codex/skills":
                    this.replyJson(res, 200, skillsListResponse());
                    return;
                case "POST /agent/codex/skills": {
                    const body = this.parseJson(await this.readBody(req));
                    const result = createSkill((body || {}) as never);
                    this.broadcast("skills_changed", { forceReload: true });
                    this.replyJson(res, 200, result);
                    return;
                }
                case "POST /agent/codex/skills/draft":
                    this.replyJson(res, 200, { ok: false, error: "bridge 不支持从对话/画布生成 Skill 草稿" });
                    return;
                case "POST /agent/codex/turn": {
                    const body = this.parseJson(await this.readBody(req));
                    if (!body) {
                        this.replyJson(res, 400, { ok: false, error: "invalid json" });
                        return;
                    }
                    this.replyJson(res, 200, this.options.chat.handleTurn(body));
                    return;
                }
                case "POST /agent/codex/interrupt":
                    this.replyJson(res, 200, this.options.chat.interrupt());
                    return;
                case "POST /agent/codex/history/ack":
                case "POST /agent/codex/approval":
                    this.replyJson(res, 200, { ok: true });
                    return;
                case "POST /mcp/call": {
                    const body = this.parseJson(await this.readBody(req));
                    const name = typeof body?.name === "string" ? body.name : "";
                    if (!name) {
                        this.replyJson(res, 400, { ok: false, error: "name required" });
                        return;
                    }
                    try {
                        const result = await this.options.correlation.execute(name, body?.arguments ?? {});
                        this.replyJson(res, 200, { ok: true, result });
                    } catch (error) {
                        this.replyJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
                    }
                    return;
                }
                default: {
                    const threadMatch = route.match(/^GET \/agent\/codex\/threads\/([^/]+)$/);
                    if (threadMatch) {
                        // 与技能分支同一防线：三处线程路由全部 safeDecode，
                        // 不依赖外层 try —— 将来重构收窄 try 也不会退化成崩桥
                        const threadId = this.safeDecode(threadMatch[1]);
                        if (threadId === null) {
                            this.replyJson(res, 400, { ok: false, error: "malformed uri" });
                            return;
                        }
                        this.replyJson(res, 200, this.options.chat.snapshot(threadId));
                        return;
                    }
                    const resumeMatch = route.match(/^POST \/agent\/codex\/threads\/([^/]+)\/resume$/);
                    if (resumeMatch) {
                        const resumeId = this.safeDecode(resumeMatch[1]);
                        if (resumeId === null) {
                            this.replyJson(res, 400, { ok: false, error: "malformed uri" });
                            return;
                        }
                        const data = this.options.chat.resume(resumeId);
                        this.replyJson(res, 200, data.ok ? data : { ok: false, error: "thread not found" });
                        return;
                    }
                    const deleteMatch = route.match(/^POST \/agent\/codex\/threads\/([^/]+)\/delete$/);
                    if (deleteMatch) {
                        const deleteId = this.safeDecode(deleteMatch[1]);
                        if (deleteId === null) {
                            this.replyJson(res, 400, { ok: false, error: "malformed uri" });
                            return;
                        }
                        this.replyJson(res, 200, this.options.chat.deleteThread(deleteId));
                        return;
                    }
                    this.replyJson(res, 404, { ok: false, error: `not found: ${route}` });
                }
            }
        } catch (error) {
            const status = (error as { status?: number })?.status;
            const message = error instanceof Error ? error.message : String(error);
            this.replyJson(res, typeof status === "number" ? status : 500, { ok: false, error: message });
        }
    }

    private handleEvents(req: IncomingMessage, url: URL, res: ServerResponse): void {
        const clientId = url.searchParams.get("clientId") ?? "";
        if (!clientId) {
            this.replyJson(res, 400, { ok: false, error: "clientId required" });
            return;
        }
        const existing = this.clients.get(clientId);
        if (existing) this.removeClient(clientId);
        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        });
        const client: SseClient = {
            id: clientId,
            res,
            keepalive: setInterval(() => {
                if (res.writableEnded || res.destroyed) {
                    this.removeClient(clientId);
                    return;
                }
                try {
                    res.write(": keepalive\n\n");
                } catch {
                    this.removeClient(clientId);
                }
            }, 25_000),
            hasCanvas: false,
            lastActivatedAt: Date.now(),
        };
        this.clients.set(clientId, client);
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, protocolVersion: this.options.protocolVersion, conversation: this.options.chat.conversationState() })}\n\n`);
        res.on("close", () => this.removeClient(clientId));
        this.options.onActiveWriterChange(this.activeWriter());
    }

    private removeClient(clientId: string): void {
        const client = this.clients.get(clientId);
        if (!client) return;
        this.clients.delete(clientId);
        clearInterval(client.keepalive);
        client.res.end();
        this.options.correlation.dropClient(clientId);
        this.options.onActiveWriterChange(this.activeWriter());
    }
}
