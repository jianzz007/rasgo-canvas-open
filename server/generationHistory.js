'use strict'
// 全站生成历史轻量流水表（画布 / 成片工坊等统一落账，不复制媒体字节）。
//
// 性能原则：
//   - 建表与复合索引 (owner_id, created_at DESC)，分页查询毫秒级，绝不扫 canvas_app_docs 大列；
//   - dedupe_key 唯一索引保证重试/续跑/回填天然幂等；
//   - 删除仅删本表记录，绝不动 fs_nodes / canvas_app_docs / user_assets。
const { randomUUID } = require('node:crypto')
const { db } = require('./ccsDb')

const ALLOWED_SOURCES = new Set(['image', 'video', 'tools', 'canvas', 'studio'])
const ALLOWED_KINDS = new Set(['image', 'video', 'tool'])

function ensureTable() {
  db.exec(`
CREATE TABLE IF NOT EXISTS generation_history (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  storage_key TEXT,
  mime_type TEXT,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  project_id TEXT,
  project_title TEXT,
  dedupe_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gen_history_owner_ts ON generation_history(owner_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gen_history_owner_dedupe
  ON generation_history(owner_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
`)
}
ensureTable()

function str(v, maxLen = 0) {
  const s = v == null ? '' : String(v)
  return maxLen > 0 && s.length > maxLen ? s.slice(0, maxLen) : s
}

function rowToItem(row) {
  if (!row) return null
  return {
    id: String(row.id),
    source: String(row.source),
    kind: String(row.kind),
    title: String(row.title || ''),
    prompt: String(row.prompt || ''),
    model: String(row.model || ''),
    url: String(row.url || ''),
    storageKey: row.storage_key ? String(row.storage_key) : undefined,
    mimeType: row.mime_type ? String(row.mime_type) : undefined,
    width: Number(row.width) || 0,
    height: Number(row.height) || 0,
    projectId: row.project_id ? String(row.project_id) : undefined,
    projectTitle: row.project_title ? String(row.project_title) : undefined,
    createdAt: Number(row.created_at) || 0,
  }
}

function recordHistory(ownerId, input = {}) {
  const uid = str(ownerId).trim()
  if (!uid) throw new Error('missing ownerId')
  const source = ALLOWED_SOURCES.has(input.source) ? input.source : 'canvas'
  const kind = ALLOWED_KINDS.has(input.kind) ? input.kind : (source === 'video' ? 'video' : source === 'tools' ? 'tool' : 'image')
  const url = str(input.url, 2000).trim()
  // 拒存 data: URI 等超大内联载荷，保证流水表永远轻量秒开
  if (!url || url.startsWith('data:')) return { skipped: true }

  const storageKey = str(input.storageKey, 200).trim() || null
  const dedupeRaw = str(input.dedupeKey, 300).trim()
  const dedupeKey = dedupeRaw || (storageKey ? `${source}:${storageKey}` : `${source}:${url.slice(0, 240)}`)
  const createdAt = Number(input.createdAt) > 0 ? Math.floor(Number(input.createdAt)) : Date.now()
  const id = str(input.id, 120).trim() || `gh_${randomUUID()}`

  const info = db
    .prepare(`
INSERT OR IGNORE INTO generation_history
  (id, owner_id, source, kind, title, prompt, model, url, storage_key, mime_type, width, height, project_id, project_title, dedupe_key, created_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`)
    .run(
      id,
      uid,
      source,
      kind,
      str(input.title, 200).trim(),
      str(input.prompt, 4000),
      str(input.model, 160).trim(),
      url,
      storageKey,
      str(input.mimeType, 120).trim() || null,
      Math.max(0, Math.floor(Number(input.width) || 0)),
      Math.max(0, Math.floor(Number(input.height) || 0)),
      str(input.projectId, 120).trim() || null,
      str(input.projectTitle, 200).trim() || null,
      dedupeKey,
      createdAt,
    )

  return { inserted: Number(info.changes || 0) > 0, id, dedupeKey }
}

function listHistory(ownerId, options = {}) {
  const uid = str(ownerId).trim()
  const limit = Math.max(1, Math.min(200, Math.floor(Number(options.limit) || 60)))
  const before = Number(options.before) || 0
  const beforeId = str(options.beforeId, 160).trim()
  const source = str(options.source).trim()
  const kind = str(options.kind).trim()
  const q = str(options.q, 200).trim().toLowerCase()

  const clauses = ['owner_id = ?']
  const params = [uid]
  if (source && ALLOWED_SOURCES.has(source)) {
    clauses.push('source = ?')
    params.push(source)
  }
  if (kind && ALLOWED_KINDS.has(kind)) {
    clauses.push('kind = ?')
    params.push(kind)
  }
  if (before > 0) {
    if (beforeId) {
      // 复合游标消除同时间戳翻页漏行（如同一画布回填的多张节点共享 updated_at）
      clauses.push('(created_at < ? OR (created_at = ? AND id < ?))')
      params.push(before, before, beforeId)
    } else {
      clauses.push('created_at < ?')
      params.push(before)
    }
  }
  if (q) {
    const like = `%${q}%`
    clauses.push('(LOWER(title) LIKE ? OR LOWER(prompt) LIKE ? OR LOWER(model) LIKE ? OR LOWER(COALESCE(project_title, \'\')) LIKE ?)')
    params.push(like, like, like, like)
  }

  const rows = db
    .prepare(
      `SELECT id, source, kind, title, prompt, model, url, storage_key, mime_type, width, height, project_id, project_title, created_at
       FROM generation_history
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(...params, limit + 1)

  const hasMore = rows.length > limit
  const sliced = hasMore ? rows.slice(0, limit) : rows
  const items = sliced.map(rowToItem).filter(Boolean)
  const lastItem = items.length ? items[items.length - 1] : null
  const nextBefore = hasMore && lastItem ? lastItem.createdAt : null
  const nextBeforeId = hasMore && lastItem ? lastItem.id : null

  const countRows = db
    .prepare('SELECT source, COUNT(*) AS cnt FROM generation_history WHERE owner_id = ? GROUP BY source')
    .all(uid)
  const counts = { all: 0, image: 0, video: 0, tools: 0, canvas: 0, studio: 0 }
  for (const r of countRows) {
    const cnt = Number(r.cnt) || 0
    counts.all += cnt
    if (r.source in counts) counts[r.source] = cnt
  }

  return { items, counts, hasMore, nextBefore, nextBeforeId }
}

function deleteHistory(ownerId, id) {
  const uid = str(ownerId).trim()
  const targetId = str(id).trim()
  if (!targetId) return false
  const info = db.prepare('DELETE FROM generation_history WHERE id = ? AND owner_id = ?').run(targetId, uid)
  return Number(info.changes || 0) > 0
}

/**
 * 一次性幂等回填：扫描 canvas_app_docs 中已落盘（带 storageKey 且非 data: URI）的已完成图片/视频节点。
 * 仅供离线脚本调用，绝不在服务启动或热请求路径里自动执行。
 */
function backfillCanvasDocs(ownerId = null) {
  const rows = ownerId
    ? db.prepare('SELECT id, owner_id, title, doc_json, updated_at, created_at FROM canvas_app_docs WHERE owner_id=?').all(String(ownerId))
    : db.prepare('SELECT id, owner_id, title, doc_json, updated_at, created_at FROM canvas_app_docs').all()
  let scannedDocs = 0
  let scannedNodes = 0
  let inserted = 0
  for (const row of rows) {
    scannedDocs += 1
    let doc = null
    try { doc = JSON.parse(row.doc_json) } catch { continue }
    const nodes = Array.isArray(doc?.nodes) ? doc.nodes : []
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      const type = String(node.type || '')
      if (type !== 'image' && type !== 'video') continue
      const meta = node.metadata || {}
      if (meta.status === 'loading' || meta.status === 'error' || meta.status === 'failed') continue
      const storageKey = str(meta.storageKey).trim()
      const rawUrl = str(meta.content).trim()
      const url = rawUrl && !rawUrl.startsWith('data:')
        ? rawUrl
        : storageKey
          ? `/api/fs/raw/${encodeURIComponent(storageKey)}`
          : ''
      if (!url) continue
      scannedNodes += 1
      const prompt = str(meta.prompt || meta.composerContent || '').trim()
      const model = str(meta.model || meta.videoModel || meta.imageModel || '').trim()
      const title = prompt || str(node.title || '').trim() || str(row.title || '').trim() || (type === 'video' ? '画布视频' : '画布图片')
      const createdAt = Number(meta.createdAt || meta.generatedAt || row.updated_at || row.created_at) || Date.now()
      const res = recordHistory(row.owner_id, {
        source: 'canvas',
        kind: type === 'video' ? 'video' : 'image',
        title,
        prompt,
        model,
        url,
        storageKey: storageKey || undefined,
        mimeType: str(meta.mimeType).trim() || (type === 'video' ? 'video/mp4' : 'image/png'),
        width: Number(meta.naturalWidth || meta.width || node.width) || 0,
        height: Number(meta.naturalHeight || meta.height || node.height) || 0,
        projectId: row.id,
        projectTitle: row.title,
        dedupeKey: `canvas:${row.id}:${storageKey || node.id}`,
        createdAt,
      })
      if (res.inserted) inserted += 1
    }
  }
  return { scannedDocs, scannedNodes, inserted }
}

module.exports = {
  recordHistory,
  listHistory,
  deleteHistory,
  backfillCanvasDocs,
}
