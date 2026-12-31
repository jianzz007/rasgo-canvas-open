'use strict'
// 智能工具历史记录：按 (user_id, record_id) 逐条存 + 墓碑（deleted_at），跟账号走。
//
// 为什么不用 userData.js 的整份快照：
//   智能工具历史支持「新增 / 单条删除 / 清空全部」，整份快照既表达不了跨设备删除传播
//   （A 机删了，B 机旧副本回传复活），也会遇到「空设备覆盖非空历史」的风险。
//   采用与 userAssets.js / userAssetGroups.js / workflowTemplates.js 同构的逐条 upsert + 墓碑机制：
//   增是并集、改按 updated_at 取新、删是墓碑（终态优先）。
//
// 边界：
//   - 只存前端传上来的 JSON payload（源图与产物均以 storageKey / `/api/fs/raw/...` 引用，不含大图片字节）；
//   - 按 user_id 隔离，路由层 requireAuth 保证只能读写自己的记录；
//   - 单条体积上限见 MAX_RECORD_BYTES。
const { db } = require('./ccsDb')

/** 单条记录上限（正常含 storageKey 仅数 KB，4MB 为防呆上限）。 */
const MAX_RECORD_BYTES = 4 * 1024 * 1024

function ensureTable() {
  db.exec(`
CREATE TABLE IF NOT EXISTS smart_tools_history (
  user_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, record_id)
);
CREATE INDEX IF NOT EXISTS idx_smart_tools_history_user ON smart_tools_history(user_id, updated_at);
`)
}
ensureTable()

function rowToRecord(row) {
  let payload = null
  try { payload = JSON.parse(row.payload_json) } catch { payload = null }
  return {
    id: String(row.record_id),
    payload,
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at ? Number(row.deleted_at) : null,
  }
}

/**
 * 拉取记录（增量）。
 * @param {string} userId
 * @param {number} since 只返回 updated_at > since 的记录；0 表示全量。
 */
function listSmartToolsHistoryRecords(userId, since = 0) {
  const rows = db
    .prepare('SELECT record_id, payload_json, updated_at, deleted_at FROM smart_tools_history WHERE user_id=? AND updated_at>? ORDER BY updated_at')
    .all(String(userId), Number(since) || 0)
  return rows.map(rowToRecord)
}

/**
 * 写入记录（upsert + 墓碑优先）。
 * 时间戳不比库里新时不覆盖；墓碑（deleted_at 非空）可覆盖活记录，防止多设备反复复活。
 */
function writeSmartToolsHistoryRecords(userId, records) {
  const upsert = db.prepare(`
INSERT INTO smart_tools_history (user_id, record_id, payload_json, updated_at, deleted_at) VALUES (?,?,?,?,?)
ON CONFLICT(user_id, record_id) DO UPDATE SET
  payload_json = excluded.payload_json,
  updated_at   = excluded.updated_at,
  deleted_at   = excluded.deleted_at
WHERE excluded.updated_at > smart_tools_history.updated_at
   OR (excluded.deleted_at IS NOT NULL AND smart_tools_history.deleted_at IS NULL)
`)
  let applied = 0
  const now = Date.now()
  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id || '').trim()
    if (!id) continue
    const deletedAt = record?.deletedAt ? Number(record.deletedAt) : null
    const payload = deletedAt ? null : (record?.payload === undefined ? null : record.payload)
    const json = JSON.stringify(payload)
    if (Buffer.byteLength(json, 'utf8') > MAX_RECORD_BYTES) {
      throw new Error(`智能工具历史记录过大（${id}，上限 ${MAX_RECORD_BYTES / 1024 / 1024}MB）`)
    }
    const updatedAt = Number(record?.updatedAt) || deletedAt || now
    const info = upsert.run(String(userId), id, json, updatedAt, deletedAt)
    applied += Number(info.changes || 0)
  }
  return { applied, total: listSmartToolsHistoryRecords(userId, 0).length }
}

/** 清空某用户的全部智能工具历史记录（仅测试/排查用）。 */
function clearSmartToolsHistoryRecords(userId) {
  const info = db.prepare('DELETE FROM smart_tools_history WHERE user_id=?').run(String(userId))
  return Number(info.changes || 0)
}

module.exports = {
  MAX_RECORD_BYTES,
  listSmartToolsHistoryRecords,
  writeSmartToolsHistoryRecords,
  clearSmartToolsHistoryRecords,
}
