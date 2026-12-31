'use strict'
// 云端视频任务持久化存储（SQLite，共享 ccsDb.js）：
//   1. 拿到 upstreamId 后立即落库，服务重启/发版后可接回继续轮询上游直到终态；
//   2. 不存明文 api_key（恢复时按 provider_id + owner_id 从配置动态解析）；
//   3. 与 credits.reconcileOrphanedFrozen({ excludeLedgerIds }) 协同：
//      有 upstream_id 的 processing 任务保留冻结积分等待恢复，无 upstream_id 的未确认任务标失败并退款；
//   4. 提供阶梯退避轮询间隔（computeVideoPollDelayMs）：前 2 分钟 3s，2–10 分钟 6s，10 分钟后 12s（带小幅抖动）。
const { db: sharedDb } = require('./ccsDb.js')

const DEFAULT_TASK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'canceled'])

let initialized = false

function getDb() {
  if (initialized) return sharedDb
  sharedDb.exec(`
CREATE TABLE IF NOT EXISTS video_tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  model TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  provider_base TEXT NOT NULL,
  upstream_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT '',
  upstream_video_url TEXT NOT NULL DEFAULT '',
  charge_ledger_id TEXT NOT NULL DEFAULT '',
  persist_canvas_id TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  seconds INTEGER NOT NULL DEFAULT 5,
  persisted_json TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_video_tasks_status ON video_tasks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_video_tasks_owner ON video_tasks(owner_id, created_at DESC);
`)
  initialized = true
  return sharedDb
}

function parsePersisted(raw) {
  if (!raw) return null
  try {
    const parsed = JSON.parse(String(raw))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function rowToTask(row) {
  if (!row) return null
  const ledgerId = String(row.charge_ledger_id || '')
  return {
    id: String(row.id),
    ownerId: String(row.owner_id || ''),
    model: String(row.model || ''),
    providerId: String(row.provider_id || ''),
    providerBase: String(row.provider_base || ''),
    upstreamId: String(row.upstream_id || ''),
    status: String(row.status || 'failed'),
    error: String(row.error || ''),
    upstreamVideoUrl: String(row.upstream_video_url || ''),
    charge: ledgerId ? { ledgerId } : null,
    persistCanvasId: String(row.persist_canvas_id || ''),
    prompt: String(row.prompt || ''),
    seconds: Math.max(1, Number(row.seconds) || 5),
    persisted: parsePersisted(row.persisted_json),
    createdAt: Number(row.created_at) || Date.now(),
    deadlineAt: Number(row.deadline_at) || Date.now(),
    updatedAt: Number(row.updated_at) || Date.now(),
  }
}

function saveVideoTask(task) {
  if (!task || !task.id) return
  const db = getDb()
  const now = Date.now()
  const ledgerId = task.charge && task.charge.ledgerId ? String(task.charge.ledgerId) : ''
  const persistedJson = task.persisted ? JSON.stringify(task.persisted) : ''
  const createdAt = Number(task.createdAt) || now
  const deadlineAt = Number(task.deadlineAt) || (createdAt + 30 * 60 * 1000)
  db.prepare(`
INSERT INTO video_tasks (
  id, owner_id, model, provider_id, provider_base, upstream_id,
  status, error, upstream_video_url, charge_ledger_id, persist_canvas_id,
  prompt, seconds, persisted_json, created_at, deadline_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  upstream_id = excluded.upstream_id,
  status = excluded.status,
  error = excluded.error,
  upstream_video_url = excluded.upstream_video_url,
  charge_ledger_id = excluded.charge_ledger_id,
  persisted_json = excluded.persisted_json,
  deadline_at = excluded.deadline_at,
  updated_at = excluded.updated_at
`).run(
    String(task.id),
    String(task.ownerId || ''),
    String(task.model || ''),
    String(task.providerId || ''),
    String(task.providerBase || ''),
    String(task.upstreamId || ''),
    String(task.status || 'queued'),
    String(task.error || ''),
    String(task.upstreamVideoUrl || ''),
    ledgerId,
    String(task.persistCanvasId || ''),
    String(task.prompt || ''),
    Math.max(1, Number(task.seconds) || 5),
    persistedJson,
    createdAt,
    deadlineAt,
    now,
  )
}

function getVideoTask(id) {
  if (!id) return null
  const db = getDb()
  const row = db.prepare('SELECT * FROM video_tasks WHERE id = ?').get(String(id))
  return rowToTask(row)
}

function listRecoverableVideoTasks() {
  const db = getDb()
  const rows = db.prepare(`
SELECT * FROM video_tasks
WHERE status = 'processing' AND upstream_id != ''
ORDER BY created_at ASC
`).all()
  return rows.map(rowToTask)
}

function listActiveChargeLedgerIds() {
  const db = getDb()
  const rows = db.prepare(`
SELECT charge_ledger_id FROM video_tasks
WHERE status = 'processing' AND upstream_id != '' AND charge_ledger_id != ''
`).all()
  return new Set(rows.map((r) => String(r.charge_ledger_id)))
}

function markUnrecoverableTasksFailed(message = '服务重启，任务未确认提交上游，已退回积分') {
  const db = getDb()
  const now = Date.now()
  const res = db.prepare(`
UPDATE video_tasks
SET status = 'failed', error = ?, updated_at = ?
WHERE status IN ('queued', 'processing') AND upstream_id = ''
`).run(String(message), now)
  return Number(res && res.changes) || 0
}

function sweepOldVideoTasks(retentionMs = DEFAULT_TASK_RETENTION_MS) {
  const db = getDb()
  const cutoff = Date.now() - Math.max(60_000, Number(retentionMs) || DEFAULT_TASK_RETENTION_MS)
  const placeholders = [...TERMINAL_STATUSES].map(() => '?').join(',')
  const res = db.prepare(
    `DELETE FROM video_tasks WHERE status IN (${placeholders}) AND updated_at < ?`,
  ).run(...TERMINAL_STATUSES, cutoff)
  return Number(res && res.changes) || 0
}

/**
 * 阶梯退避轮询间隔（含小幅随机抖动）：
 * - 前 2 分钟：3s (+ 0..500ms)
 * - 2–10 分钟：6s (+ 0..1000ms)
 * - 10 分钟后：12s (+ 0..1500ms)
 */
function computeVideoPollDelayMs(elapsedMs, rng = Math.random) {
  const elapsed = Math.max(0, Number(elapsedMs) || 0)
  const rand = typeof rng === 'function' ? Math.max(0, Math.min(0.9999, Number(rng()) || 0)) : 0
  if (elapsed < 2 * 60 * 1000) return 3000 + Math.floor(rand * 500)
  if (elapsed < 10 * 60 * 1000) return 6000 + Math.floor(rand * 1000)
  return 12000 + Math.floor(rand * 1500)
}

function listUserVideoTasks(ownerId, limit = 20) {
  const uid = String(ownerId || '')
  if (!uid) return []
  const db = getDb()
  const cap = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)))
  const rows = db.prepare(`
SELECT * FROM video_tasks
WHERE owner_id = ?
ORDER BY created_at DESC
LIMIT ?
`).all(uid, cap)
  return rows.map(rowToTask)
}

module.exports = {
  saveVideoTask,
  getVideoTask,
  listUserVideoTasks,
  listRecoverableVideoTasks,
  listActiveChargeLedgerIds,
  markUnrecoverableTasksFailed,
  sweepOldVideoTasks,
  computeVideoPollDelayMs,
}
