/**
 * 生图链路专用错误类型与包装规则。
 *
 * 单独成模块（不放在 image.ts 里）只为了一件事：这条不变量必须能在 node 下直接跑用例。
 * `image.ts` 顶层会拉起 store / axios / i18n，那些都有浏览器依赖，测不动。
 */

/**
 * 「图已经在渠道那边生成好了、字节却没能取回来」时抛这个错，带上上游图片直链。
 *
 * 带上它的唯一理由是让调用方能把直链存进节点：出图那笔账已经结了，而这一跳失败多半是瞬时的，
 * 重试时按原链再取一次就行，不必再花一次出图钱（见 `recoverGeneratedImage`）。
 */
export class ImageDownloadError extends Error {
    readonly imageUrl: string;

    constructor(message: string, imageUrl: string) {
        super(message);
        this.name = "ImageDownloadError";
        this.imageUrl = imageUrl;
    }
}

/**
 * 把请求侧的失败包成可读的 Error —— 但 `ImageDownloadError` 必须**原样返回**。
 *
 * ⚠️ 这条不是风格问题：包成普通 Error 会把类型抹掉，调用方（`project.tsx` 的失败分支）的
 * `error instanceof ImageDownloadError` 就恒为 false，节点存不下 `pendingImageUrl`，
 * 用户点「重试」等于**重新出图、再结一次账**。2026-09-21 起直连渠道优先要图片 URL，
 * 这一跳变成必经路径，实测 1272 个生成节点里 0 个存下过原链 —— 就是被各处
 * `throw new Error(readAxiosError(...))` 包掉造成的。新增加错误包装的 catch 一律走本函数。
 */
export function wrapRequestError(error: unknown, describe: () => string): Error {
    if (error instanceof ImageDownloadError) return error;
    return new Error(describe());
}

/** 本机 `/api/media-content` 在**成功与失败**时都会带的标记头。 */
const LOCAL_SERVER_HEADER = "x-media-origin";

/**
 * 读一次「代取字节」失败的结构化原因。
 *
 * 输入是已经解好的响应（状态码 / 响应体 / 响应头），故意不依赖 axios —— 这样在 node 下能直接跑用例。
 * 响应体只认**我们自己服务端**约定的字段（`{ ok:false, error, stage, upstreamStatus, mediaError }`），
 * 上游渠道的错误格式不归这里管。
 */
export type MediaFailure = {
    /** 给人看的一句话（服务端给的原文，或兜底文案）。 */
    reason: string;
    /** 分锅：`upstream` 渠道图床自己答的 / `outbound` 本机没拿到响应 / `local` 本机处理出错。 */
    stage: string;
    /** 直链本身已经无效（4xx）—— 再取一次也不会变好，调用方不该再烧一趟预算。 */
    linkDead: boolean;
    /** 这个 5xx 不是本机服务端答的，而是中间的隧道 / Cloudflare 边缘。 */
    edgeAnswered: boolean;
};

export function mediaFailureOf(input: { status?: number; body?: unknown; headers?: Record<string, unknown>; fallbackReason?: string }): MediaFailure {
    type MediaErrorBody = { ok?: boolean; error?: string; stage?: string; mediaError?: boolean; upstreamStatus?: number };
    let payload: MediaErrorBody | null = null;
    const body = input.body;
    if (typeof body === "string" && body.trim()) {
        try {
            payload = JSON.parse(body) as MediaErrorBody;
        } catch {
            payload = null;
        }
    } else if (body && typeof body === "object") {
        payload = body as MediaErrorBody;
    }
    const headerNames = Object.keys(input.headers || {}).map((key) => key.toLowerCase());
    // 有状态码、是 5xx、却没有本机的标记头 ⇒ 本机根本没答上话，是中间那一层（隧道/边缘）给的错误页。
    const edgeAnswered = !headerNames.includes(LOCAL_SERVER_HEADER) && (input.status || 0) >= 500;
    const upstreamStatus = Number(payload?.upstreamStatus) || 0;
    const stage = edgeAnswered ? "edge" : String(payload?.stage || (payload?.mediaError ? "local" : "unknown"));
    const linkDead = stage === "upstream" && upstreamStatus >= 400 && upstreamStatus < 500;
    const given = typeof payload?.error === "string" && payload.error.trim() ? payload.error.trim() : "";
    // reason 会进结果卡/提示：商业化口径下不得含「隧道 / Cloudflare / 边缘 / 本机服务端」
    // 这类内部词。边缘那一层没答上话时给中性文案；技术归因仍由 stage/edgeAnswered 字段带走。
    const reason = edgeAnswered && !given ? "服务暂时不可用，请稍后重试或换个模型" : given || input.fallbackReason || "生成失败，请稍后重试";
    return { reason, stage, linkDead, edgeAnswered };
}
