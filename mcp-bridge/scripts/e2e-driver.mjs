import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer } from "node:http";

const BRIDGE_PORT = 17372;
const CONTROL_PORT = 17800;
const TOKEN = "e2e-canvas-token";
const CANVAS_ORIGIN = "http://127.0.0.1:3230";

const child = spawn(process.execPath, ["dist/index.js", "--port", String(BRIDGE_PORT), "--token", TOKEN, "--canvas-origin", CANVAS_ORIGIN], {
    stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", (d) => process.stderr.write("[bridge] " + d.toString()));
child.on("exit", (code) => {
    console.error("[driver] bridge exited:", code);
    process.exit(1);
});

const pending = new Map();
let nextId = 1;
createInterface({ input: child.stdout }).on("line", (line) => {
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

function rpc(method, params, timeoutMs) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`rpc timeout: ${method}`));
        }, timeoutMs);
        pending.set(id, (msg) => {
            clearTimeout(timer);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
    });
}

let initialized = false;
async function ensureInitialized() {
    if (initialized) return;
    const res = await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e-driver", version: "0.0.0" },
    }, 10000);
    console.error("[driver] initialized as", JSON.stringify(res.serverInfo));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    initialized = true;
}

createServer((req, res) => {
    const reply = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
        res.end(JSON.stringify(body));
    };
    if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
    }
    if (req.url === "/health") {
        return reply(200, { ok: true, childAlive: child.exitCode === null, initialized });
    }
    if (req.method === "POST" && req.url === "/call") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
            let body;
            try {
                body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
                return reply(400, { ok: false, error: "bad json" });
            }
            try {
                await ensureInitialized();
                const result = await rpc("tools/call", { name: body.name, arguments: body.arguments ?? {} }, body.timeoutMs ?? 90_000);
                reply(200, { ok: true, result });
            } catch (error) {
                reply(200, { ok: false, error: error.message });
            }
        });
        return;
    }
    reply(404, { ok: false, error: "not found" });
}).listen(CONTROL_PORT, "127.0.0.1", () => {
    console.error(`[driver] control http://127.0.0.1:${CONTROL_PORT} | bridge port ${BRIDGE_PORT} token ${TOKEN}`);
});
