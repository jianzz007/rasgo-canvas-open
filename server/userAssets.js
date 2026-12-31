'use strict'
// 资产库记录：按 (user_id, asset_id) 逐条存，而不是整份 JSON 快照。
//
// 为什么换掉整份快照（2026-09-19 定案，起因是「换台电脑看不到已加入的资产」）：
//   1. 原来的快照接口在服务端存一条数组。空数组 `[]` 在 JS 里是**真值**，前端
//      `if (snapshot.data)` 会把「服务端存着 []」误判成「服务端有数据」，于是每次登录都用
//      空数组覆盖本机资产库并回写 —— 自锁，实测五个账号的 assets 域全被写成 `[]`。
//   2. 整份替换没有合并语义：A 机加、B 机加，后登录的那个把先登录的整份盖掉。
// 逐条记录 + 墓碑（deleted_at）之后，「增 / 删 / 改」在三台设备之间才有确定语义：
// 增是并集、改按 updated_at 取新、删是墓碑（无条件优先，见前端 asset-merge.ts）。
//
// 边界：
//   - 只存前端传上来的 payload，服务端不理解其内部结构（结构由前端负责演进）；
//   - 按 user_id 隔离，路由层用 requireAuth 保证只能读写自己的；
//   - 每条体积上限见 MAX_RECORD_BYTES（这是元数据，图片字节走 fsStore 的 blob）。
const { db, transaction } = require('./ccsDb')

/** 单条记录上限。资产存的是标题/标签/封面引用，正常几 KB；16MB 只是防呆。 */
const MAX_RECORD_BYTES = 16 * 1024 * 1024

function ensureTable() {
  db.exec(`
CREATE TABLE IF NOT EXISTS user_assets (
  user_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, asset_id)
);
CREATE INDEX IF NOT EXISTS idx_user_assets_user ON user_assets(user_id, updated_at);
`)
}
ensureTable()

function rowToRecord(row) {
  let payload = null
  try { payload = JSON.parse(row.payload_json) } catch { payload = null }
  return {
    id: String(row.asset_id),
    payload,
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
function listAssetRecords(userId, since = 0) {
  const rows = db
    .prepare('SELECT asset_id, payload_json, updated_at, deleted_at FROM user_assets WHERE user_id=? AND updated_at>? ORDER BY updated_at')
    .all(String(userId), Number(since) || 0)
  return rows.map(rowToRecord)
}

/**
 * 写入记录（upsert）。
 *
 * ⚠️ 时间戳不是无条件覆盖：传上来的 updated_at 若**不比库里新**就原样保留库里那份。
 * 否则两台设备各自把旧记录重传一遍，就会把对方更新的版本按回旧内容（「最后写入者赢」在
 * 离线/多端场景下会退化成「最后上传者赢」）。
 *
 * 墓碑可以压过更新的时间戳（删除是终态），所以 deleted_at 单独判断。
 */
function writeAssetRecords(userId, records) {
  const upsert = db.prepare(`
INSERT INTO user_assets (user_id, asset_id, payload_json, updated_at, deleted_at) VALUES (?,?,?,?,?)
ON CONFLICT(user_id, asset_id) DO UPDATE SET
  payload_json = excluded.payload_json,
  updated_at   = excluded.updated_at,
  deleted_at   = excluded.deleted_at
WHERE excluded.updated_at > user_assets.updated_at
   OR (excluded.deleted_at IS NOT NULL AND user_assets.deleted_at IS NULL)
`)
  let applied = 0
  const now = Date.now()
  const recordsArr = Array.isArray(records) ? records : []
  const uid = String(userId)
  transaction(() => {
    for (const record of recordsArr) {
      const id = String(record?.id || '').trim()
      if (!id) continue
      const json = JSON.stringify(record?.payload === undefined ? null : record.payload)
      if (Buffer.byteLength(json, 'utf8') > MAX_RECORD_BYTES) {
        throw new Error(`资产记录过大（${id}，上限 ${MAX_RECORD_BYTES / 1024 / 1024}MB）`)
      }
      const updatedAt = Number(record?.updatedAt) || now
      const deletedAt = record?.deletedAt ? Number(record.deletedAt) : null
      const info = upsert.run(uid, id, json, updatedAt, deletedAt)
      applied += Number(info.changes || 0)
    }
  })
  const total = Number(db.prepare('SELECT COUNT(*) AS c FROM user_assets WHERE user_id=?').get(uid)?.c || 0)
  return { applied, total }
}

/** 清空某用户的全部资产记录（仅测试/排查用）。 */
function clearAssetRecords(userId) {
  const info = db.prepare('DELETE FROM user_assets WHERE user_id=?').run(String(userId))
  return Number(info.changes || 0)
}

module.exports = { MAX_RECORD_BYTES, listAssetRecords, writeAssetRecords, clearAssetRecords }
