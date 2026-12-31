'use strict'
// 工作流模板记录：按 (user_id, template_id) 逐条存，跟**账号**走而不是跟浏览器走。
//
// 与 userData.js（整份快照）的分工同 userAssets.js：模板是「逐条增 / 删 / 改」的数据，
// 整份快照表达不了删除传播（A 机删了、B 机的下次上传会把死模板救活），必须逐条 + 墓碑。
//
// 边界：
//   - 只存前端传上来的 payload（template_json），服务端不理解其内部结构；
//   - 按 user_id 隔离，路由层用 requireAuth 保证只能读写自己的；
//   - 每条是纯参数配置（几百字节），64KB 上限只是防呆。
const { db } = require('./ccsDb')

/** 单条记录上限。模板是纯参数配置，64KB 远超实际所需。 */
const MAX_RECORD_BYTES = 64 * 1024

function ensureTable() {
  db.exec(`
CREATE TABLE IF NOT EXISTS workflow_templates (
  user_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, template_id)
);
CREATE INDEX IF NOT EXISTS idx_workflow_templates_user ON workflow_templates(user_id, updated_at);
`)
}
ensureTable()

function rowToRecord(row) {
  let template = null
  try { template = JSON.parse(row.template_json) } catch { template = null }
  return {
    id: String(row.template_id),
    template,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    // 0 是合法时间戳，但墓碑语义上等于「无」；统一转成 null，前端按假值判断。
    deletedAt: row.deleted_at ? Number(row.deleted_at) : null,
  }
}

/**
 * 拉取记录（增量）。
 * @param {string} userId
 * @param {number} since 只返回 updated_at > since 的记录；0 表示全量。
 */
function listTemplateRecords(userId, since = 0) {
  const rows = db
    .prepare('SELECT template_id, template_json, created_at, updated_at, deleted_at FROM workflow_templates WHERE user_id=? AND updated_at>? ORDER BY updated_at')
    .all(String(userId), Number(since) || 0)
  return rows.map(rowToRecord)
}

/**
 * 写入记录（upsert）。
 *
 * ⚠️ 时间戳不是无条件覆盖：传上来的 updated_at 若**不比库里新**就保留库里那份。
 * 否则两台设备各自把旧记录重传一遍，会把对方更新的版本按回旧内容。
 * 墓碑可以压过更新的时间戳（删除是终态），所以 deleted_at 单独判断。
 */
function writeTemplateRecords(userId, records) {
  const upsert = db.prepare(`
INSERT INTO workflow_templates (user_id, template_id, template_json, created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?)
ON CONFLICT(user_id, template_id) DO UPDATE SET
  template_json = excluded.template_json,
  created_at    = excluded.created_at,
  updated_at    = excluded.updated_at,
  deleted_at    = excluded.deleted_at
WHERE excluded.updated_at > workflow_templates.updated_at
   OR (excluded.deleted_at IS NOT NULL AND workflow_templates.deleted_at IS NULL)
`)
  let applied = 0
  const now = Date.now()
  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id || '').trim()
    if (!id) continue
    const deletedAt = record?.deletedAt ? Number(record.deletedAt) : null
    const payload = record?.template === undefined ? null : record.template
    const json = JSON.stringify(payload)
    if (Buffer.byteLength(json, 'utf8') > MAX_RECORD_BYTES) {
      throw new Error(`工作流模板记录过大（${id}，上限 ${MAX_RECORD_BYTES / 1024}KB）`)
    }
    const createdAt = Number(record?.createdAt) || now
    const updatedAt = Number(record?.updatedAt) || now
    const info = upsert.run(String(userId), id, json, createdAt, updatedAt, deletedAt)
    applied += Number(info.changes || 0)
  }
  return { applied, total: listTemplateRecords(userId, 0).length }
}

/** 清空某用户的全部模板记录（仅测试/排查用）。 */
function clearTemplateRecords(userId) {
  const info = db.prepare('DELETE FROM workflow_templates WHERE user_id=?').run(String(userId))
  return Number(info.changes || 0)
}

module.exports = { MAX_RECORD_BYTES, listTemplateRecords, writeTemplateRecords, clearTemplateRecords }
