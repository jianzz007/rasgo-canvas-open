import { spawn } from "node:child_process";
import { get } from "node:http";
import { createInterface } from "node:readline";

const PORT = 17777;
const TOKEN = "smoke-token";
const BRIDGE = `http://127.0.0.1:${PORT}`;

const assert = (cond, label) => {
    if (!cond) throw new Error(`断言失败: ${label}`);
    console.log(`ok - ${label}`);
};

const withTimeout = (promise, ms, label) =>
    Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`超时: ${label}`)), ms)),
    ]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitHttpReady(url, tries = 50) {
    for (let i = 0; i < tries; i++) {
        try {
            const res = await fetch(url);
            if (res.ok) return res;
        } catch {}
        await sleep(200);
    }
    throw new Error("bridge http 未就绪");
}

function openSse(url, onEvent) {
    return new Promise((resolve, reject) => {
        const req = get(url, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error(`SSE 状态码 ${res.statusCode}`));
                return;
            }
            let buffer = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
                buffer += chunk;
                let idx;
                while ((idx = buffer.indexOf("\n\n")) >= 0) {
                    const frame = buffer.slice(0, idx);
                    buffer = buffer.slice(idx + 2);
                    let event = "message";
                    const dataLines = [];
                    for (const line of frame.split("\n")) {
                        if (line.startsWith("event:")) event = line.slice(6).trim();
                        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
                    }
                    if (dataLines.length) onEvent(event, JSON.parse(dataLines.join("\n")));
                }
            });
            resolve(req);
        });
        req.on("error", reject);
    });
}

async function main() {
    const child = spawn(
        process.execPath,
        ["dist/index.js", "--port", String(PORT), "--token", TOKEN, "--canvas-origin", "http://127.0.0.1:3230"],
        { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
    });

    const pending = new Map();
    const lineReader = createInterface({ input: child.stdout });
    lineReader.on("line", (line) => {
        if (!line.trim()) return;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            return;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
        }
    });
    const rpc = (id, method, params) => {
        const promise = withTimeout(
            new Promise((resolve) => pending.set(id, resolve)),
            15000,
            method,
        );
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
        return promise;
    };
    const notify = (method, params) => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }) + "\n");
    };

    try {
        await waitHttpReady(`${BRIDGE}/config`);

        const config = await (await fetch(`${BRIDGE}/config`)).json();
        // /config 三档口径（Chief 02:2x 裁定）：
        // ① 无 Origin 无 token → 剥离 token 字段（堵本机脚本直读口令），但 ok/protocolVersion/url 保留（K1）
        // ② 白名单 Origin（有/无 token）→ 回 token（discoverAgentConfig 自动发现依赖，不可剥离）
        // ③ 无 Origin + 有效 token → 回 token（MCP client / 探针通路）
        assert(config.ok === true && config.protocolVersion === 6 && config.url === BRIDGE, "/config 契约（ok/protocolVersion/url）");
        assert(config.hasToken === false && config.token === undefined, "/config 无 Origin 无 token 剥离 token 字段（hasToken:false）");
        // 白名单 Origin 无 token → 回 token（自动发现链路）
        const canvasConfig = await (await fetch(`${BRIDGE}/config`, { headers: { Origin: "http://127.0.0.1:3230" } })).json();
        assert(canvasConfig.hasToken === true && canvasConfig.token === TOKEN, "/config 白名单 Origin 回 token（自动发现依赖）");
        // 无 Origin + 有效 token → 回 token（MCP client / 探针通路）
        const tokenedConfig = await (await fetch(`${BRIDGE}/config?token=${TOKEN}`)).json();
        assert(tokenedConfig.hasToken === true && tokenedConfig.token === TOKEN, "/config 无 Origin 带 token 回明文（MCP 通路）");

        // 安全断言：白名单外 Origin 必须 403，且不得回写 ACAO、不得吐 token
        const evilRes = await fetch(`${BRIDGE}/config`, { headers: { Origin: "https://evil.example" } });
        assert(evilRes.status === 403, `白名单外 Origin /config 返回 403（实际 ${evilRes.status}）`);
        assert(!evilRes.headers.get("access-control-allow-origin"), "403 响应不携带 Access-Control-Allow-Origin");
        const evilBody = await evilRes.json();
        assert(evilBody.token === undefined, "403 响应体不含 token");
        // Origin: null（sandbox iframe / 跨站表单）同样拒绝
        const nullRes = await fetch(`${BRIDGE}/config`, { headers: { Origin: "null" } });
        assert(nullRes.status === 403, `Origin: null 返回 403（实际 ${nullRes.status}）`);
        // 白名单内 Origin（canvas-origin 默认值）必须照常可用 —— 自动发现的回归保护
        const canvasRes = await fetch(`${BRIDGE}/config`, { headers: { Origin: "http://127.0.0.1:3230" } });
        assert(canvasRes.status === 200, `白名单 Origin /config 返回 200（实际 ${canvasRes.status}）`);
        assert(canvasRes.headers.get("access-control-allow-origin") === "http://127.0.0.1:3230", "白名单 Origin 回写 ACAO");

        // 安全断言：受保护路由缺 token 必须 401（旧版对无 token 的 POST 直通）
        const noAuth = await fetch(`${BRIDGE}/canvas/state`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hasCanvas: false }) });
        assert(noAuth.status === 401, `无 token POST /canvas/state 返回 401（实际 ${noAuth.status}）`);
        const noAuthTurn = await fetch(`${BRIDGE}/agent/codex/turn`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) });
        assert(noAuthTurn.status === 401, `无 token POST /agent/codex/turn 返回 401（实际 ${noAuthTurn.status}）`);
        const wrongToken = await fetch(`${BRIDGE}/agent/codex/models?token=WRONG`);
        assert(wrongToken.status === 401, `错误 token 返回 401（实际 ${wrongToken.status}）`);

        const models = await (await fetch(`${BRIDGE}/agent/codex/models?token=${TOKEN}`)).json();
        assert(models.ok === true && Array.isArray(models.data), "/agent/codex/models stub");

        const reset = await (await fetch(`${BRIDGE}/agent/codex/threads/reset?token=${TOKEN}`, { method: "POST" })).json();
        assert(reset.ok === true, "/agent/codex/threads/reset stub");

        const init = await rpc(1, "initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "smoke", version: "0.0.0" },
        });
        assert(init.result?.serverInfo?.name === "canvas-mcp-bridge", "MCP initialize 返回 serverInfo");
        notify("notifications/initialized");

        const tools = await rpc(2, "tools/list", {});
        assert(Array.isArray(tools.result?.tools) && tools.result.tools.length === 13, `tools/list 返回 13 个工具（实际 ${tools.result?.tools?.length}）`);

        const offline = await rpc(3, "tools/call", { name: "canvas_get_snapshot", arguments: {} });
        assert(
            offline.result?.isError === true && String(offline.result.content?.[0]?.text).includes("画布未连接"),
            "画布未连接时工具调用返回 isError 引导文案",
        );

        const sseEvents = [];
        const sseReq = await openSse(`${BRIDGE}/events?token=${TOKEN}&clientId=smoke-client`, (event, data) => sseEvents.push({ event, data }));
        await withTimeout(
            new Promise((resolve) => {
                const timer = setInterval(() => {
                    if (sseEvents.some((e) => e.event === "hello")) {
                        clearInterval(timer);
                        resolve();
                    }
                }, 50);
            }),
            5000,
            "hello 事件",
        );
        assert(sseEvents.some((e) => e.event === "hello" && e.data.protocolVersion === 6), "SSE hello 事件 protocolVersion=6");

        const callPromise = rpc(4, "tools/call", {
            name: "canvas_apply_ops",
            arguments: { ops: [{ type: "add_node", nodeType: "Text", title: "smoke" }] },
        });
        const toolCall = await withTimeout(
            new Promise((resolve) => {
                const timer = setInterval(() => {
                    const found = sseEvents.find((e) => e.event === "tool_call" && e.data.name === "canvas_apply_ops");
                    if (found) {
                        clearInterval(timer);
                        resolve(found.data);
                    }
                }, 50);
            }),
            5000,
            "SSE tool_call 事件",
        );
        assert(typeof toolCall.requestId === "string" && toolCall.requestId.length > 0, "tool_call 携带 requestId");

        const posted = await fetch(`${BRIDGE}/canvas/result?token=${TOKEN}&clientId=smoke-client`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ requestId: toolCall.requestId, result: { applied: 1 } }),
        });
        assert(posted.ok, "/canvas/result 返回 200");

        const callResp = await callPromise;
        assert(
            callResp.result?.isError !== true && String(callResp.result?.content?.[0]?.text) === JSON.stringify({ applied: 1 }),
            "tools/call 结果经 /canvas/result 关联回 MCP",
        );

        assert(stderr.includes("一键连接") && stderr.includes("agentUrl="), "启动横幅打印一键连接深链");

        console.log("\n全部冒烟断言通过 ✓");
        child.stdin.end();
        sseReq.destroy();
        child.kill();
        setTimeout(() => process.exit(0), 300);
    } catch (error) {
        console.error("\n冒烟失败:", error.message);
        console.error("---- bridge stderr ----\n" + stderr);
        child.kill();
        process.exit(1);
    }
}

main();
