'use strict'
// 简化版虚拟文件系统：SQLite 存节点元数据（fs_nodes），二进制内容存 data/blobs/<id>。
// 支持文件夹/文件节点、软删除（废纸篓）、共享区标记、唯一命名。
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync, statSync } = require('node:fs')
const fsp = require('node:fs/promises')
const { db } = require('./ccsDb.js')
// 数据目录走单一事实源（server/dataDir.js）：图片字节必须跟着 DATA_DIR 走，
// 否则测试实例的生成图会写进正式 blobs 目录（这是最危险的一处 —— 会污染真实用户资产）。
const { DATA_DIR } = require('./dataDir.js')
const BLOB_DIR = join(DATA_DIR, 'blobs')
mkdirSync(BLOB_DIR, { recursive: true })

const SYSTEM_ROOT_NAME = '.系统目录'
const nowSec = () => Math.floor(Date.now() / 1000)

function toNode(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    parentId: row.parent_id,
    ...(row.owner_id ? { ownerId: row.owner_id } : {}),
    ...(row.share ? { share: row.share } : {}),
    ...(row.system ? { system: true } : {}),
    ...(row.mime ? { mime: row.mime } : {}),
    ...(row.size != null ? { size: row.size } : {}),
    ...(row.type === 'file' && row.content !== null ? { content: row.content } : {}),
    created_ts: row.created_ts,
    updated_ts: row.updated_ts,
    ...(row.trashed ? { trashed: true, trashedTs: row.trashed_ts } : {}),
  }
}

// ── blob 存储 ──────────────────────────────────────────────────────────
function blobPath(id) { return join(BLOB_DIR, id) }
function hasBlob(id) { return existsSync(blobPath(id)) }
function saveBlob(id, buf) { writeFileSync(blobPath(id), buf) }
/** 异步落盘：大文件上传/覆盖写不再阻塞单线程事件循环。 */
async function saveBlobAsync(id, buf) {
  await fsp.writeFile(blobPath(id), buf)
}
/** 异步从临时文件移入 blobs/（跨盘自动降级为 copy + unlink），避免 multer 内存峰值。 */
async function saveBlobFromFile(id, tmpPath) {
  const target = blobPath(id)
  try {
    await fsp.rename(tmpPath, target)
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      await fsp.copyFile(tmpPath, target)
      await fsp.unlink(tmpPath).catch(() => { /* ignore */ })
    } else {
      throw err
    }
  }
}
function readBlob(id) { return hasBlob(id) ? readFileSync(blobPath(id)) : null }
/**
 * 只取体积与修改时间，**不碰内容**。
 * HTTP 侧的 ETag / Range 边界 / Content-Length 只需要这两个数；此前为了算 ETag 而 readBlob，
 * 等于每个缩略图请求都把平均 2.9MB（最大 27MB）同步读进内存 —— 那是纯浪费。
 */
function statBlob(id) {
  try {
    const s = statSync(blobPath(id))
    return s.isFile() ? { size: s.size, mtime: s.mtime, mtimeMs: s.mtimeMs, path: blobPath(id) } : null
  } catch { return null }
}
/** 异步读内容：给「确实需要字节」的 HTTP 路径用，不再占住事件循环。 */
function readBlobAsync(id) { return fsp.readFile(blobPath(id)).catch(() => null) }
function deleteBlob(id) {
  try { if (existsSync(blobPath(id))) unlinkSync(blobPath(id)) } catch { /* ignore */ }
  // 缩略图缓存一并清掉：原图没了还留着 data/thumbs/<id>.webp 是垃圾数据。
  // 这里用懒加载 require 避免 index.js ← fsStore 与本模块的循环依赖。
  try { require('./thumbnails').invalidate(id) } catch { /* ignore */ }
}

// ── 基础查询 ────────────────────────────────────────────────────────────
function getNode(id) {
  return toNode(db.prepare('SELECT * FROM fs_nodes WHERE id=?').get(String(id || '')))
}

function rawNode(id) {
  return db.prepare('SELECT * FROM fs_nodes WHERE id=?').get(String(id || ''))
}

function sortNodes(nodes) {
  return nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1
    return a.name.localeCompare(b.name, 'zh')
  })
}

function isInTrash(id) {
  let current = rawNode(id)
  const seen = new Set()
  while (current && !seen.has(current.id)) {
    if (current.trashed) return true
    seen.add(current.id)
    current = current.parent_id ? rawNode(current.parent_id) : undefined
  }
  return false
}

function isTrashedDirect(id) {
  const row = rawNode(id)
  return !!row && !!row.trashed
}

function cleanName(name) {
  return String(name || '').replace(/[/\\:*?"<>|]/g, '').trim().slice(0, 80)
}

/**
 * 同名去重。多用户下必须**按 owner 分组**：系统根是所有用户共享的父目录，
 * 若不分 owner，第二个用户建「无限画布」就会被改名成「无限画布 (2)」——
 * 看着像串号，其实只是共享父目录里的同名冲突。
 */
function uniqueName(parentId, rawName, ownerId) {
  const rows = ownerId
    ? db.prepare('SELECT name FROM fs_nodes WHERE parent_id=? AND owner_id=? AND trashed=0').all(parentId || null, ownerId)
    : db.prepare('SELECT name FROM fs_nodes WHERE parent_id=? AND trashed=0').all(parentId || null)
  const siblings = new Set(rows.map((row) => row.name))
  let name = rawName
  if (!siblings.has(name)) return name
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let i = 2
  while (siblings.has(`${base} (${i})${ext}`)) i++
  return `${base} (${i})${ext}`
}

function listChildren(parentId) {
  const rows = db.prepare('SELECT * FROM fs_nodes WHERE parent_id=? AND trashed=0').all(parentId || null)
  const nodes = sortNodes(rows.map(toNode))
  let cur = parentId ? rawNode(parentId) : null
  const chain = []
  const guard = new Set()
  let hasSystemRoot = false
  while (cur && !guard.has(cur.id)) {
    guard.add(cur.id)
    if (cur.system) hasSystemRoot = true
    else chain.unshift({ id: cur.id, name: cur.name })
    cur = cur.parent_id ? rawNode(cur.parent_id) : undefined
  }
  return { nodes, path: hasSystemRoot ? chain : [{ id: null, name: '桌面' }, ...chain] }
}

function createNode(input) {
  const parentId = input.parentId ?? null
  const parent = parentId ? rawNode(parentId) : null
  if (parentId && (!parent || parent.type !== 'folder')) throw new Error('父目录不存在')
  if (parentId && parent.trashed) throw new Error('父目录已在废纸篓中')
  if (parentId && !parent.system && !parent.share && parent.owner_id && input.ownerId && parent.owner_id !== input.ownerId) {
    throw new Error('不能在其他用户的文件夹中创建内容')
  }
  const type = input.type === 'file' ? 'file' : 'folder'
  const rawName = cleanName(input.name || '') || (type === 'folder' ? '未命名文件夹' : '未命名文件.txt')
  // 同名去重按 owner 分组：系统根是所有用户共享的父目录，不分 owner 会让第二个用户的
  // 顶层目录被改名成「xxx (2)」。
  const name = uniqueName(parentId, rawName, input.ownerId)
  const t = nowSec()
  const isUpload = input.mime !== undefined || input.size !== undefined
  const ownerId = input.ownerId || (!parent?.share && !parent?.system && parent?.owner_id) || null
  // 画布资产需要「前端句柄（storageKey）↔ 节点 ID」一致：允许客户端指定 ID（冲突时回退随机 ID）。
  const requestedId = typeof input.id === 'string' ? input.id.trim() : ''
  const id = requestedId && !db.prepare('SELECT id FROM fs_nodes WHERE id=?').get(requestedId) ? requestedId : randomUUID()
  const node = {
    id, name, type, parent_id: parentId,
    ...(ownerId ? { owner_id: ownerId } : {}),
    ...(input.share ? { share: input.share } : {}),
    system: input.system ? 1 : 0,
    ...(type === 'file' && !isUpload ? { content: input.content ?? '' } : { content: null }),
    mime: input.mime ?? null,
    size: input.size ?? null,
    created_ts: t, updated_ts: t, trashed: 0, trashed_ts: null,
    // 生成素材的完整提示词（上传的图为 null）。见 ccsDb 的 fs_nodes.prompt 迁移。
    prompt: typeof input.prompt === 'string' && input.prompt.trim() ? input.prompt : null,
  }
  db.prepare(`INSERT INTO fs_nodes (id,name,type,parent_id,owner_id,share,system,content,mime,size,created_ts,updated_ts,trashed,trashed_ts,prompt)
    VALUES (@id,@name,@type,@parent_id,@owner_id,@share,@system,@content,@mime,@size,@created_ts,@updated_ts,@trashed,@trashed_ts,@prompt)`).run(node)
  return toNode({ ...node, content: node.content === null ? null : node.content })
}

function ensureFolder(name, parentId = null, ownerId) {
  // ⚠️ 必须带 owner_id 查询：只按 parentId+name 的话，第二个用户建画布时会命中
  // 第一个用户的同名目录（如「无限画布」），内容会被建到别人的目录树里。
  // 传了 ownerId 就按 owner 作用域匹配；未传（老调用）保持旧行为。
  const existing = ownerId
    ? db.prepare("SELECT * FROM fs_nodes WHERE parent_id=? AND name=? AND owner_id=? AND trashed=0 AND type='folder'").get(parentId, name, ownerId)
    : db.prepare("SELECT * FROM fs_nodes WHERE parent_id=? AND name=? AND trashed=0 AND type='folder'").get(parentId, name)
  if (existing) return existing.id
  return createNode({ name, type: 'folder', parentId, ownerId }).id
}

function ensureSystemRoot() {
  const existing = db.prepare('SELECT * FROM fs_nodes WHERE system=1 AND name=?').get(SYSTEM_ROOT_NAME)
  if (existing) return toNode(existing)
  const t = nowSec()
  const id = randomUUID()
  db.prepare(`INSERT INTO fs_nodes (id,name,type,parent_id,system,content,mime,size,created_ts,updated_ts,trashed,trashed_ts)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, SYSTEM_ROOT_NAME, 'folder', null, 1, null, null, null, t, t, 0, null)
  return toNode(db.prepare('SELECT * FROM fs_nodes WHERE id=?').get(id))
}

function ensureUserFolder(name, ownerId) {
  const root = ensureSystemRoot()
  const existing = db.prepare('SELECT * FROM fs_nodes WHERE parent_id=? AND name=? AND owner_id=? AND trashed=0 AND type=\'folder\'').get(root.id, name, ownerId)
  if (existing) return toNode(existing)
  const node = createNode({ name, type: 'folder', parentId: root.id, ownerId, system: true })
  return node
}

function ensureCanvasRoot(ownerId) {
  const root = ensureSystemRoot()
  const existing = db.prepare('SELECT * FROM fs_nodes WHERE parent_id=? AND name=? AND owner_id=? AND trashed=0 AND type=\'folder\'').get(root.id, '无限画布', ownerId)
  if (existing) return toNode(existing)
  return createNode({ name: '无限画布', type: 'folder', parentId: root.id, ownerId })
}

function ensurePublicRoot() {
  const root = ensureSystemRoot()
  const existing = db.prepare('SELECT * FROM fs_nodes WHERE parent_id=? AND share=? AND type=\'folder\'').get(root.id, 'public')
  if (existing) return toNode(existing)
  return createNode({ name: '公共区', type: 'folder', parentId: root.id, share: 'public', system: true })
}

function createCanvasProjectFolder(ownerId, title) {
  const appRoot = ensureCanvasRoot(ownerId)
  return createNode({ name: cleanName(title) || '未命名项目', type: 'folder', parentId: appRoot.id, ownerId })
}

function shareZoneOf(id) {
  let cur = rawNode(id)
  const seen = new Set()
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    if (cur.share) return cur.share
    cur = cur.parent_id ? rawNode(cur.parent_id) : undefined
  }
  return null
}

function isWithinRoot(rootId, nodeId) {
  let cur = rawNode(nodeId)
  const seen = new Set()
  while (cur && !seen.has(cur.id)) {
    if (cur.id === rootId) return true
    seen.add(cur.id)
    cur = cur.parent_id ? rawNode(cur.parent_id) : undefined
  }
  return false
}

function subtreeIds(rootId) {
  const ids = [rootId]
  const frontier = [rootId]
  const guard = new Set()
  while (frontier.length) {
    const pid = frontier.pop()
    if (guard.has(pid)) continue
    guard.add(pid)
    const children = db.prepare('SELECT id FROM fs_nodes WHERE parent_id=?').all(pid).map((r) => r.id)
    for (const cid of children) { ids.push(cid); frontier.push(cid) }
  }
  return ids
}

function removeNode(id) {
  if (isTrashedDirect(id)) return 0
  const t = nowSec()
  const ids = subtreeIds(id)
  const placeholders = ids.map(() => '?').join(',')
  return db.prepare(`UPDATE fs_nodes SET trashed=1, trashed_ts=? WHERE id IN (${placeholders})`).run(t, ...ids).changes
}

function purgeNode(id) {
  const ids = subtreeIds(id)
  const placeholders = ids.map(() => '?').join(',')
  db.exec('BEGIN')
  try {
    const blobRows = db.prepare(`SELECT id FROM fs_nodes WHERE type='file' AND id IN (${placeholders})`).all(...ids)
    db.prepare(`DELETE FROM fs_nodes WHERE id IN (${placeholders})`).run(...ids)
    db.exec('COMMIT')
    for (const row of blobRows) deleteBlob(row.id)
    return blobRows.length
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

function restoreNode(id) {
  const row = rawNode(id)
  if (!row) return null
  const t = nowSec()
  db.prepare('UPDATE fs_nodes SET trashed=0, trashed_ts=NULL, updated_ts=? WHERE id=?').run(t, id)
  return toNode(db.prepare('SELECT * FROM fs_nodes WHERE id=?').get(id))
}

function renameNode(id, name) {
  const node = getNode(id)
  if (!node) throw new Error('节点不存在')
  const clean = cleanName(name)
  if (!clean) throw new Error('名称不能为空')
  const finalName = uniqueName(node.parentId, clean, node.ownerId)
  db.prepare('UPDATE fs_nodes SET name=?, updated_ts=? WHERE id=?').run(finalName, nowSec(), id)
  return getNode(id)
}

function moveNode(id, targetParentId) {
  const node = getNode(id)
  if (!node) throw new Error('节点不存在')
  if (isWithinRoot(id, targetParentId)) throw new Error('不能移动到自身的子目录中')
  const finalName = uniqueName(targetParentId, node.name, node.ownerId)
  db.prepare('UPDATE fs_nodes SET parent_id=?, name=?, updated_ts=? WHERE id=?').run(targetParentId, finalName, nowSec(), id)
  return getNode(id)
}

function copyNode(id, targetParentId) {
  const source = getNode(id)
  if (!source) throw new Error('节点不存在')
  if (source.type === 'folder') {
    const copy = createNode({ name: `${source.name} 副本`, type: 'folder', parentId: targetParentId, ownerId: source.ownerId, share: source.share })
    const children = db.prepare('SELECT * FROM fs_nodes WHERE parent_id=? AND trashed=0').all(id).map(toNode)
    for (const child of children) copyNode(child.id, copy.id)
    return copy
  }
  const blob = readBlob(id)
  const copy = createNode({ name: source.name, type: 'file', parentId: targetParentId, ownerId: source.ownerId, mime: source.mime, size: source.size })
  if (blob) saveBlob(copy.id, blob)
  return copy
}

function listTrash(ownerId) {
  const rows = ownerId
    ? db.prepare('SELECT * FROM fs_nodes WHERE trashed=1 AND owner_id=? ORDER BY trashed_ts DESC').all(String(ownerId))
    : db.prepare('SELECT * FROM fs_nodes WHERE trashed=1 ORDER BY trashed_ts DESC').all()
  return rows.map((row) => {
    const node = toNode(row)
    return {
      id: node.id,
      name: node.name,
      type: node.type,
      ...(node.ownerId ? { ownerId: node.ownerId } : {}),
      size: node.size ?? 0,
      deletedAt: (node.trashedTs || 0) * 1000,
    }
  })
}

function emptyTrash(ownerId) {
  const ids = ownerId
    ? db.prepare('SELECT id FROM fs_nodes WHERE trashed=1 AND owner_id=?').all(String(ownerId)).map((r) => r.id)
    : db.prepare('SELECT id FROM fs_nodes WHERE trashed=1').all().map((r) => r.id)
  let removed = 0
  for (const id of ids) removed += purgeNode(id)
  return removed
}

function isSystemDirectory(node) { return !!node.system }

// 覆盖文件内容后同步元数据（画布资产走 PUT /api/fs/raw/:id 时调用）。
function updateFileMeta(id, meta) {
  const node = getNode(id)
  if (!node || node.type !== 'file') throw new Error('文件不存在')
  db.prepare('UPDATE fs_nodes SET mime=COALESCE(?,mime), size=COALESCE(?,size), updated_ts=? WHERE id=?')
    .run(meta?.mime ?? null, Number.isFinite(meta?.size) ? meta.size : null, nowSec(), id)
  return getNode(id)
}

function canReadNode(user, node) {
  if (isInTrash(node.id)) return false
  const share = node.share || shareZoneOf(node.id)
  if (share) return share === 'public' || (share.startsWith('department:') && (user.role === 'superadmin' || share.slice('department:'.length) === user.departmentId))
  return !node.ownerId || node.ownerId === user.id
}

module.exports = {
  blobPath, hasBlob, saveBlob, saveBlobAsync, saveBlobFromFile, readBlob, readBlobAsync, statBlob,
  getNode, listChildren, createNode, ensureFolder,
  ensureSystemRoot, ensureUserFolder, ensureCanvasRoot, ensurePublicRoot,
  createCanvasProjectFolder,
  isInTrash, isTrashedDirect, isWithinRoot, shareZoneOf, canReadNode,
  removeNode, purgeNode, restoreNode, renameNode, moveNode, copyNode,
  updateFileMeta,
  listTrash, emptyTrash,
}
