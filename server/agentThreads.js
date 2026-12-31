'use strict'
// ⚠️ **Agent 线程记录服务层**（2026-10-23 提出，2026-10-25 重写回 ccsDb 规范模式）
//
// 为什么单独一个文件：Agent 线程是「逐条记录 + 墓碑」模式（与资产库一致），不是整份快照。
// 原因同 assets：A 机新增、B 机新增 → 并集合并，不会互相覆盖；删除要传播。
//
// 三条核心约束：
//   1. **线程按 `user_id` 归属**（不写进每个 thread 行，查询时过滤）。
//      同一账号在不同浏览器/设备打开都能看到完整历史。
//   2. **时间戳在 payload 里**（`thread.createdAt`, `thread.updatedAt`），跟着记录过海。
//      另一台机器合并出来的线程缺时间戳会排序错乱，下次上传又会把旧副本顶成新版本。
//   3. **墓碑机制**：删除的线程落 `deleted_at`，不物理删 —— 保证另一端能感知到删除。
//
// 实现注意：必须走 `./ccsDb` 的连接（同 userAssets.js / userData.js），模块加载时建表。
// 最早一版自搞 `initDb(db)` 且无人调用、函数引用未定义的 `db`，接口一打就 500 —— 别改回去。
const { db, transaction } = require('./ccsDb')

function ensureTable() {
  db.exec(`
CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  thread_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_threads_user ON agent_threads(user_id, updated_at);
`)
}
ensureTable()

function rowToRecord(row) {
  let thread = null
  try { thread = JSON.parse(row.thread_json) } catch { thread = null }
  return {
    thread,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at ? Number(row.deleted_at) : null,
  }
}

/** 拉取本机增量（自 `since` 之后的增/改/删）。 */
function listThreadRecords(userId, since = 0) {
  const rows = db
    .prepare('SELECT id, thread_json, created_at, updated_at, deleted_at FROM agent_threads WHERE user_id=? AND updated_at>? ORDER BY updated_at')
    .all(String(userId), Number(since) || 0)
  return rows.map((row) => ({ id: String(row.id), ...rowToRecord(row) }))
}

/**
 * 批量写入：upsert 增量记录（只更新时间戳更新的行；或删除状态更替）。
 * 墓碑可以压过更新的时间戳（删除是终态），时间戳旧的新写入不回滚已有版本。
 */
function writeThreadRecords(userId, records) {
  const upsert = db.prepare(`
INSERT INTO agent_threads (id, user_id, thread_json, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  thread_json = excluded.thread_json,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  deleted_at = excluded.deleted_at
WHERE (excluded.updated_at > agent_threads.updated_at
   OR (excluded.deleted_at IS NOT NULL AND agent_threads.deleted_at IS NULL))
  AND agent_threads.user_id = excluded.user_id
`)

  let applied = 0
  const now = Math.floor(Date.now() / 1000)
  const recordsArr = Array.isArray(records) ? records : []
  const uid = String(userId)
  transaction(() => {
    for (const record of recordsArr) {
      const id = String(record?.id || '').trim()
      if (!id) continue
      const thread = record?.thread === undefined ? null : record.thread
      const createdAt = Number(record?.createdAt) || now
      const updatedAt = Number(record?.updatedAt) || now
      const deletedAt = record?.deletedAt ? Number(record.deletedAt) : null
      const info = upsert.run(id, uid, JSON.stringify(thread), createdAt, updatedAt, deletedAt)
      applied += Number(info.changes || 0)
    }
  })
  const total = Number(db.prepare('SELECT COUNT(*) AS c FROM agent_threads WHERE user_id=?').get(uid)?.c || 0)
  return { applied, total }
}

/** 清空用户的所有线程记录（登出时调用，可选）。 */
function clearUserThreads(userId) {
  const info = db.prepare('DELETE FROM agent_threads WHERE user_id=?').run(String(userId))
  return Number(info.changes || 0)
}

module.exports = { listThreadRecords, writeThreadRecords, clearUserThreads }
