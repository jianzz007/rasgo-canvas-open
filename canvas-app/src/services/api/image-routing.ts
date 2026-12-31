/**
 * 「画布页的直连渠道要不要改由本机服务端出站」的判据。
 *
 * 单独成模块（不写在 image.ts 里）只为了一件事：这条判据必须能在 node 下直接跑用例 ——
 * `image.ts` 顶层会拉起 store / axios / i18n，那些都有浏览器依赖，测不动。
 */

/** 直连渠道改走服务端出站时，参考图总体积的预算（上游对多图总体积有硬限制，实测常见 40MB）。 */
export const PROXY_REFERENCE_BUDGET_BYTES = 30 * 1024 * 1024;

/**
 * 画布页（带 `persistCanvasId`）+ 浏览器直连的 http(s) openai 兼容渠道 ⇒ 交给本机服务端出站。
 *
 * 为什么这么切：浏览器直连上游时，服务端不参与出图，图字节只能事后再发一趟
 * `POST /api/media-content` 让服务端代取 —— 那一跳是纯增量失败面（2026-09-27 起
 * 三次「图已生成、字节没取回」全挂在它上面），失败时出图那笔账已经结了、图却拿不回来。
 * 改走服务端出站后，出图与落盘在同一次调用里完成，那一跳整个消失。
 *
 * 刻意**不**覆盖的几类：
 * - 内置网关轨（baseUrl 以 `/api` 开头）—— 请求本来就打回本机服务端，没有这一跳；
 * - 本地 ComfyUI、模型插件脚本、gemini 协议 —— 各自的端点形状不是 `/v1/images/generations`；
 * - 不带 `persistCanvasId` 的调用（生图工作台、MCP 桥、Agent）—— 服务端无从落盘，
 *   改了只会多绕一跳，保持原样。
 */
export function shouldRouteCanvasThroughServer(config: { baseUrl: string; apiFormat?: string }, persistCanvasId?: string): boolean {
    if (!persistCanvasId) return false;
    const baseUrl = (config.baseUrl || "").trim();
    if (/^\/api(\/|$)/i.test(baseUrl)) return false;
    if (!/^https?:\/\//i.test(baseUrl)) return false;
    if (config.apiFormat && config.apiFormat !== "openai") return false;
    return true;
}

/**
 * 带蒙版的局部修改 + 直连 http(s) OpenAI 兼容渠道 ⇒ 即使不在画布页（如首页「智能工具」无 persistCanvasId），
 * 也必须收口到本机服务端代理（`runProxyImageEdits`）：只有服务端才具备「红色标注引导图 + 指令前缀 +
 * applyMaskComposite 区域外逐像素锁死等于原图」兜底，浏览器直发上游会丢失全部兜底导致不认原生 mask 的渠道失效。
 */
export function shouldRouteMaskEditThroughServer(config: { baseUrl: string; apiFormat?: string }, hasMask: boolean): boolean {
    if (!hasMask) return false;
    const baseUrl = (config.baseUrl || "").trim();
    if (/^\/api(\/|$)/i.test(baseUrl)) return false;
    if (!/^https?:\/\//i.test(baseUrl)) return false;
    if (config.apiFormat && config.apiFormat !== "openai") return false;
    return true;
}

/**
 * 内部渠道（内置网关 / 本地 ComfyUI）的 baseUrl 是相对路径 `/api`，不是真实上游地址。
 * 这些渠道的请求本来就打回本机服务端，**绝不能**把 baseUrl 发去 `/api/v1/proxy/*`
 * —— 服务端会回 400「baseUrl 仅支持 http(s) 地址」（2026-10-31 画布节点真实踩到：
 * useProxy 分支没有这条豁免，文生图被原样 400）。
 */
export function isInternalApiBaseUrl(baseUrl: string | undefined): boolean {
    return /^\/api(\/|$)/i.test((baseUrl || "").trim());
}

/**
 * baseUrl 能不能拿去出站（直连上游或经 proxy 路由）。空值与内部渠道放行（各有既有归宿），
 * 唯独拦「漏了协议前缀」的地址：形如 `ai.example.com` 在浏览器里会被拼成相对路径
 * （404 HTML），进 proxy 路由则被 400 —— 都只剩一句没头没尾的报错。
 * 判据单独成函数放本文件，与上面两条一样能在 node 下直接跑用例。
 */
export function isDispatchableUpstreamBaseUrl(baseUrl: string | undefined): boolean {
    const value = (baseUrl || "").trim();
    if (!value || isInternalApiBaseUrl(value)) return true;
    return /^https?:\/\//i.test(value);
}

/**
 * 参考图能不能只传 storageKey（让服务端读盘、浏览器一个字节都不传）。
 *
 * 服务端读的是**原始字节**，而浏览器直连时发的是「归一化重编码后」的字节 —— 两者对上游不是同一张图，
 * 所以只有「原始总体积本来就在预算内」时才这么发（此时原始字节不会比归一化后的更差，只会更保真）。
 * 一旦超预算，必须退回已降质的 data URL，否则上游直接 400，整批图白生成。
 */
export function canSendStorageKeyRefs(references: Array<{ storageKey?: string }>, rawBytes: number[], budgetBytes: number = PROXY_REFERENCE_BUDGET_BYTES): boolean {
    if (!references.length) return false;
    if (!references.every((image) => Boolean(image.storageKey))) return false;
    const total = rawBytes.reduce((sum, bytes) => sum + (Number(bytes) || 0), 0);
    return total <= budgetBytes;
}

/**
 * 抠图请求能否只发「本站文件地址」而不发整张图的 base64（2026-11-11）。
 *
 * 为什么必须做：抠图过去恒把整图转 data URL 塞进请求体 —— 一张 2048x2732 的 12.9MB 原图会变成
 * 17.2MB 的 base64，经 Cloudflare 隧道上行（实测 25–37KB/s）要 **8–11 分钟**才能传完，浏览器连接
 * 在此之前就断了（axios 收到无 response 的 ERR_NETWORK，被误译成「跨域拦截」）。
 * 服务端 `matting.js` 的 resolveImageInput 本来就支持 `/api/fs/raw/<id>` 本地读盘，前端却从没用过 ——
 * 与生图链路 2026-09「参考图 1.7MB 经隧道 88 秒 → 改传 storageKey 后归零」是同一个坑。
 *
 * 判据单独成函数放本文件（而不是 matting.ts）：那边顶层拉 axios/i18n，node 下跑不了用例。
 */
export function canSendServerImageRef(url: string | undefined): boolean {
    const value = (url || "").trim();
    if (!value) return false;
    // 已落库资产：节点 metadata.content 就是 `/api/fs/raw/<nodeId>`。
    return /^\/api\/fs\/raw\/[\w-]+$/.test(value);
}
