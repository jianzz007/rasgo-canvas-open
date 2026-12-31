'use strict'
// 使用统计事件表（2026-11-14，管理员端「使用统计」Tab 的数据底座）。
//
// 为什么独立一张表而不是从 credit_ledger 推：积分只接了图片轨（gateway 生图/改图 + 本地图），
// 视频轨 / 超分 / 抠图 / ffmpeg 工具 / LLM 都没接积分 —— 统计与积分解耦，积分哪条轨接了，
// 这边自然多一个维度；没接的轨照样有次数统计（用户拍板：本地免费工具也要记）。
//
// token 不进指标（用户拍板）：LLM 对话只记次数（kind=llm），usage 里的 token 数不采。
//
// 采集点清单（每处都必须「成败都记」，成功失败比本身是渠道健康度观测点）：
//   generationJobs.settle     —— 带 options.meta 的任务统一收口（本地图 / proxy 异步图 / ffmpeg 工具）
//   generate.js               —— 同步画布生图（直连渠道）/ 文本生成
//   aiGateway withImageCharge —— 网关四端点（canvas 网关轨 + MCP 外部客户端都走这）
//   aiGateway runVideoTask    —— 网关云视频任务（终态在 runVideoTask 尾部）
//   comfyVideo/comfyAudio/comfyTTS —— 本地 H3 视频 / 音频引擎 / TTS 的终态块
//   upscale.js / matting.js   —— 本地 GPU 工具终态
//   aiGateway chat/completions —— LLM 对话透传（agent 用）
//
// db 懒加载（同 credits.js 教训）：require 本模块不建表不锁库。
const { randomUUID } = require('node:crypto')
const { db: sharedDb } = require('./ccsDb.js')

let cached = null
let stmts = null

/** kind 全集（CHECK 约束同款，写入前校验）。 */
const KINDS = new Set(['image', 'video', 'audio', 'tts', 'upscale', 'matting', 'tool', 'llm', 'text'])
const OUTCOMES = new Set(['done', 'error', 'canceled'])
const DAY_EXPR = `date(created_at / 1000, 'unixepoch', 'localtime')`

function getDb() {
  if (cached) return cached
  sharedDb.exec(`
CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT 'done',
  quantity REAL NOT NULL DEFAULT 1,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  CHECK (kind IN ('image','video','audio','tts','upscale','matting','tool','llm','text')),
  CHECK (outcome IN ('done','error','canceled'))
);
CREATE INDEX IF NOT EXISTS idx_usage_events_user ON usage_events(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_time ON usage_events(created_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_kind_time ON usage_events(kind, created_at);
`)
  // 失败原因分类列（2026-12-09 模型近期成功率）：'' = 计入模型健康度；'ours' = 我方原因（审核拒绝 / 参数错），
  // 不是模型问题，算成功率时排除。老库没有这列就补上（ADD COLUMN 带默认值，老数据一律是 ''）。
  const columns = sharedDb.prepare(`PRAGMA table_info(usage_events)`).all().map((c) => c.name)
  if (!columns.includes('fail_kind')) sharedDb.exec(`ALTER TABLE usage_events ADD COLUMN fail_kind TEXT NOT NULL DEFAULT ''`)
  stmts = {
    insert: sharedDb.prepare(`
INSERT INTO usage_events (id, user_id, kind, detail, model, channel, outcome, quantity, duration_ms, created_at, fail_kind)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`),
    heatmapScoped: sharedDb.prepare(`
SELECT ${DAY_EXPR} AS day, COUNT(*) AS count, SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END) AS errors
FROM usage_events WHERE user_id = ? GROUP BY day ORDER BY day
`),
    heatmapAll: sharedDb.prepare(`
SELECT ${DAY_EXPR} AS day, COUNT(*) AS count, SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END) AS errors
FROM usage_events GROUP BY day ORDER BY day
`),
    trendScoped: sharedDb.prepare(`
SELECT ${DAY_EXPR} AS day, model, COUNT(*) AS count
FROM usage_events WHERE user_id = ? AND created_at >= ? AND model != '' GROUP BY day, model ORDER BY day
`),
    trendAll: sharedDb.prepare(`
SELECT ${DAY_EXPR} AS day, model, COUNT(*) AS count
FROM usage_events WHERE created_at >= ? AND model != '' GROUP BY day, model ORDER BY day
`),
    byKindScoped: sharedDb.prepare(`
SELECT kind,
       COUNT(*) AS count,
       SUM(CASE WHEN outcome = 'done' THEN quantity ELSE 0 END) AS quantity,
       SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END) AS errors,
       AVG(duration_ms) AS avgDurationMs
FROM usage_events WHERE user_id = ? GROUP BY kind
`),
    byKindAll: sharedDb.prepare(`
SELECT kind,
       COUNT(*) AS count,
       SUM(CASE WHEN outcome = 'done' THEN quantity ELSE 0 END) AS quantity,
       SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END) AS errors,
       AVG(duration_ms) AS avgDurationMs
FROM usage_events GROUP BY kind
`),
    byModelScoped: sharedDb.prepare(`
SELECT model, kind, COUNT(*) AS count, SUM(quantity) AS quantity,
       SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END) AS errors
FROM usage_events WHERE user_id = ? AND model != '' GROUP BY model, kind ORDER BY count DESC
`),
    byModelAll: sharedDb.prepare(`
SELECT model, kind, COUNT(*) AS count, SUM(quantity) AS quantity,
       SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END) AS errors
FROM usage_events WHERE model != '' GROUP BY model, kind ORDER BY count DESC
`),
    byUserAll: sharedDb.prepare(`
SELECT e.user_id AS userId,
       COALESCE(u.display_name, u.username, e.user_id) AS name,
       COUNT(*) AS count,
       SUM(CASE WHEN e.outcome = 'done' THEN e.quantity ELSE 0 END) AS quantity,
       SUM(CASE WHEN e.outcome != 'done' THEN 1 ELSE 0 END) AS errors,
       MAX(e.created_at) AS lastActiveAt
FROM usage_events e LEFT JOIN auth_users u ON u.id = e.user_id
GROUP BY e.user_id ORDER BY count DESC
`),
    totalScoped: sharedDb.prepare(`
SELECT COUNT(*) AS count,
       COALESCE(SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END), 0) AS errors,
       AVG(duration_ms) AS avgDurationMs,
       MIN(created_at) AS firstAt
FROM usage_events WHERE user_id = ?
`),
    totalAll: sharedDb.prepare(`
SELECT COUNT(*) AS count,
       COALESCE(SUM(CASE WHEN outcome != 'done' THEN 1 ELSE 0 END), 0) AS errors,
       AVG(duration_ms) AS avgDurationMs,
       MIN(created_at) AS firstAt
FROM usage_events
`),
    // 模型近期成功率：最近的图片/视频/对话生成（取消不算、我方原因不算），新的在前；JS 里按归一模型名分桶取前 N。
    // 走 idx_usage_events_kind_time。不按 model 建索引：库里同一模型有多种写法（带渠道后缀/别名/前缀），
    // 必须归一后才能分桶，SQL 层按 model 过滤用不上。
    healthRecent: sharedDb.prepare(`
SELECT model, channel, outcome, created_at
FROM usage_events
WHERE kind IN ('image', 'video', 'llm', 'text', 'audio', 'tts') AND outcome IN ('done', 'error') AND fail_kind = '' AND model != ''
ORDER BY created_at DESC
LIMIT ?
`),
    // 管理员内置网关多时间窗可用度明细（覆盖全模型类型：图片/视频/文本对话/音频；排除取消与我方参数/审核错误）
    healthDetailRecent: sharedDb.prepare(`
SELECT kind, model, channel, outcome, duration_ms, created_at
FROM usage_events
WHERE kind IN ('image', 'video', 'llm', 'text', 'audio', 'tts')
  AND outcome IN ('done', 'error')
  AND fail_kind = ''
  AND model != ''
ORDER BY created_at DESC
LIMIT ?
`),
    // nano3/Flow 全局限额（2026-12-11）：近 24h 图片成功事件（张数口径 = SUM(quantity)）。
    // 走 idx_usage_events_kind_time；模型名在 JS 里用 modelHealthKey 归一后过滤（库里同一模型多种写法）。
    flowRecent: sharedDb.prepare(`
SELECT model, quantity, created_at
FROM usage_events
WHERE kind = 'image' AND outcome = 'done' AND created_at >= ? AND model != ''
ORDER BY created_at ASC
`),
  }
  cached = sharedDb
  return cached
}

/**
 * 记一笔使用事件。**永不抛错**：统计是旁路，任何失败只打日志，绝不影响主流程
 * （生图失败绝不能因为统计写入失败而多出一条错误）。
 *
 * @param {object} entry
 * @param {string} entry.userId   会话用户 id（MCP 未映射时可能是服务账号，原样记录）
 * @param {string} entry.kind     image | video | audio | tts | upscale | matting | tool | llm | text
 * @param {string} [entry.detail] 细分：tool 的 trim-video/extract-audio/analyze-shots；image 的 t2i/i2i
 * @param {string} [entry.model]  实际用的模型名（工具类没有就留空）
 * @param {string} [entry.channel] gateway | proxy | local-comfy | local | ''（本地单件工具不细分就留空）
 * @param {string} [entry.outcome] done | error | canceled，缺省 done
 * @param {number} [entry.quantity] 图片=张数；视频/音频/TTS=秒数；其余=1
 * @param {number} [entry.durationMs] 任务耗时
 */
function record(entry) {
  try {
    getDb()
    const kind = String(entry && entry.kind || '')
    if (!KINDS.has(kind)) throw new Error(`未知统计 kind：${kind}`)
    const outcome = OUTCOMES.has(entry.outcome) ? entry.outcome : 'done'
    const quantity = Number(entry.quantity)
    const durationMs = Math.max(0, Math.round(Number(entry.durationMs) || 0))
    stmts.insert.run(
      randomUUID().replace(/-/g, ''),
      String((entry && entry.userId) || 'unknown').slice(0, 120),
      kind,
      String((entry && entry.detail) || '').slice(0, 60),
      String((entry && entry.model) || '').slice(0, 200),
      String((entry && entry.channel) || '').slice(0, 40),
      outcome,
      Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
      durationMs,
      Date.now(),
      outcome === 'error' ? classifyFailure(entry) : '',
    )
  } catch (e) {
    console.error(`[usageStats] 记录使用事件失败（不影响主流程）：${e && e.message ? e.message : e}`)
  }
}

/**
 * 聚合：热力图（全历史按天）+ 趋势（近 days 天按模型）+ 汇总 + 按用户。
 * 直接 GROUP BY 现查，不建 rollup 表（单日生成量撑死几百条，SQLite 聚合毫秒级）。
 *
 * @param {number} days 趋势窗口天数（1–90，钳制）
 * @param {string} [scopeUserId] 传入则只统计该用户的事件（普通用户视角，2026-11-14 下放）。
 *   按用户汇总是管理员视角，限定单人时没有意义，恒返回空数组（前端也按角色隐藏）。
 */
function getUsageSummary(days, scopeUserId) {
  getDb()
  const trendDays = Math.max(1, Math.min(90, Math.round(Number(days) || 30)))
  const now = Date.now()
  const trendFrom = now - trendDays * 24 * 60 * 60 * 1000
  const scoped = scopeUserId ? String(scopeUserId) : ''

  const heatmap = scoped ? stmts.heatmapScoped.all(scoped) : stmts.heatmapAll.all()
  const trendRows = scoped ? stmts.trendScoped.all(scoped, trendFrom) : stmts.trendAll.all(trendFrom)
  const byKind = scoped ? stmts.byKindScoped.all(scoped) : stmts.byKindAll.all()
  const byModel = scoped ? stmts.byModelScoped.all(scoped) : stmts.byModelAll.all()
  const byUser = scoped ? [] : stmts.byUserAll.all()
  const total = scoped ? stmts.totalScoped.get(scoped) : stmts.totalAll.get()

  return { trendDays, heatmap, trendRows, byKind, byModel, byUser, total }
}

// ── 模型近期成功率（2026-12-09，用户口径：全站、最近 10 次、绿/红/实心灰三态、悬停不给失败原因）──

/** 我方原因的 HTTP 状态：参数错 / 请求体过大 / 不可处理。
 *  401/402/403 不算：我方的无权限、积分不足在扣费前就拦了、根本不进统计；能进统计的 401/402/403
 *  只会是上游渠道的 key 失效 / 额度耗尽 —— 那正是渠道问题，必须算失败。 */
const OURS_STATUS = new Set([400, 413, 422])
/** 内容审核拒绝（上游或我方）：不是模型坏了，不冤枉模型。 */
const OURS_MESSAGE_RE = /审核|违规|违反|敏感|不合规|无法协助|moderation|content[\s_-]?policy|safety|nsfw|flagged|不符合产品参数要求|缺少视频模型参数|缺少视频提示词/i

/**
 * 失败归因：返回 'ours'（排除出成功率）或 ''（计入）。
 * 调用方在 record 里带 `error`（Error 对象或报错字符串）即可，也可直接给 `failKind` 覆盖。
 */
function classifyFailure(entry) {
  if (entry && entry.failKind) return String(entry.failKind).slice(0, 20)
  const err = entry && entry.error
  if (!err) return ''
  const status = Number(err.status || err.statusCode)
  if (OURS_STATUS.has(status)) return 'ours'
  const message = typeof err === 'string' ? err : String(err.message || '')
  return OURS_MESSAGE_RE.test(message) ? 'ours' : ''
}

/**
 * 模型名归一键（前端 services/api/model-health.ts 有同款，两边必须一致）：
 * 剥「渠道::」前缀 → 剥尾部「（渠道名/别名）」→ 剥「@渠道id」→ 剥「厂商/」前缀 → 小写。
 * 库里实际写法：gpt-image-2.5-sunburst-4k（SR）、gpt-image-2（6c8d077c）、local-comfyui::qwen-image-2.1。
 */
function modelHealthKey(raw) {
  let s = String(raw || '').trim()
  const sep = s.indexOf('::')
  if (sep >= 0) s = s.slice(sep + 2)
  s = s.replace(/\s*[（(][^（）()]*[）)]\s*$/, '')
  const at = s.lastIndexOf('@')
  if (at > 0) s = s.slice(0, at)
  const slash = s.lastIndexOf('/')
  if (slash >= 0) s = s.slice(slash + 1)
  return s.trim().toLowerCase()
}

const HEALTH_WINDOW = 10
/** 扫描上限：按时间倒序最多看这么多条，冷门模型在这之外的老记录视为「暂无」。 */
const HEALTH_SCAN_LIMIT = 20000

/**
 * 每个模型（归一键）全站最近 HEALTH_WINDOW 次成败序列，seq 从早到新（1=成功 0=失败），
 * lastFailAt = 最近一次计入的失败时间戳（ms，无则 null）。
 * 只返回纯模型名键 + 0/1 序列 + 时间戳，不含渠道名 / baseUrl / 用户 / 失败原因（脱敏）。
 * @param {{ includeLocal?: boolean }} [options] 本地引擎被关的账号传 false，不下发本地轨数据。
 */
function getModelHealth(options) {
  getDb()
  const includeLocal = !options || options.includeLocal !== false
  const resolveChannelTags = options && typeof options.resolveChannelTags === 'function' ? options.resolveChannelTags : null
  const buckets = new Map()
  const channelBuckets = new Map()
  for (const row of stmts.healthRecent.all(HEALTH_SCAN_LIMIT)) {
    if (!includeLocal && (row.channel === 'local-comfy' || row.channel === 'local')) continue
    const key = modelHealthKey(row.model)
    if (!key) continue
    let bucket = buckets.get(key)
    if (!bucket) buckets.set(key, (bucket = { newestFirst: [], lastFailAt: 0 }))
    if (bucket.newestFirst.length < HEALTH_WINDOW) bucket.newestFirst.push(row.outcome === 'done' ? 1 : 0)
    // 最近一次失败时间（2026-12-09 用户要求悬停显示「最近一次失败：X 前」，只给时间不给原因）。
    // 按时间倒序扫，第一条 error 即最近一次；不限于 10 次窗口内（窗口全绿时也能告诉用户上次失败多久前）。
    if (row.outcome === 'error' && !bucket.lastFailAt) bucket.lastFailAt = Number(row.created_at) || 0

    if (resolveChannelTags) {
      const rawTag = extractChannelTag(row.model)
      if (rawTag) {
        const tags = resolveChannelTags(rawTag)
        if (Array.isArray(tags) && tags.length) {
          for (const tag of new Set(tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))) {
            const ck = `${key}::${tag}`
            let cb = channelBuckets.get(ck)
            if (!cb) channelBuckets.set(ck, (cb = { newestFirst: [], lastFailAt: 0 }))
            if (cb.newestFirst.length < HEALTH_WINDOW) cb.newestFirst.push(row.outcome === 'done' ? 1 : 0)
            if (row.outcome === 'error' && !cb.lastFailAt) cb.lastFailAt = Number(row.created_at) || 0
          }
        }
      }
    }
  }
  const finalize = (bucket) => {
    const seq = bucket.newestFirst.slice().reverse()
    return { seq, count: seq.length, ok: seq.reduce((sum, v) => sum + v, 0), lastFailAt: bucket.lastFailAt || null }
  }
  const models = {}
  for (const [key, bucket] of buckets) models[key] = finalize(bucket)
  const byChannel = {}
  for (const [ck, bucket] of channelBuckets) byChannel[ck] = finalize(bucket)
  return { window: HEALTH_WINDOW, models, byChannel }
}

/**
 * nano3/Flow 全局限额用：近 windowMs 内某模型（归一键）的图片成功张数 + 最早一笔成功时间戳。
 * 张数口径 = SUM(quantity)；模型名必须经 modelHealthKey 归一（SQL 层按 model 过滤用不上，
 * 库里同一模型有「nano3（nano）」「gateway::nano3」等写法）。供 server/flowQuota.js 调用。
 * @returns {{ images: number, earliestAt: number }}
 */
function getFlowSuccessWindow(modelKey, windowMs) {
  getDb()
  const key = String(modelKey || '').trim().toLowerCase()
  if (!key) return { images: 0, earliestAt: 0 }
  const since = Date.now() - Math.max(1000, Number(windowMs) || 24 * 60 * 60 * 1000)
  let images = 0
  let earliestAt = 0
  for (const row of stmts.flowRecent.all(since)) {
    if (modelHealthKey(row.model) !== key) continue
    images += Number(row.quantity) || 0
    const at = Number(row.created_at) || 0
    if (at && (!earliestAt || at < earliestAt)) earliestAt = at
  }
  return { images, earliestAt }
}

const HEALTH_DETAIL_SCAN_LIMIT = 50000
const H24_SLOTS = 12
const H24_SLOT_MS = 2 * 60 * 60 * 1000
const D7_SLOTS = 7
const DAY_MS = 24 * 60 * 60 * 1000

/** 提取模型名尾部括号内的渠道标识（如 "gpt-image-2.5（SR）" -> "sr"），用于同模型多渠道细分。 */
function extractChannelTag(raw) {
  const m = String(raw || '').trim().match(/[（(]([^（）()]+)[）)]\s*$/)
  return m ? m[1].trim().toLowerCase() : ''
}

function roundRate(ok, total) {
  if (!total) return null
  return Math.round((ok / total) * 1000) / 10
}

function formatMonthDay(ms) {
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${mm}-${dd}`
}

function createDetailBucket(h24Start, dayStarts) {
  return {
    realtimeNewest: [],
    h24: Array.from({ length: H24_SLOTS }, (_, i) => ({
      startAt: h24Start + i * H24_SLOT_MS,
      endAt: h24Start + (i + 1) * H24_SLOT_MS,
      ok: 0,
      total: 0,
    })),
    d7: dayStarts.map((startAt) => ({
      day: formatMonthDay(startAt),
      startAt,
      ok: 0,
      total: 0,
    })),
    durationSum: 0,
    durationCount: 0,
    totalCalls: 0,
    lastAt: 0,
    lastFailAt: 0,
  }
}

function pushToDetailBucket(bucket, row, h24Start, dayStart0, now) {
  const ts = Number(row.created_at) || 0
  const isOk = row.outcome === 'done'
  const dur = Number(row.duration_ms) || 0

  bucket.totalCalls += 1
  if (ts > bucket.lastAt) bucket.lastAt = ts
  if (!isOk && (!bucket.lastFailAt || ts > bucket.lastFailAt)) bucket.lastFailAt = ts
  if (isOk && dur > 0) {
    bucket.durationSum += dur
    bucket.durationCount += 1
  }

  if (bucket.realtimeNewest.length < HEALTH_WINDOW) {
    bucket.realtimeNewest.push({ ok: isOk ? 1 : 0, at: ts, durationMs: dur })
  }

  if (ts >= h24Start && ts <= now + 60000) {
    const idx = Math.min(H24_SLOTS - 1, Math.max(0, Math.floor((ts - h24Start) / H24_SLOT_MS)))
    bucket.h24[idx].total += 1
    if (isOk) bucket.h24[idx].ok += 1
  }

  if (ts >= dayStart0 && ts <= now + 60000) {
    const dIdx = Math.min(D7_SLOTS - 1, Math.max(0, Math.floor((ts - dayStart0) / DAY_MS)))
    bucket.d7[dIdx].total += 1
    if (isOk) bucket.d7[dIdx].ok += 1
  }
}

function finalizeDetailBucket(bucket) {
  const rtOrdered = bucket.realtimeNewest.slice().reverse()
  const rtOk = rtOrdered.reduce((s, r) => s + r.ok, 0)
  const rtTotal = rtOrdered.length
  const rtPad = Math.max(0, HEALTH_WINDOW - rtTotal)
  const realtimeSlots = [
    ...Array.from({ length: rtPad }, () => null),
    ...rtOrdered,
  ]

  let h24Ok = 0
  let h24Total = 0
  const h24Slots = bucket.h24.map((s) => {
    h24Ok += s.ok
    h24Total += s.total
    return { startAt: s.startAt, endAt: s.endAt, ok: s.ok, total: s.total, rate: roundRate(s.ok, s.total) }
  })

  let d7Ok = 0
  let d7Total = 0
  const d7Slots = bucket.d7.map((s) => {
    d7Ok += s.ok
    d7Total += s.total
    return { day: s.day, ok: s.ok, total: s.total, rate: roundRate(s.ok, s.total) }
  })

  return {
    realtime: { slots: realtimeSlots, ok: rtOk, total: rtTotal, rate: roundRate(rtOk, rtTotal) },
    h24: { slots: h24Slots, ok: h24Ok, total: h24Total, rate: roundRate(h24Ok, h24Total) },
    d7: { slots: d7Slots, ok: d7Ok, total: d7Total, rate: roundRate(d7Ok, d7Total) },
    avgDurationMs: bucket.durationCount ? Math.round(bucket.durationSum / bucket.durationCount) : null,
    totalCalls: bucket.totalCalls,
    lastAt: bucket.lastAt || null,
    lastFailAt: bucket.lastFailAt || null,
  }
}

/**
 * 管理员内置网关多时间窗可用度明细：
 * - realtime：最近 10 次调用（左旧右新）
 * - h24：最近 24 小时按 2 小时切分为 12 桶
 * - d7：最近 7 个自然日按天切分为 7 桶
 * 同时输出全站总体汇总（overall）、按归一模型聚合（models）与按渠道后缀细分（byChannel）。
 */
function getModelHealthDetail() {
  getDb()
  const now = Date.now()
  const h24Start = now - H24_SLOTS * H24_SLOT_MS
  const todayStart = new Date(now)
  todayStart.setHours(0, 0, 0, 0)
  const dayStart0 = todayStart.getTime() - (D7_SLOTS - 1) * DAY_MS
  const dayStarts = Array.from({ length: D7_SLOTS }, (_, i) => dayStart0 + i * DAY_MS)

  const overallBucket = createDetailBucket(h24Start, dayStarts)
  const modelBuckets = new Map()
  const channelBuckets = new Map()

  for (const row of stmts.healthDetailRecent.all(HEALTH_DETAIL_SCAN_LIMIT)) {
    const key = modelHealthKey(row.model)
    if (!key) continue
    pushToDetailBucket(overallBucket, row, h24Start, dayStart0, now)

    let mb = modelBuckets.get(key)
    if (!mb) modelBuckets.set(key, (mb = createDetailBucket(h24Start, dayStarts)))
    pushToDetailBucket(mb, row, h24Start, dayStart0, now)

    const tag = extractChannelTag(row.model)
    if (tag) {
      const ck = `${key}::${tag}`
      let cb = channelBuckets.get(ck)
      if (!cb) channelBuckets.set(ck, (cb = createDetailBucket(h24Start, dayStarts)))
      pushToDetailBucket(cb, row, h24Start, dayStart0, now)
    }
  }

  const models = {}
  for (const [k, b] of modelBuckets) models[k] = finalizeDetailBucket(b)
  const byChannel = {}
  for (const [k, b] of channelBuckets) byChannel[k] = finalizeDetailBucket(b)

  return {
    generatedAt: now,
    overall: finalizeDetailBucket(overallBucket),
    models,
    byChannel,
  }
}

module.exports = { record, getUsageSummary, getModelHealth, getModelHealthDetail, getFlowSuccessWindow, modelHealthKey, classifyFailure, KINDS }
