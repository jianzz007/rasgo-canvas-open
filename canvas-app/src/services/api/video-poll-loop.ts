import axios from "axios";

/**
 * 视频任务轮询主循环（create 拿 id 之后的那段等待），从 video.ts 抽成零依赖纯模块以便单测。
 *
 * 核心容错（2026-10-25 事故落地）：轮询途中的「网络级」失败（没收到响应、CF/网关 5xx）
 * 不等于任务失败 —— 服务端任务还在跑，那只是一拍没问上。当天本地 H3 视频在服务端
 * 4 分 40 秒跑完并已落库，前端却因外网隧道单次 520 把节点判死成 error。
 * 所以 poll 抛 TransientPollError 时这里**连续计数**而不是立即放弃：中间任何一拍问上了就清零重数，
 * 连续失败到 TRANSIENT_POLL_FAILURE_LIMIT 才判死（本地轨 2.5s 一拍 ≈ 25 秒真断线）。
 */

export const TRANSIENT_POLL_FAILURE_LIMIT = 10;

/** 网络级失败标记：poll 抛它表示「这一拍没问上」而不是「任务死了」，由本循环连续计数。 */
export class TransientPollError extends Error {}

/**
 * 判「网络级抖动」：没收到 HTTP 响应（连接断/超时）或 5xx。4xx 不算 —— 404 = 服务端重启过、
 * 任务表（内存）里没这条了，401/403 = 会话失效，都是确定性失败，重试没有意义。
 * 取消要排除：abort 抛的 CanceledError 同样「无响应」，但那不是网络问题。
 */
export function isTransientPollFailure(error: unknown) {
    if (!axios.isAxiosError(error) || axios.isCancel(error)) return false;
    const status = error.response?.status;
    return status === undefined || status >= 500;
}

export type VideoPollState<T> = { status: "pending" } | { status: "completed"; result: T } | { status: "failed"; error: string };

export type VideoPollLoopOptions<T> = {
    poll: () => Promise<VideoPollState<T>>;
    delayMs: number;
    maxAttempts: number;
    /** 预算耗尽时的报错文案（含服务商名），由调用方按 provider 组好传入。 */
    timeoutMessage: string;
    signal?: AbortSignal;
    /** 等待一拍的实现（video.ts 里的 delay）；测试注入空实现即可瞬时跑完全部用例。 */
    delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** 供「判死时把最后一次的原话带出去」的默认等待；正常调用方都会传真的 delay。 */
const realDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runVideoPollLoop<T>(options: VideoPollLoopOptions<T>): Promise<T> {
    const { poll, delayMs, maxAttempts, timeoutMessage, signal } = options;
    const wait = options.delay || realDelay;
    let transientFailures = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        try {
            const state = await poll();
            transientFailures = 0;
            if (state.status === "completed") return state.result;
            if (state.status === "failed") throw new Error(state.error);
            if (attempt === maxAttempts - 1) throw new Error(timeoutMessage);
        } catch (error) {
            if (!(error instanceof TransientPollError)) throw error;
            transientFailures += 1;
            if (transientFailures >= TRANSIENT_POLL_FAILURE_LIMIT) {
                // 判死时把「是状态查询失败、不是生成失败」说清楚，别让 CF 的原话冒充生成结果
                throw new Error(`连续 ${TRANSIENT_POLL_FAILURE_LIMIT} 次查不到任务状态（网络不稳定）：${error.message}`);
            }
        }
        await wait(delayMs, signal);
    }
    throw new Error(timeoutMessage);
}
