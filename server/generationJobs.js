'use strict'
/**
 * 生图 / 改图的后台任务表（2026-10-11）。
 *
 * 治的是两件事：
 *   ① **刷新不再丢任务**。画布页生图以前是一条 40–120 秒的长连接，浏览器一走 → `res` close →
 *      服务端 `abortUpstreamOnClientClose` 掐掉上游（那条是刻意的：中转站出图才结算，不掐就等于
 *      「点了停止还照样扣钱」）。所以今天刷新的后果是「图真没了、钱没扣」。任务化后提交毫秒级
 *      返回，出站挂在任务自己的 controller 上，与任何一条 HTTP 连接无关。
 *   ② **隧道 120 秒静默上限不再参与生图成败**（心跳只是不报错，不缩短等待，见 httpHeartbeat.js）。
 *
 * 形状照 `upscale.js` 的 `upscaleJobs`，但**三处故意不同**，别照抄回去：
 *   1. **取走不删**（`done`/`error` 留到 TTL 才清）。超分那边取完即删是因为它结果里挂着大 base64；
 *      这里的结果只有 `serverPersisted` 那几百字节引用（阶段一 C 收口之后才成立），常驻到 TTL
 *      没有内存负担，而刷新、多标签页、重复轮询都必须能再读到同一份结果。
 *   2. **owner 校验**。`videoTasks` / `upscaleJobs` / `comfyVideo` 三个先例**都没有**归属校验，
 *      taskId 虽是截断的 UUID 仍属可猜字符串 —— 不查就是任何登录用户拿到别人的 id 就能读到图。
 *      越权与不存在**回同一个 404 文案**，不给出「id 存在但不是你的」这种探测信号。
 *   3. **有显式取消端点**，取消真的掐上游（保持 Z1 既定语义：掐了就不扣钱），且取消是终态 ——
 *      晚到的上游结果不会把节点从「已取消」又刷成成功。
 *
 * ⚠️ 只在内存、不落盘（用户 2026-10-11 拍板）。代价要说全：AGENTS §1.3 那条**崩溃自愈重启循环**
 * 也会在约 3 秒后用新代码把服务拉起来，那一刻任务表是空的。前端轮询拿到 404 就报
 * 「服务可能重启过，请重新生成」，不静默重试。
 */
const { randomUUID } = require('crypto')

// 使用统计（2026-11-14）：settle 收口里记 usage_events。惰性无环——usageStats 不反向依赖本模块。
const usageStats = require('./usageStats.js')

/** 结果保留时长：够一次刷新 + 一次切回来取图，又不至于让引用长期占着。 */
const GENERATION_JOB_TTL_MS = 30 * 60 * 1000
/** 兜底看门狗：在 12 分钟出站超时之外再留 1 分钟落盘时间；到点直接判死，防任务永远 running。 */
const GENERATION_JOB_MAX_MS = 13 * 60 * 1000
/** 表容量上限：到顶先清已完成的（与视频任务表 finished-first 淘汰同一取向）。 */
const GENERATION_JOB_MAX = 500
const NOT_FOUND_MESSAGE = '任务不存在或已过期（服务可能重启过，请重新生成）'

const jobs = new Map()

/** 惰性清理（不挂 setInterval：本机服务常年空转时没必要为它留一个定时器）。 */
function sweepGenerationJobs() {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (job.status === 'running') {
      if (now - job.startedAt > GENERATION_JOB_MAX_MS * 2) jobs.delete(id)
      continue
    }
    if (now - job.finishedAt > GENERATION_JOB_TTL_MS) jobs.delete(id)
  }
  if (jobs.size <= GENERATION_JOB_MAX) return
  const finished = [...jobs.values()].filter((job) => job.status !== 'running').sort((a, b) => a.finishedAt - b.finishedAt)
  for (const job of finished) {
    if (jobs.size <= GENERATION_JOB_MAX) break
    jobs.delete(job.id)
  }
}

/**
 * 提交一个后台生成任务。
 * @param user 会话用户（归属校验用；缺 id 直接拒，避免造出谁都读不到的任务）
 * @param run 干活函数，收到 signal 后返回结果对象（出站 + 落盘都在里面），失败抛错。**不做 HTTP 回包**
 * @param timeoutMs 单次出站的上游超时（同步路由用的是 IMAGE_PROXY_TIMEOUT_MS，这里对齐）
 * @param options.onSettled 终态回调 (status) => void，status 为 'done' | 'error' | 'canceled'。
 *   积分系统用它做结算/退款（2026-11-13）：**三条终态路径（成功/失败/取消/超时）都必须经过它**，
 *   否则「取消不退钱」这类问题会漏。刻意放在 settle 内部而不是各调用点 —— 调用点有四五个
 *   （正常完成、上游超时、看门狗、取消、迟到结果），分散挂必然漏。
 * @param options.meta 使用统计的事件描述（2026-11-14）：{ kind, detail?, model?, channel?, quantity? }。
 *   传了就在终态时记一条 usage_events（成败都记，失败率是渠道健康度观测点）。
 */
function submitGenerationJob(user, run, timeoutMs, options = {}) {
  if (!user || !user.id) throw new Error('缺少会话用户，无法登记生成任务')
  const id = randomUUID().replace(/-/g, '').slice(0, 24)
  const controller = new AbortController()
  const job = { id, ownerId: user.id, status: 'running', startedAt: Date.now(), finishedAt: 0, payload: null, error: '', controller, onSettled: typeof options.onSettled === 'function' ? options.onSettled : null, meta: options.meta || null }
  jobs.set(id, job)
    try { console.log('[generationJobs] start id=' + id + (options.meta ? ' meta=' + JSON.stringify(options.meta) : '')) } catch (_) {}
  sweepGenerationJobs()
  // settle 只认第一次终态之后的写入：取消优先于迟到的结果，结果优先于看门狗。
  const settle = (status, patch) => {
    if (job.status !== 'running') return false
    job.status = status
    job.finishedAt = Date.now()
    try { console.log('[generationJobs] settle id=' + job.id + ' status=' + status + ' durMs=' + (job.finishedAt - job.startedAt) + (job.meta && job.meta.model ? ' model=' + job.meta.model : '') + (patch && patch.error ? ' error=' + patch.error : '')) } catch (_) {}
    Object.assign(job, patch)
    // 终态回调：只在**第一次** settle 生效（幂等由上面的 running 判定保证）。
    notifySettled(job, status)
    // 使用统计（2026-11-14）：与 onSettled 同一个收口，status 直接就是 outcome 词汇（done/error/canceled）。
    if (job.meta) {
      usageStats.record({ userId: job.ownerId, ...job.meta, outcome: status, durationMs: job.finishedAt - job.startedAt, error: patch && patch.error })
    }
    return true
  }
  // **必须掐 signal**，不只是判死：同步路由那边 `setTimeout(() => controller.abort(), IMAGE_PROXY_TIMEOUT_MS)`
  // 是真放弃出站的；这里只 settle 不 abort 的话，超时后那条 fetch 还在飞，白占连接也白等。
  const kill = () => {
    try {
      job.controller.abort()
    } catch {
      /* abort 失败不影响状态机 */
    }
  }
  const fetchTimer = setTimeout(() => {
    kill()
    settle('error', { error: '生成耗时较长，请稍后在资产里查看结果，或重新生成' })
  }, timeoutMs)
  if (typeof fetchTimer.unref === 'function') fetchTimer.unref()
  const watchdog = setTimeout(() => {
    kill()
    settle('error', { error: '生成耗时较长，请稍后在资产里查看结果，或重新生成' })
  }, GENERATION_JOB_MAX_MS)
  if (typeof watchdog.unref === 'function') watchdog.unref()
  // 提交即同步启动（不推迟一个微任务）：`run` 里若是同步抛错（参数校验、参考图读盘失败），
  // 也要走同一条 settle 路径，任务不能永远停在 running。
  let running
  try {
    running = Promise.resolve(run(controller.signal))
  } catch (error) {
    running = Promise.reject(error)
  }
  const stopTimers = () => {
    clearTimeout(fetchTimer)
    clearTimeout(watchdog)
  }
  running
    .then((payload) => {
      stopTimers()
      if (settle('done', { payload })) return
      // 已被取消/判死：上游照样跑完了，但这份结果没人要（字节若已落盘，会留在资产里而不进画布）。
      console.log(`[generationJobs] ${id} 已处于 ${job.status}，丢弃迟到的生成结果`)
    })
    .catch((error) => {
      stopTimers()
      settle('error', { error: error && error.message ? error.message : String(error), upstreamError: Boolean(error && error.upstreamError) })
    })
  return job
}

/** 按 id + 归属取任务；不存在与越权一律回 null（调用方回 404，两者不区分）。 */
function queryGenerationJob(id, user) {
  const job = jobs.get(String(id || ''))
  if (!job) return null
  if (job.ownerId !== (user && user.id)) return null
  return job
}

/** 终态通知（幂等由调用方的 running 判定保证）。积分系统靠它做结算/退款。 */
function notifySettled(job, status) {
  if (!job || typeof job.onSettled !== 'function') return
  try {
    job.onSettled(status)
  } catch (error) {
    console.error(`[generationJobs] onSettled 回调异常（${job.id}，status=${status}）：${error && error.message ? error.message : error}`)
  }
}

/** 取消：掐上游 + 置终态。回 null 表示不存在或越权。 */
function cancelGenerationJob(id, user) {
  const job = queryGenerationJob(id, user)
  if (!job) return null
  if (job.status !== 'running') return job
  try {
    job.controller.abort()
  } catch {
    /* abort 失败不影响状态机 */
  }
  job.status = 'canceled'
  job.finishedAt = Date.now()
    try { console.log('[generationJobs] settle id=' + job.id + ' status=canceled durMs=' + (job.finishedAt - job.startedAt) + (job.meta && job.meta.model ? ' model=' + job.meta.model : '')) } catch (_) {}
  // 取消也必须走终态回调（2026-11-13 积分系统）：这里绕过了 settle，不补这一行
  // 「取消不退钱」就会漏 —— 而取消正是用户最在意的场景。
  notifySettled(job, 'canceled')
  console.warn(`[generationJobs] ${job.id} 已取消，放弃本次出站（上游这次请求不会成功结算，也就不会扣费）`)
  return job
}

/** 任务 → 响应体。done 把结果原样铺开，前端拿到的形状与同步响应一致。 */
function generationJobPayload(job) {
  if (job.status === 'running') return { status: 'running' }
  if (job.status === 'canceled') return { status: 'canceled' }
  if (job.status === 'error') return { status: 'error', error: job.error, ...(job.upstreamError ? { upstreamError: true } : {}) }
  return { status: 'done', ...(job.payload || {}) }
}

function respondJob(res, job) {
  if (!job) {
    res.status(404).json({ error: { message: NOT_FOUND_MESSAGE, type: 'gateway_error' } })
    return
  }
  res.json(generationJobPayload(job))
}

/** POST /api/canvas/query-generation —— 查询（预留了多年的那个桩，今天换成实现）。 */
function handleQuery(req, res) {
  sweepGenerationJobs()
  respondJob(res, queryGenerationJob((req.body || {}).taskId, req.auth && req.auth.user))
}

/** POST /api/canvas/cancel-generation —— 取消（掐上游，保额度）。 */
function handleCancel(req, res) {
  respondJob(res, cancelGenerationJob((req.body || {}).taskId, req.auth && req.auth.user))
}

module.exports = {
  submitGenerationJob,
  queryGenerationJob,
  cancelGenerationJob,
  generationJobPayload,
  handleQuery,
  handleCancel,
  NOT_FOUND_MESSAGE,
  GENERATION_JOB_TTL_MS,
  GENERATION_JOB_MAX_MS,
  GENERATION_JOB_MAX,
  // 用例探针：只看数量，不把内部结构暴露成产品接口
  jobCount: () => jobs.size,
}
