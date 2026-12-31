import { networkInterfaces } from "node:os";

/**
 * Origin 白名单策略。
 *
 * 背景：桥（默认 127.0.0.1:17372）是本地 HTTP 服务，画布页（默认 127.0.0.1:3230）与它
 * **端口不同 = 跨源**，所以浏览器一定会带 Origin 头。此前 `applyCors()` 把任意 Origin
 * 原样反射进 `Access-Control-Allow-Origin`，等于对全网放开：任意恶意网页都能 fetch
 * `/config` 读到明文 token，进而 POST `/mcp/call` 接管画布。
 *
 * 本模块只做纯判定，不碰 socket：给定 Origin 头返回 allow / none / deny，
 * 由 `http-server.ts` 决定响应头与状态码。
 */

export type OriginVerdict =
    /** Origin 命中白名单：可回写 ACAO。 */
    | "allow"
    /** 没有 Origin 头：非浏览器客户端（curl / node / MCP client / launcher 探活），放行。 */
    | "none"
    /** Origin 存在但不可信（含字面量 `null`）：必须拒绝。 */
    | "deny";

/** 回环主机名。`localhost` 与 `127.0.0.1` 是两个不同的源字符串，都要收。 */
const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "[::1]"];

/**
 * 归一化成 `URL.origin`（小写主机、去掉默认端口、IPv6 保留方括号）。
 * 非 http(s) 或无法解析返回 null —— 调用方一律当不可信处理。
 */
export function normalizeOrigin(raw: string): string | null {
    try {
        const url = new URL(raw.trim());
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        return url.origin;
    } catch {
        return null;
    }
}

/**
 * 本机所有非内部 IPv4。
 * 覆盖「本机用局域网地址打开画布页」这个真实场景（如 http://192.168.1.225:3230）。
 * 攻击者不在本机，其 IP 不会出现在这个集合里。
 */
export function localIpv4Addresses(): string[] {
    const addresses: string[] = [];
    for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
            if (entry.internal) continue;
            // Node 18+ 的 family 是字符串 "IPv4"；旧类型定义里可能是数字 4，两种都认。
            const isIpv4 = entry.family === "IPv4" || (entry.family as unknown as number) === 4;
            if (isIpv4) addresses.push(entry.address);
        }
    }
    return addresses;
}

/**
 * 构建允许来源集合。
 *
 * @param canvasOrigin `--canvas-origin`，画布页的源（默认 http://127.0.0.1:3230）
 * @param extra        额外显式允许的源（`--allow-origin`，可重复）
 */
export function buildAllowedOrigins(canvasOrigin: string, extra: string[] = []): Set<string> {
    const allowed = new Set<string>();
    const add = (value: string): void => {
        const normalized = normalizeOrigin(value);
        if (normalized) allowed.add(normalized);
    };

    add(canvasOrigin);

    // 同一协议 + 同一端口，把所有本机可达主机名都纳入：画布页可能从 127.0.0.1、
    // localhost、[::1] 或任一局域网 IP 打开，这些是四个不同的源字符串。
    const base = normalizeOrigin(canvasOrigin);
    if (base) {
        const { protocol, port } = new URL(base);
        for (const host of [...LOOPBACK_HOSTNAMES, ...localIpv4Addresses()]) {
            add(`${protocol}//${host}${port ? `:${port}` : ""}`);
        }
    }

    for (const value of extra) add(value);
    return allowed;
}

/**
 * 判定请求 Origin。
 *
 * - 无 Origin（含空串）→ `none`（放行，不回 ACAO）
 * - 字面量 `null` → `deny`（sandbox iframe / 跨站表单会发这个，是可疑信号）
 * - 归一化后命中集合 → `allow`
 * - 其余（含非 http(s) 协议、畸形值）→ `deny`
 */
export function evaluateOrigin(rawOrigin: string | string[] | undefined, allowed: ReadonlySet<string>): OriginVerdict {
    const raw = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    if (raw === undefined || raw.trim() === "") return "none";
    if (raw.trim().toLowerCase() === "null") return "deny";
    const normalized = normalizeOrigin(raw);
    if (!normalized) return "deny";
    return allowed.has(normalized) ? "allow" : "deny";
}
