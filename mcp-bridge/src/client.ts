import { startMcpServer } from "./mcp-server.js";

export type ClientConfig = { url: string; token: string; name: string; version: string };

export function parseClientArgs(argv: string[]): ClientConfig {
    const values = new Map<string, string>();
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith("--")) continue;
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
            values.set(arg.slice(2), next);
            i++;
        }
    }
    const url = values.get("url")?.trim() || "http://127.0.0.1:17372";
    const token = values.get("token")?.trim() || "";
    return { url: url.replace(/\/$/, ""), token, name: "canvas-mcp-bridge-client", version: "0.1.0" };
}

export async function startClient(config: ClientConfig): Promise<void> {
    if (!config.token) throw new Error("client 模式需要 --token，与主桥启动 token 一致");
    const execute = async (name: string, input: unknown) => {
        let res: Response;
        try {
            res = await fetch(`${config.url}/mcp/call`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    Authorization: `Bearer ${config.token}`,
                },
                body: JSON.stringify({ name, arguments: input ?? {} }),
            });
        } catch (error) {
            throw new Error(`无法连接画布桥（${config.url}）：${error instanceof Error ? error.message : error}。请先双击 start-bridge.bat 启动主桥。`);
        }
        const data = (await res.json().catch(() => null)) as { ok?: boolean; result?: unknown; error?: string } | null;
        if (!res.ok || !data?.ok) throw new Error(data?.error || `画布桥返回 HTTP ${res.status}`);
        return data.result;
    };
    await startMcpServer({ name: config.name, version: config.version }, execute);
}
