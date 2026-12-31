/**
 * 失败文案的最后一层兜底：节点上存着的 `errorDetails` 未必都是中性话术。
 *
 * 为什么要单独一道：节点里的错误串是**当时那次请求**写进去的，会一直留在画布文档里。
 * 服务端与请求层后来改成了中性文案（见 server/upstreamFailure.js、services/api/image.ts），
 * 但历史节点、以及绕过那几层的旧路径，仍可能带着 undici/axios 的原始技术串，
 * 画布上就会直接显示「terminated（UND_ERR_SOCKET other side closed），通常是上游中转站…」。
 *
 * 商业化口径（2026-12-03 用户定）：用户可见处不得出现上游 / 中转站 / 渠道 / 源站 /
 * Cloudflare / API Key / Base URL / HTTP 状态码 / 各种连接层错误码。所以渲染前统一过一遍：
 * 命中禁词就换成按处境归类的中性文案，**没命中就原样保留**（我方业务错误一字不改，
 * 例如「积分不足：本次需要 6 分，当前可用 2 分」）。
 *
 * 返回 i18n key 而不是成品文案：调用方在组件里 t()，中英两套都跟着走；同时这个模块
 * 不 import i18n，能在 node 下直接跑用例。
 */

/** 用户可见处的禁词（内部词、技术串、连接层错误码）。 */
const FORBIDDEN = [
    "上游",
    "中转站",
    "渠道",
    "源站",
    "线路 ",
    "Cloudflare",
    "cloudflare",
    "API Key",
    "api_key",
    "Base URL",
    "baseUrl",
    "base_url",
    "UND_ERR",
    "ECONNRESET",
    "ECONNREFUSED",
    "ECONNABORTED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "socket hang up",
    "other side closed",
    "terminated",
    "fetch failed",
    "getaddrinfo",
    "ERR_NETWORK",
    "ERR_BAD_RESPONSE",
    "tunnel",
    "隧道",
];

/** 超时族：可能已经出图并扣了费，处置建议与「服务不可用」不同。 */
const TIMEOUT = /超时|timeout|timed out|\b52[24]\b|aborted due to timeout|TimeoutError/i;

/** 连接中断族：链路没通，重试即可。 */
const CONNECTION = /terminated|socket hang up|other side closed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR|fetch failed|network error|网络连接|连接中断|连接失败/i;

/** 文案是否含用户不该看到的内部信息。 */
export function hasInternalDetail(text: unknown): boolean {
    const s = String(text ?? "");
    if (!s) return false;
    if (FORBIDDEN.some((word) => s.includes(word))) return true;
    // 裸 HTTP 状态码（「HTTP 502」「状态码 524」）也是内部信息；只认带前缀的写法，
    // 避免把「需要 6 分，当前可用 2 分」这类数字当状态码误伤。
    return /(HTTP|http|状态码)\s*\d{3}/.test(s);
}

/**
 * 失败详情 → 该显示哪一句（i18n key）。
 *
 * @param text 节点上存的原始错误串
 * @returns null 表示不含内部信息、调用方照原样显示；否则返回 apiErrors 下的中性文案 key
 */
export function failureMessageKey(text: unknown): string | null {
    const s = String(text ?? "");
    if (!s.trim()) return null;
    if (!hasInternalDetail(s)) return null;
    if (TIMEOUT.test(s)) return "apiErrors.imageTaskTimeout";
    if (CONNECTION.test(s)) return "apiErrors.connectionInterrupted";
    return "apiErrors.httpFailed";
}
