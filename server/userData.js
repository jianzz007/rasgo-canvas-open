'use strict'
// 用户数据快照：把「只存在浏览器里」的那几块数据按**账号**存到服务端。
//
// 解决什么问题：localStorage / IndexedDB **按 origin 隔离** —— 同一账号在
// http://127.0.0.1:3230 配好的渠道、生图工作台的历史，换到
// https://rasgoai.top 打开就全没了（画布文档与素材 blob 本来就在服务端，不受影响）。
// 这里给「配置 / 工作台历史」提供按 user_id 归属的快照存储：登录后拉取、变更时回写。
//
// ⚠️ 资产**不走这里**（2026-09-19 起，见 userAssets.js）：整份快照表达不了「增 / 删 / 改」，
// 且快照存的是数组、空数组在 JS 里是真值 —— 前端 `if (snapshot.data)` 把「服务端存着 []」
// 当成「服务端有数据」，于是每次登录都用空数组覆盖本机资产库并回写（自锁，实测五个账号全中招）。
// 资产改走逐条记录 + 墓碑。域白名单里的 'assets' 只为读旧记录保留，不再写入。
//
// 边界（有意收窄）：
//   - **只存前端传上来的 JSON 快照**，服务端不理解其内部结构（各域结构由前端负责演进）；
//   - 按 user_id 隔离，路由层已用 requireAuth 保证只能读写自己的；
//   - 单域体积上限见 MAX_BYTES（这是配置/元数据，不含图片字节 —— 图片走 fsStore 的 blob）。
const { db } = require('./ccsDb')

/** 允许的域白名单：防止前端把任意 key 写进来当 KV 滥用。 */
// 'assets' 只为兼容旧记录读取（资产已改走 userAssets.js 的逐条接口），新代码不再写它。
// 'user-channels'：个人模型渠道（2026-10-26，按账号自配、只影响本人），结构见 userChannels.js。
// 'asset-groups'：**仅为迁移旧数据保留读权限**（2026-10-27 起分组改走 userAssetGroups.js 的
// 逐条接口）。⚠️ 别再往里写：整份快照的写入是无条件覆盖，一台本机分组为空的设备登录回传一次
// 就能把别处的分组全抹掉（实测事故）。前端首次启动时把旧快照捞进记录通道并 DELETE 掉它。
const DOMAINS = new Set(['config', 'assets', 'image-workbench', 'video-workbench', 'agent-memory', 'user-channels', 'asset-groups', 'node-quick-tools'])
/** 单域快照体积上限。资产/历史里的图片都以 storageKey 引用，正常远小于此值。 */
const MAX_BYTES = 8 * 1024 * 1024

function ensureTable() {
  db.exec(`
CREATE TABLE IF NOT EXISTS user_data (
  user_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, domain)
);
`)
}
ensureTable()

function isValidDomain(domain) {
  return DOMAINS.has(String(domain || ''))
}

/** 读取某用户某域的快照；没有记录时返回 null（前端据此走「首次上传本地」分支）。 */
function readUserData(userId, domain) {
  if (!isValidDomain(domain)) return null
  const row = db.prepare('SELECT data_json, updated_at FROM user_data WHERE user_id=? AND domain=?').get(String(userId), String(domain))
  if (!row) return null
  let data = null
  try { data = JSON.parse(row.data_json) } catch { return null }
  return { domain: String(domain), data, updatedAt: new Date(Number(row.updated_at)).toISOString() }
}

/** 写入快照（整体替换）。超限抛错，由路由层转成 400 给前端提示。 */
function writeUserData(userId, domain, data) {
  if (!isValidDomain(domain)) throw new Error('不支持的数据域')
  const json = JSON.stringify(data === undefined ? null : data)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > MAX_BYTES) {
    throw new Error(`数据过大（${(bytes / 1024 / 1024).toFixed(1)}MB，上限 ${MAX_BYTES / 1024 / 1024}MB）`)
  }
  const now = Date.now()
  db.prepare(`
INSERT INTO user_data (user_id, domain, data_json, updated_at) VALUES (?,?,?,?)
ON CONFLICT(user_id, domain) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at
`).run(String(userId), String(domain), json, now)
  return { domain: String(domain), data, updatedAt: new Date(now).toISOString() }
}

function deleteUserData(userId, domain) {
  if (!isValidDomain(domain)) return 0
  const info = db.prepare('DELETE FROM user_data WHERE user_id=? AND domain=?').run(String(userId), String(domain))
  return Number(info.changes || 0)
}

module.exports = { DOMAINS, MAX_BYTES, readUserData, writeUserData, deleteUserData }
