'use strict'
// 资产分组：按 (user_id, group_id) 逐条存，跟**账号**走。
//
// ⚠️ 为什么不用 userData.js 的整份快照（2026-10-27 定案）：分组是「逐条增 / 删 / 改」的数据，
// 整份快照表达不了删除传播 —— A 机删了分组、B 机下次登录把旧快照整份传回，死分组就复活；
// 更糟的是快照写入是**无条件整份覆盖**，任何一台本机分组为空的设备登录后回传一次，就能把
// 别处的分组全部抹掉（实测事故：admin 昨天的分组在换电脑登录后消失，库里只剩 groups:[]，
// 而资产上的 groupId 还在）。这与 2026-09-19 资产库被 `[]` 清空、工作流模板改逐条记录
// 是同一类缺陷。所以这里照 userAssets.js / workflowTemplates.js 的做法：逐条 + 墓碑。
//
// 边界：
//   - 只存分组元数据（名称 + 时间戳），服务端不理解之外的结构；
//   - 按 user_id 隔离，路由层 requireAuth 保证只能读写自己的；
//   - 单条只有名称，64KB 上限纯属防呆。
const { db } = require('./ccsDb')

/** 单条记录上限（分组只有名称，64KB 远超实际所需）。 */
const MAX_RECORD_BYTES = 64 * 1024
/** 分组名长度上限，与前端输入框 maxLength 对齐。 */
const MAX_NAME_LENGTH = 60

function ensureTable() {
  db.exec(`
CREATE TABLE IF NOT EXISTS user_asset_groups (
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, group_id)
);
CREATE INDEX IF NOT EXISTS idx_user_asset_groups_user ON user_asset_groups(user_id, updated_at);
`)
}
ensureTable()

function rowToRecord(row) {
  return {
    id: String(row.group_id),
    // 与前端 GroupRecord 同形状（业务字段在 payload 里），前端 mergeGroupRecords 直接吃。
    payload: { name: String(row.name || ''), createdAt: new Date(Number(row.created_at)).toISOString(), updatedAt: Number(row.updated_at) },
    updatedAt: Number(row.updated_at),
    // 0 是合法时间戳，但墓碑语义上等于「无」；统一转 null，前端按假值判断。
    deletedAt: row.deleted_at ? Number(row.deleted_at) : null,
  }
}

/** 毫秒或 ISO 字符串 → 毫秒；认不出来返回 0（调用方用 || now 兜底）。 */
function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

/**
 * 拉取记录（增量）。
 * @param {string} userId
 * @param {number} since 只返回 updated_at > since 的记录；0 表示全量。
 */
function listGroupRecords(userId, since = 0) {
  const rows = db
    .prepare('SELECT group_id, name, created_at, updated_at, deleted_at FROM user_asset_groups WHERE user_id=? AND updated_at>? ORDER BY updated_at')
    .all(String(userId), Number(since) || 0)
  return rows.map(rowToRecord)
}

/**
 * 写入记录（upsert）。
 *
 * ⚠️ 时间戳不是无条件覆盖：传上来的 updated_at 不比库里新就保留库里那份，否则两台设备
 * 各自重传旧记录会把对方的新名字按回去。墓碑可以压过更新的时间戳（删除是终态）。
 * 与 userAssets.js / workflowTemplates.js 的 upsert 条件逐字同源。
 */
function writeGroupRecords(userId, records) {
  const upsert = db.prepare(`
INSERT INTO user_asset_groups (user_id, group_id, name, created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?)
ON CONFLICT(user_id, group_id) DO UPDATE SET
  name       = excluded.name,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  deleted_at = excluded.deleted_at
WHERE excluded.updated_at > user_asset_groups.updated_at
   OR (excluded.deleted_at IS NOT NULL AND user_asset_groups.deleted_at IS NULL)
`)
  let applied = 0
  const now = Date.now()
  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id || '').trim()
    if (!id) continue
    // 记录形状与前端 GroupRecord 对齐：业务字段在 payload 里（{ name, createdAt, updatedAt }）。
    const payload = record?.payload && typeof record.payload === 'object' ? record.payload : null
    const name = String(payload?.name ?? '').slice(0, MAX_NAME_LENGTH)
    if (Buffer.byteLength(name, 'utf8') > MAX_RECORD_BYTES) {
      throw new Error(`分组名称过长（${id}，上限 ${MAX_RECORD_BYTES / 1024}KB）`)
    }
    const deletedAt = record?.deletedAt ? Number(record.deletedAt) : null
    // createdAt 前端给的是 ISO 字符串，updatedAt 是毫秒；两种都收。
    const createdAt = toMs(payload?.createdAt) || now
    const updatedAt = toMs(record?.updatedAt) || toMs(payload?.updatedAt) || now
    const info = upsert.run(String(userId), id, name, createdAt, updatedAt, deletedAt)
    applied += Number(info.changes || 0)
  }
  return { applied, total: listGroupRecords(userId, 0).length }
}

/** 清空某用户的全部分组记录（仅测试/排查用）。 */
function clearGroupRecords(userId) {
  const info = db.prepare('DELETE FROM user_asset_groups WHERE user_id=?').run(String(userId))
  return Number(info.changes || 0)
}

module.exports = { MAX_RECORD_BYTES, MAX_NAME_LENGTH, listGroupRecords, writeGroupRecords, clearGroupRecords }
