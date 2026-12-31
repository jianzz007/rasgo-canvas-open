/**
 * 长请求心跳（从 aiGateway.js 抽出，实现一字未改）。
 *
 * 为什么需要：经 Cloudflare 隧道（`*.trycloudflare.com` 或命名隧道）访问时，只要
 * 「发出请求后全程无字节回传」超过静默上限，边缘就掐断连接（实测 524 @ 125.96s）。
 * 生图 / 改图 / 抠图 / 超分都是「等上游或 GPU 算完再一次性返回 JSON」的形态，
 * 实测单张就能跑到 116 秒以上，叠加冷启动必然撞线。
 *
 * **实测（2026-09-19 独立台架）**：静默 150 秒 → `524 @ 125.96s`；每 10 秒发一个字节
 * 持续 150 秒 → `200 @ 157.96s`。字节一流动，计时就被续上。
 *
 * ⚠️ **两条边界**：
 *   1. 心跳只是**不报错**，不缩短等待 —— 上游要 300 秒，用户就等 300 秒。
 *   2. HTTP/1.1 里「写第一个字节」等于把状态行发出去了，之后**不能再改状态码**。
 *      所以延迟 `HEARTBEAT_DELAY_MS` 才开始：快请求、以及「参数错误 / 上游立刻 4xx」
 *      这些几秒内返回的情况完全不受影响，状态码语义照旧。只有真跑久了才切成
 *      「200 + 心跳 + 最终 JSON」，此后错误只能由 JSON 体表达（调用方的 sendError
 *      必须检测 `res.headersSent`）。
 *
 * 前导空格对客户端无害：`JSON.parse('   {"ok":true}')` 合法（JSON 规范允许前导空白）。
 * ⚠️ 因此**只有 JSON 响应能用心跳** —— 回二进制的接口（代取媒体字节）写一个空格就污染了流。
 */

const HEARTBEAT_MS = 15000
const HEARTBEAT_DELAY_MS = 20000

function startHeartbeat(res) {
  let beatTimer = null
  let stopped = false
  const startTimer = setTimeout(() => {
    if (stopped || res.headersSent || res.writableEnded || res.destroyed) return
    try {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      // 提示中间层不要缓冲，保证心跳字节真的发出去。
      res.setHeader('X-Accel-Buffering', 'no')
      res.flushHeaders()
    } catch {
      return
    }
    beatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) return
      try { res.write(' ') } catch { /* 连接已断，下一次 tick 会自然结束 */ }
    }, HEARTBEAT_MS)
    // 别让心跳定时器拖住进程退出。
    if (typeof beatTimer.unref === 'function') beatTimer.unref()
  }, HEARTBEAT_DELAY_MS)
  if (typeof startTimer.unref === 'function') startTimer.unref()
  return () => {
    stopped = true
    clearTimeout(startTimer)
    if (beatTimer) clearInterval(beatTimer)
  }
}

/** 心跳场景下的成功响应：先停心跳，再写真正的 JSON（前面的空格是合法的 JSON 前导空白）。 */
function sendJson(res, stopHeartbeat, payload) {
  stopHeartbeat()
  if (res.writableEnded || res.destroyed) return
  res.end(JSON.stringify(payload))
}

module.exports = { startHeartbeat, sendJson }
