export function buildDeeplink(canvasOrigin: string, bridgeUrl: string, token: string): string {
    const base = canvasOrigin.replace(/\/$/, "");
    return `${base}/?agentUrl=${encodeURIComponent(bridgeUrl)}&agentToken=${encodeURIComponent(token)}`;
}

export function printBanner(info: {
    bridgeUrl: string;
    token: string;
    deeplink: string;
    distDir: string;
    timeoutMs: number;
    allowedOrigins: string[];
}): void {
    const localEntry = `${info.distDir.replace(/\\/g, "/")}/index.js`;
    const localConfig = JSON.stringify({ mcpServers: { "infinite-canvas": { command: "node", args: [localEntry] } } });
    const npxConfig = JSON.stringify({ mcpServers: { "infinite-canvas": { command: "npx", args: ["-y", "canvas-mcp-bridge"] } } });
    const lines = [
        "",
        "✓ 画布 MCP Bridge 已启动",
        `  协议地址:   ${info.bridgeUrl}`,
        `  Token:      ${info.token}`,
        `  调用超时:   ${Math.round(info.timeoutMs / 1000)}s`,
        `  允许来源:   ${info.allowedOrigins.join(", ")}`,
        "             （跨源请求只放行这些 Origin；其余 Origin 与 null 一律 403，浏览器自动发现/一键连接不受影响）",
        `  一键连接:   ${info.deeplink}`,
        "             （在画布页面打开可自动连接；也可在 连接设置 中手动填入上面的地址与 Token）",
        "",
        "  在支持 MCP 的 Agent 中使用（Trae / Cursor / Zcode / WorkBuddy 等）:",
        `    本仓库内运行:  ${localConfig}`,
        `    全局安装后:    ${npxConfig}`,
        "  Claude Code:",
        `    claude mcp add infinite-canvas -- node ${localEntry}`,
        "",
        "  提示: 同一时间建议只让一个 Agent 操控画布；生成类工具派发后立即返回，",
        "        可用 generation_get_status 轮询进度，产物会自动落到画布。",
        "",
    ];
    console.error(lines.join("\n"));
}
