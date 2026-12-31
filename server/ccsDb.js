'use strict'
// SQLite 数据库层（基于 Node 22 内置 node:sqlite，无需原生编译）
const { DatabaseSync } = require('node:sqlite')
const { join } = require('node:path')
const { mkdirSync } = require('node:fs')
// 数据目录走单一事实源（server/dataDir.js）：测试实例用 DATA_DIR 指向独立目录，
// 数据库与正式库彻底隔离。过去这里硬编码 join(__dirname,'..','data')，双实例会共用同一个库。
const { DATA_DIR } = require('./dataDir.js')
mkdirSync(DATA_DIR, { recursive: true })

const db = new DatabaseSync(join(DATA_DIR, 'ccs.db'))
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA synchronous = NORMAL')
db.exec('PRAGMA busy_timeout = 5000')
db.exec('PRAGMA foreign_keys = ON')
// 性能调优：面向 100MB+ 画布库提升页缓存、mmap、内存临时表与 WAL 自动检查点阈值。
db.exec('PRAGMA cache_size = -65536')
db.exec('PRAGMA mmap_size = 268435456')
db.exec('PRAGMA temp_store = MEMORY')
db.exec('PRAGMA wal_autocheckpoint = 4000')

db.exec(`
CREATE TABLE IF NOT EXISTS auth_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  department_id TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON auth_sessions(token_hash);

CREATE TABLE IF NOT EXISTS canvases (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  document_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'restricted',
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_canvases_owner ON canvases(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_canvases_project ON canvases(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_canvases_deleted ON canvases(owner_id, deleted_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS canvas_members (
  canvas_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (canvas_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_canvas_members_user ON canvas_members(user_id);

CREATE TABLE IF NOT EXISTS canvas_invites (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('read','edit')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_canvas_invites_canvas ON canvas_invites(canvas_id, revoked_at, created_at DESC);

CREATE TABLE IF NOT EXISTS canvas_invite_members (
  invite_id TEXT NOT NULL REFERENCES canvas_invites(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (invite_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_canvas_invite_members_user ON canvas_invite_members(user_id, invite_id);

CREATE TABLE IF NOT EXISTS canvas_app_docs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  doc_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_app_docs_owner ON canvas_app_docs(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS fs_nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('folder','file')),
  parent_id TEXT,
  owner_id TEXT,
  share TEXT,
  system INTEGER NOT NULL DEFAULT 0,
  content TEXT,
  mime TEXT,
  size INTEGER,
  created_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL,
  trashed INTEGER NOT NULL DEFAULT 0,
  trashed_ts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_fs_nodes_parent ON fs_nodes(parent_id, trashed);
CREATE INDEX IF NOT EXISTS idx_fs_nodes_owner ON fs_nodes(owner_id);
`)

// 独立单用户版：移除协作相关表（成员、邀请），避免残留数据与冗余逻辑。
db.exec(`
DROP TABLE IF EXISTS canvas_invite_members;
DROP TABLE IF EXISTS canvas_invites;
DROP TABLE IF EXISTS canvas_members;
`)

// ── 轻量迁移：只加列，绝不删表/删列/改数据 ──────────────────────────────
// 上面的 CREATE TABLE IF NOT EXISTS 对已存在的表是 no-op，所以给老库加字段必须显式
// PRAGMA 探测 + ALTER TABLE ADD COLUMN。ADD COLUMN 是幂等安全的非破坏操作：
// 缺列才执行，已有数据一行不动。
function ensureColumns(table, columns) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name))
  for (const [name, ddl] of Object.entries(columns)) {
    if (existing.has(name)) continue
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`)
    console.log(`[db] 迁移：${table}.${name} 已补齐`)
  }
}

ensureColumns('auth_users', {
  // 展示名（用户名只用于登录，显示可以更随意）。为空时回退 username。
  display_name: 'TEXT',
  // 1 = 下次登录必须改密码。bootstrap 的 admin/admin123 与管理员重置后的密码都置 1，
  // 避免「公开写在 README 里的默认口令」长期可用。
  must_change_password: 'INTEGER NOT NULL DEFAULT 0',
  // 账号功能权限（2026-11-13 积分系统）：JSON 字符串，字段见 server/credits.js 的 featureGates。
  // ⚠️ **NULL = 全部允许**（与「NULL = 全关」是相反的世界，改动前务必读这句）。
  // 发版当天所有既有账号都是 NULL —— 若把 NULL 解释成全关，全员功能当场被砍。
  // 典型用法：外部账号置 {"localEngine":false} 实现「本地生图不对外」。
  features: 'TEXT',
  // per-user API Token（2026-11-17，PS 插件等桌面客户端）：只存 SHA-256 指纹，
  // 明文只在「生成/重置」的响应里出现一次。撤销 = 清空本列；
  // 鉴权查询强制 status='active'，停用账号的 token 即刻失效；删号则指纹随行消失。
  api_token_hash: 'TEXT',
  // 邮箱（对外自助注册可选字段）：内部老账号保持 NULL，唯一索引仅约束非 NULL。
  email: 'TEXT',
  email_key: 'TEXT',
})
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_users_email_key ON auth_users(email_key) WHERE email_key IS NOT NULL')

ensureColumns('canvas_app_docs', {
  // 画布文档是**整份 doc_json 覆盖写**，没有版本比对时，一个持有旧快照的客户端再保存一次，
  // 就会静默把别处新增的节点整批抹掉（2026-10-02 真出事：凌晨生成的 24 张图字节都在盘上，
  // 画布上一张都不剩）。PUT 带上客户端读到的版本，服务端不一致就拒写并回 409。
  version: 'INTEGER NOT NULL DEFAULT 1',
  // 最后一次成功覆盖写是谁写的（前端每个页面实例一个随机 id，随 PUT 带来）。
  // 只有版本号对不上还不够：2026-10-03 实测 admin 单个标签页也天天撞 409 —— 那是**自己上一个
  // 在途保存**刚把版本号顶旧（隧道上一趟 PUT 好几秒，防抖只有 400ms），弹窗却写着"在别处修改过"。
  // 记下写入者，409 时把 lastWriter 一并回给前端，前端才能分清"自己刚写的"和"别人写的"。
  updated_by: 'TEXT',
  // 轻量列表摘要（{ nodeCount, connectionCount }）：供列表接口零解析读取，不碰 doc_json 大列。
  summary_json: 'TEXT',
  // 置顶时间戳（ms，NULL 表示未置顶）：独立于 doc_json / version / updated_at，避免与打开中的画布产生 409 冲突。
  pinned_at: 'INTEGER',
})

db.exec(`
CREATE TABLE IF NOT EXISTS app_migrations (
  key TEXT PRIMARY KEY,
  done_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS canvas_app_versions (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  summary_json TEXT,
  doc_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_app_versions_doc ON canvas_app_versions(doc_id, owner_id, created_at DESC);
CREATE TABLE IF NOT EXISTS canvas_app_ops (
  doc_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  patch_id TEXT,
  client_id TEXT,
  ops_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, version)
);
CREATE INDEX IF NOT EXISTS idx_canvas_app_ops_patch ON canvas_app_ops(doc_id, patch_id) WHERE patch_id IS NOT NULL;
`)

ensureColumns('canvas_app_versions', {
  // 历史版本 gzip 压缩存储（兼容存量 raw doc_json）。
  doc_gz: 'BLOB',
  encoding: "TEXT NOT NULL DEFAULT 'raw'",
})

// 补齐高频查询复合索引（幂等；目标表若由独立模块延迟建表则跳过不阻断启动）。
for (const ddl of [
  'CREATE INDEX IF NOT EXISTS idx_fs_nodes_parent_owner_trashed ON fs_nodes(parent_id, owner_id, trashed)',
  'CREATE INDEX IF NOT EXISTS idx_usage_events_kind_outcome_time ON usage_events(kind, outcome, created_at)',
]) {
  try { db.exec(ddl) } catch { /* 延迟建表时忽略 */ }
}

ensureColumns('fs_nodes', {
  // 生成图落库时存**完整提示词**。原本提示词只进了文件名 slug（空格变连字符、截到 40 字），
  // 于是"画布文档被旧快照覆盖"之后只能恢复出近似值 —— 素材行自带原文，恢复才是原文化。
  // 只在服务端生成的素材上有值；用户上传的图为 NULL。
  prompt: 'TEXT',
})

function transaction(fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

module.exports = { db, transaction, DATA_DIR }
