/**
 * 「提交 → 轮询」里**能在 node 下跑用例**的那半部分（拆出理由与 `image-routing.ts` 同一条：
 * `image.ts` 顶层会拉起 store / axios / i18n，那些有浏览器依赖，测不动）。
 *
 * 这里只放判据与编解码，HTTP 往返留在 `image.ts` —— 它要用文件私有的 `parseImagePayload`
 * 与 `finalizeImageResults`，为拆文件把它们导出反而扩大内部面。
 */

/** 提交这一趟本来就该是毫秒级，给 30 秒已经是极端余量。 */
export const IMAGE_TASK_SUBMIT_TIMEOUT_MS = 30_000;
/** 服务端没回 `pollIntervalMs` 时的默认轮询间隔（与超分那条链一致）。 */
export const IMAGE_TASK_POLL_INTERVAL_MS = 3000;
/** 单次轮询请求的超时（隧道下行慢，30s 给足）。 */
export const IMAGE_TASK_POLL_REQUEST_TIMEOUT_MS = 30_000;
/**
 * 前端等结果的总预算。**与服务端任务表的 13 分钟看门狗一字对齐**（`server/generationJobs.js`
 * 的 `GENERATION_JOB_MAX_MS`）：这边先松手，那边就把任务判死了，等更久没有意义。
 */
export const IMAGE_TASK_MAX_WAIT_MS = 13 * 60 * 1000;
/**
 * 连续多少次轮询失败就放弃（网络一直不通时不该无限重试下去）。
 *
 * 取 10 拍 ≈ 30 秒：经公网隧道轮询本身就会偶发丢包，5 拍（≈15 秒）在隧道抖一下时
 * 会把**服务端仍在正常出图**的任务判死（2026-12-03 用户报「连接中断」即此形态：
 * 同批同参的另一张 50 秒成功，说明上游没挂）。真要一直不通，总超时那条线仍在兜底。
 */
export const IMAGE_TASK_MAX_CONSECUTIVE_POLL_ERRORS = 10;

/**
 * 「服务端不认 `/async`」的判据 ⇒ 调用方**退回同步路径**。
 *
 * 唯一会命中的场景是「新 bundle 撞上回滚后的老服务端」（`/async` 路由与前端是同一次部署物，
 * 不做能力协商）。405/501 一并认：那是「这个端点/方法不存在」的另一种说法，处置相同。
 * ⚠️ 只认这三种，别顺手把 401/500 也算进来 —— 那两种是真错，退回同步只会把同一个错再撞一遍。
 */
export function isTaskEndpointMissing(status: number) {
    return status === 404 || status === 405 || status === 501;
}

/**
 * 这一拍轮询失败该「跳过继续」还是「判死」。
 *
 * - 用户/页面主动取消（aborted）⇒ 判死，必须把取消传下去；
 * - 404 ⇒ 判死。任务表只在内存，404 就是「服务重启过，任务已丢失」，多问几次也不会变回来；
 * - 其它 4xx ⇒ 判死（越权、参数不对这类重试无益）；
 * - 5xx / 网络层失败 / 超时 ⇒ 跳过这一拍。经隧道时轮询本身偶发失败是常态，
 *   一次抖动不该把已经在服务端跑完的图判掉（超分那条链踩过，教训抄在这里）。
 */
export function shouldToleratePollFailure(error: { aborted?: boolean; status?: number }): boolean {
    if (error.aborted) return false;
    if (error.status === 404) return false;
    if (typeof error.status === "number" && error.status >= 400 && error.status < 500) return false;
    return true;
}

/** 轮询响应 → 下一步动作。非 2xx 与「200 但没有 status」都按失败处理（形状不对就别硬猜）。 */
export function readTaskPollAction(input: { status: number; body?: { status?: string; error?: string | { message?: string }; data?: unknown[] } | null }): "running" | "done" | "failed" | "canceled" {
    if (input.status < 200 || input.status >= 300) return "failed";
    const status = input.body?.status;
    if (status === "running") return "running";
    if (status === "done") return "done";
    if (status === "canceled") return "canceled";
    return "failed";
}

/**
 * 失败响应里给用户看的那句话。
 *
 * ⚠️ 服务端在**两个层**给错误、形状不一样，这里必须都认：任务表里是
 * `{ status: "error", error: "上游响应超时…" }`（字符串），而鉴权/路由层是
 * `{ error: { message: "任务不存在或已过期…" } }`（对象）。只认一种的话，
 * 用户看到的就只剩笼统的「请求失败」，本次改造最想消灭的正是那种文案。
 *
 * `upstreamFallback` 是「上游内部报错」的中性文案：任务体或错误对象带 `upstreamError`
 * 时用它替换原文（原文由调用方进 console 排查），不带标记的我方业务错误原样透出。
 * 默认值刻意不含「上游 / 渠道」这类内部词 —— 商业化后这些词不能让终端用户看到。
 */
export function readTaskFailureMessage(
    body?: { status?: string; error?: string | { message?: string; upstreamError?: boolean }; upstreamError?: boolean } | null,
    fallback = "生成失败，请稍后重试",
    upstreamFallback = "服务暂时不可用，请稍后重试或换个模型",
) {
    const upstream = body?.upstreamError === true || (typeof body?.error === "object" && body.error?.upstreamError === true);
    const error = body?.error;
    let message: string | undefined;
    if (typeof error === "string" && error.trim()) message = error.trim();
    else if (error && typeof error === "object" && typeof error.message === "string" && error.message.trim()) message = error.message.trim();
    if (!message) return fallback;
    return upstream ? upstreamFallback : message;
}

/**
 * 这一趟出图该不该走「提交 → 轮询」。
 *
 * 覆盖两条轨，且**只在画布页**（带 `persistCanvasId`）生效：
 * - 直连 http(s) 渠道 → `POST /api/v1/proxy/images/...`（阶段一 C 收口那条）；
 * - 内置网关轨（baseUrl=`/api`）→ `POST /api/v1/images/...`（二期）。
 *   这条是**关键**：成员浏览器里没有上游 key，只能走网关，只接 proxy 那条等于没接到人。
 *
 * 刻意不覆盖：不带 `persistCanvasId` 的调用（生图工作台 / MCP 桥 / Agent 直发）——
 * 服务端无从落盘，任务表里就会长期挂着 base64 结果，改了只会更糟。
 * ⚠️ 本地 ComfyUI 的 baseUrl 也是 `/api`，但它命中不了这条：两个调用点都在本函数之前
 * 就 `return requestLocalComfyImages(...)` 走掉了（`image.ts` 的 1412 / 1533）。
 */
export function shouldUseImageTask(config: { baseUrl: string; apiFormat?: string }, persistCanvasId?: string): boolean {
    if (!persistCanvasId) return false;
    const baseUrl = (config.baseUrl || "").trim();
    const isGateway = /^\/api(\/|$)/i.test(baseUrl);
    const isDirectHttp = /^https?:\/\//i.test(baseUrl);
    if (!isGateway && !isDirectHttp) return false;
    if (config.apiFormat && config.apiFormat !== "openai") return false;
    return true;
}

/** 节点 id → taskId 的映射（D4：只存本机，**不进画布文档**）。 */
export type NodeTaskMap = Record<string, string>;

/**
 * 存储键按 projectId 分区。
 * ⚠️ 有意**不带用户 id 后缀**：这条映射是「这台机器这个浏览器」的临时句柄，
 * 换账号后画布都不是自己的了，留着别人的 taskId 只会去查询到越权 404。
 */
export const IMAGE_TASK_STORAGE_PREFIX = "canvas-image-tasks::";

export function imageTaskStorageKey(projectId: string) {
    return `${IMAGE_TASK_STORAGE_PREFIX}${projectId}`;
}

/** 解码：坏 JSON、数组、非字符串值一律当空表（宁可丢任务句柄，不能抛错挡住画布载入）。 */
export function decodeTaskMap(raw: string | null | undefined): NodeTaskMap {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const entries = Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === "string" && Boolean(value)) as Array<[string, string]>;
        return Object.fromEntries(entries);
    } catch {
        return {};
    }
}

export function encodeTaskMap(map: NodeTaskMap): string {
    return JSON.stringify(map);
}

/**
 * 剪掉「画布上已经不存在的节点」的条目。
 * 不做 TTL：节点还在但任务 404 了，下一次轮询自然会把它清掉并如实报错，
 * 加一份时间戳只会让这份映射变成第二套需要维护的任务状态。
 */
export function pruneTaskMap(map: NodeTaskMap, aliveNodeIds: Set<string>): NodeTaskMap {
    const kept: NodeTaskMap = {};
    for (const [nodeId, taskId] of Object.entries(map)) {
        if (aliveNodeIds.has(nodeId)) kept[nodeId] = taskId;
    }
    return kept;
}

type TaskStorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * 读本机映射。
 *
 * 存储不可用（node 用例环境、浏览器隐私模式抛错）时一律回空表 —— 那等于「没有可续跑的任务」，
 * 行为退回改造前，比抛错挡住画布载入好。
 */
export function readNodeTaskMap(projectId: string, storage: TaskStorageLike | undefined = globalThis.localStorage): NodeTaskMap {
    if (!projectId || !storage) return {};
    try {
        return decodeTaskMap(storage.getItem(imageTaskStorageKey(projectId)));
    } catch {
        return {};
    }
}

/**
 * 记下「这个节点正在等这个任务」。
 *
 * ⚠️ 有意**不在成功/失败时清除**，只在载入时按「节点还在不在」剪枝：
 * 清除要判断「存的是不是本次的 taskId」，而同节点重试时旧请求的收尾是异步的，
 * 很容易把新提交的 taskId 一起清掉（反而丢续跑）。留着的路径是无害的 ——
 * 续跑只挑 `status=loading` 的节点，图落成的节点不会再被认领。
 */
export function rememberNodeTask(projectId: string, nodeId: string, taskId: string, storage: TaskStorageLike | undefined = globalThis.localStorage): void {
    if (!projectId || !nodeId || !taskId || !storage) return;
    try {
        const key = imageTaskStorageKey(projectId);
        const map = decodeTaskMap(storage.getItem(key));
        map[nodeId] = taskId;
        storage.setItem(key, encodeTaskMap(map));
    } catch {
        /* 存不下就不能续跑，不影响本次生成 */
    }
}

/** 载入画布时调用：写入剪枝后的映射（顺带把整表清干净，防长期增长）。 */
export function pruneNodeTaskMap(projectId: string, aliveNodeIds: Set<string>, storage: TaskStorageLike | undefined = globalThis.localStorage): void {
    if (!projectId || !storage) return;
    try {
        const key = imageTaskStorageKey(projectId);
        const map = decodeTaskMap(storage.getItem(key));
        const kept = pruneTaskMap(map, aliveNodeIds);
        if (Object.keys(kept).length === Object.keys(map).length) return;
        storage.setItem(key, encodeTaskMap(kept));
    } catch {
        /* 同上 */
    }
}
