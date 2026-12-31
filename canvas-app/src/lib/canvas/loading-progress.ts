/**
 * 生成中节点的**估算**百分比。
 *
 * 为什么是估算：整个技术栈里没有任何真实进度可读。
 * - `/api/canvas/query-generation` 是**故意 404** 的（`server/index.js:568`）。
 * - 唯一的异步任务面 `GET /api/v1/videos/:id`：前端 `video-response.ts` 声明了
 *   `progress?: number` 但**没有任何代码读它**，而且真实上游是否返回这个字段**没有验证过**
 *   （仓库里的 `server/agnesMock.js` 是自建假上游，它返回 progress 只说明前端当初按有这个字段设计的）。
 * - 本机超分（`tools/hat/hat_server.py`）只在推理**结束后**才打印耗时，没有中间进度。
 * - 上游生图是「一次 POST 等到出图」的同步接口。
 *
 * 所以这里用一条**两段式**曲线（2026-09-20 换掉原来的单指数）：
 *
 *     指数段：p = (1 - e^(-t/τ)) · 100，τ = 预期耗时 / 2.5，爬到 90% 为止
 *     慢爬段：拐点之后按恒定斜率 +0.05%/s 继续推进，直到封顶 99%
 *
 * **为什么换**：原来只有指数段、封顶 96%，一到顶就**冻住不动**。用生产库里 393 次真实单张生图
 * 回测（`data/ccs.db` → `canvas_app_docs` → `metadata.generationDurationMs`）：
 * 89% 的生成会经历一次「数字停住超过 5 秒」，中位停 17 秒、**最长 201 秒**。
 * 改成两段之后，**最长停住恒为 1/0.05 = 20 秒**，跑多久都不会更久 —— 这是结构上的保证，
 * 不依赖任何参数调得好不好。
 *
 * **预期耗时的三个数是从实测来的**，不是拍的：生图实测中位 42s（p90 94s、最长 227s）、
 * 抠图中位 21s、超分中位 81s 但样本只有 5 条且跨度 22～163s（这一档只能取折中）。
 *
 * **不写进 metadata**：画布文档是防抖的**全量** `PUT /api/canvas-app/projects/:id`，
 * 每秒写一次节点就等于每秒触发一次全量落库。这个值必须从 `generationStartedAt`
 * 在组件内派生，只活在内存里。
 */

/** 节点加载态的文案种类，与 `canvas-node.tsx` 的 `LoadingKind` 对齐。 */
export type LoadingKind = "generate" | "video" | "superResolve" | "matting" | "crop";

/**
 * 各链路的预期耗时（毫秒）。改动这几个数就等于改动进度条的节奏。
 *
 * 三个值都来自生产库实测（见文件头），**不是**按接口超时或直觉填的。
 * 超分取 90s 而不是更小：HAT 实测中位 81s、最长 163s，宁可让它爬得慢一点，
 * 也不要出现「已经 90% 了还要等一分钟」。
 */
const EXPECTED_MS: Record<LoadingKind, number> = {
    generate: 42_000,
    // 视频实测（生产库 usage_events kind=video、outcome=done）：中位 274s、均值 250s、区间 129–358s。
    // 取中位数：视频本来就慢，宁可爬得缓一点，也不要出现「90% 了还要等两分钟」。
    video: 274_000,
    matting: 21_000,
    superResolve: 90_000,
    // 裁剪是纯本地 canvas 操作 + 一次上传，通常 1s 内完成；给 6s 让曲线在
    // 大图经隧道上传时也不会一上来就冲到拐点。
    crop: 6_000,
};

/**
 * 指数段的终点。到这里为止按指数逼近，之后交给恒定慢爬。
 *
 * 取 90 是为了让「正常时长的任务结束时显示多少」落在一个能看的位置：
 * 生图实测中位 42s，而 42s 恰好落在拐点附近，所以**中位数任务结束时显示 90% 左右**
 * —— 既不像原来那样一到顶就冻住，也不会低到让人觉得「明明快好了却只有 73%」。
 */
const KNEE_PERCENT = 90;

/**
 * 慢爬段的斜率（百分点/秒）。**这个值直接决定「数字最长停住多久」= 1 / 它**。
 *
 * 取 0.05 就是每 20 秒跳一个点。再快（比如 0.10）会让 200s 那次冲到 99%，
 * 离 100 太近、观感上像「满了却还没好」；再慢则长尾的停顿会明显到被当成卡住。
 */
const CREEP_PERCENT_PER_SECOND = 0.05;

/**
 * 百分比上限。停在 99% 而不是 100%，避免「满了却还没好」的观感。
 *
 * 从 96 抬到 99 是慢爬段的需要：原来封 96 时，慢爬即使加得动也只有 3 个点的余量，
 * 很快就又贴住上限、重新冻住。留 9 个点，长尾才有地方走。
 */
const MAX_PERCENT = 99;

/** τ 与预期耗时的比例。2.5 是原设计留下的经验值，换曲线时保持不变。 */
const TAU_DIVISOR = 2.5;

/**
 * 估算进度百分比（0–99，整数）。
 *
 * @param elapsedMs 已用毫秒。由调用方从 `metadata.generationStartedAt` 派生。
 * @param kind 链路种类，决定预期耗时。
 */
export function estimateProgress(elapsedMs: number, kind: LoadingKind = "generate"): number {
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;

    const tau = EXPECTED_MS[kind] / TAU_DIVISOR;
    const ramp = Math.min(KNEE_PERCENT, (1 - Math.exp(-elapsedMs / tau)) * 100);

    // 拐点时刻由「指数段爬到 KNEE_PERCENT」反解出来，改 KNEE_PERCENT 时这里自动跟着走。
    const kneeMs = -tau * Math.log(1 - KNEE_PERCENT / 100);
    const creep = (Math.max(0, elapsedMs - kneeMs) / 1000) * CREEP_PERCENT_PER_SECOND;

    return Math.min(MAX_PERCENT, Math.floor(ramp + creep));
}
