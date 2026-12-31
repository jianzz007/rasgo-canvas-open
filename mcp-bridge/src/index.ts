import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Correlation, type ActiveWriter } from "./correlation.js";
import { ChatAgent } from "./chat-agent.js";
import { parseClientArgs, startClient } from "./client.js";
import { buildDeeplink, printBanner } from "./deeplink.js";
import { ProtocolServer } from "./http-server.js";
import { buildAllowedOrigins } from "./origin-policy.js";
import { startMcpServer } from "./mcp-server.js";

const AGENT_PROTOCOL_VERSION = 6;
const DEFAULT_PORT = 17372;
// 一键连接深链指向 React 工作台首页（/）：工作台检测 agentUrl/agentToken 后经
// 隐藏 iframe 完成 Agent 自动连接；canvas-app 自带首页已回落到工作台。
const DEFAULT_CANVAS_ORIGIN = "http://127.0.0.1:3230";
const DEFAULT_TIMEOUT_MS = 120_000;

type CliConfig = { port: number; token: string; canvasOrigin: string; extraOrigins: string[]; timeoutMs: number; standalone: boolean; open: boolean; client: boolean };

function parseArgs(argv: string[]): CliConfig {
    const values = new Map<string, string>();
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith("--")) continue;
        const eq = arg.indexOf("=");
        if (eq > 0) {
            values.set(arg.slice(2, eq), arg.slice(eq + 1));
        } else {
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith("--")) {
                values.set(arg.slice(2), next);
                i++;
            } else {
                values.set(arg.slice(2), "true");
            }
        }
    }
    const port = Number(values.get("port") ?? DEFAULT_PORT);
    const timeoutMs = Number(values.get("timeout") ?? DEFAULT_TIMEOUT_MS);
    // --allow-origin 可重复出现（Map 会覆盖重复键，所以单独扫 argv 收集），也支持逗号分隔
    const extraOrigins: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const collect = (raw: string): void => {
            for (const piece of raw.split(",")) {
                const trimmed = piece.trim();
                if (trimmed) extraOrigins.push(trimmed);
            }
        };
        if (arg === "--allow-origin") {
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith("--")) {
                collect(next);
                i++;
            }
        } else if (arg.startsWith("--allow-origin=")) {
            collect(arg.slice("--allow-origin=".length));
        }
    }
    return {
        port: Number.isFinite(port) && port > 0 ? Math.floor(port) : DEFAULT_PORT,
        token: values.get("token")?.trim() || randomUUID(),
        canvasOrigin: values.get("canvas-origin")?.trim() || DEFAULT_CANVAS_ORIGIN,
        extraOrigins,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS,
        standalone: values.has("standalone"),
        open: values.has("open"),
        client: values.has("client"),
    };
}

function packageVersion(): string {
    try {
        const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
        return pkg.version ?? "0.0.0";
    } catch {
        return "0.0.0";
    }
}

async function main(): Promise<void> {
    const config = parseArgs(process.argv.slice(2));

    if (config.client) {
        const { url, token } = parseClientArgs(process.argv.slice(2));
        await startClient({ url, token, name: "canvas-mcp-bridge-client", version: packageVersion() });
        return;
    }

    let bridgeUrl = "";
    let deeplink = "";
    const offlineHint = () =>
        `画布未连接。请打开画布页面（${config.canvasOrigin}），在 连接设置 中填入 ${bridgeUrl || "本桥协议地址"} 与 Token，` +
        `或打开一键连接链接后重试${deeplink ? `：${deeplink}` : "。"}`;

    const writerRef: { current: ActiveWriter } = { current: null };
    const correlation = new Correlation(() => writerRef.current, config.timeoutMs, offlineHint);
    let serverRef: ProtocolServer | null = null;
    const distDir = fileURLToPath(new URL("./", import.meta.url));
    // 状态目录（2026-11-13 测试环境隔离）：画布服务 spawn 本桥时会传 DATA_DIR，
    // 测试实例（DATA_DIR=data-test）的对话历史必须落自己的目录，不能与正式实例共用
    // 同一份 chat-history.json —— 否则「测试数据不混正式」在桥这一层就漏了。
    // 未传 DATA_DIR 时（独立启动桥、老用法）回落到原来的 mcp-bridge/data，行为不变。
    const stateDir = process.env.DATA_DIR?.trim()
        ? join(process.env.DATA_DIR.trim(), "mcp-bridge")
        : join(dirname(distDir), "data");
    const storageFile = join(stateDir, "chat-history.json");
    mkdirSync(dirname(storageFile), { recursive: true });
    const chat = new ChatAgent({
        execute: (name, input) => correlation.execute(name, input),
        broadcast: (event, data) => serverRef?.broadcast(event, data),
        storageFile,
    });

    const server = new ProtocolServer({
        port: config.port,
        host: "127.0.0.1",
        token: config.token,
        allowedOrigins: buildAllowedOrigins(config.canvasOrigin, config.extraOrigins),
        protocolVersion: AGENT_PROTOCOL_VERSION,
        correlation,
        chat,
        onActiveWriterChange: (writer) => {
            writerRef.current = writer;
        },
        onListening: (port) => {
            bridgeUrl = `http://127.0.0.1:${port}`;
            deeplink = buildDeeplink(config.canvasOrigin, bridgeUrl, config.token);
            printBanner({
                bridgeUrl,
                token: config.token,
                deeplink,
                distDir: fileURLToPath(new URL("./", import.meta.url)).replace(/\/$/, ""),
                timeoutMs: config.timeoutMs,
                allowedOrigins: [...buildAllowedOrigins(config.canvasOrigin, config.extraOrigins)],
            });
        },
    });

    await server.start();
    serverRef = server;

    process.on("SIGINT", () => process.exit(0));
    process.on("SIGTERM", () => process.exit(0));
    // 兜底防线（P0-A 配套）：任何漏网的 Promise rejection / 同步异常不再打死单实例桥。
    // 记录后继续运行 —— 桥承载画布会话，宁带伤运转不可静默死亡。
    process.on("unhandledRejection", (reason) => {
        console.error("[bridge] unhandledRejection（已吞掉，桥继续运行）:", reason instanceof Error ? reason.stack : reason);
    });
    process.on("uncaughtException", (err) => {
        console.error("[bridge] uncaughtException（已吞掉，桥继续运行）:", err.stack ?? err);
    });
    if (!config.standalone) {
        process.stdin.on("end", () => process.exit(0));
        process.stdin.on("close", () => process.exit(0));
    }

    if (config.open && deeplink) {
        const { exec } = await import("node:child_process");
        // 跨平台打开浏览器：win32=start，darwin=open，其余=xdg-open
        const opener = process.platform === "win32" ? `start "" "${deeplink}"` : process.platform === "darwin" ? `open "${deeplink}"` : `xdg-open "${deeplink}"`;
        exec(opener, () => undefined);
    }

    await startMcpServer({ name: "canvas-mcp-bridge", version: packageVersion() }, (name, input) => correlation.execute(name, input));
}

main().catch((error) => {
    console.error("[bridge] 启动失败:", error instanceof Error ? error.message : error);
    process.exit(1);
});
