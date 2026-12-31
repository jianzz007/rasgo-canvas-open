'use strict'
// canvas-app 增量 Patch 协议纯函数层（零 DB 依赖，便于 Node 单测）。
//
// 支持的 op 类型：
//   - node.upsert { t, id, node }
//   - node.patch  { t, id, set?, unset? }           （节点顶层字段浅合并，跳过 metadata）
//   - node.meta   { t, id, set?, unset? }           （metadata 浅合并）
//   - node.del    { t, id }
//   - conn.upsert { t, id, conn }
//   - conn.del    { t, id }
//   - chat.upsert { t, id, session }
//   - chat.del    { t, id }
//   - meta.set    { t, set?, unset? }               （文档级顶层字段：activeChatId/backgroundMode/showImageInfo/viewport 等）

const { gzipSync, gunzipSync } = require('node:zlib')

const MAX_OPS_RETAIN = 200
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const DOC_META_ALLOW = new Set(['activeChatId', 'backgroundMode', 'showImageInfo', 'viewport', 'updatedAt'])

function isPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function safeKey(k) {
  return typeof k === 'string' && k.length > 0 && !FORBIDDEN_KEYS.has(k)
}

function ensureArray(v) {
  return Array.isArray(v) ? v : []
}

function normalizeOp(raw) {
  if (!isPlainObj(raw) || typeof raw.t !== 'string') return null
  const t = raw.t
  if (t === 'meta.set') {
    const set = {}
    if (isPlainObj(raw.set)) {
      for (const [k, v] of Object.entries(raw.set)) {
        if (safeKey(k) && DOC_META_ALLOW.has(k)) set[k] = v
      }
    }
    const unset = Array.isArray(raw.unset) ? raw.unset.filter((k) => safeKey(k) && DOC_META_ALLOW.has(k)) : []
    if (!Object.keys(set).length && !unset.length) return null
    return { t, ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}) }
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  if (t === 'node.upsert') return isPlainObj(raw.node) ? { t, id, node: { ...raw.node, id } } : null
  if (t === 'node.del' || t === 'conn.del' || t === 'chat.del') return { t, id }
  if (t === 'conn.upsert') return isPlainObj(raw.conn) ? { t, id, conn: { ...raw.conn, id } } : null
  if (t === 'chat.upsert') return isPlainObj(raw.session) ? { t, id, session: { ...raw.session, id } } : null
  if (t === 'node.patch' || t === 'node.meta') {
    const set = {}
    if (isPlainObj(raw.set)) {
      for (const [k, v] of Object.entries(raw.set)) {
        if (!safeKey(k)) continue
        if (t === 'node.patch' && (k === 'id' || k === 'metadata')) continue
        set[k] = v
      }
    }
    const unset = Array.isArray(raw.unset)
      ? raw.unset.filter((k) => safeKey(k) && !(t === 'node.patch' && (k === 'id' || k === 'metadata')))
      : []
    if (!Object.keys(set).length && !unset.length) return null
    return { t, id, ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}) }
  }
  return null
}

function normalizeOps(rawOps) {
  if (!Array.isArray(rawOps)) throw new Error('ops 必须是数组')
  const out = []
  for (const raw of rawOps) {
    const op = normalizeOp(raw)
    if (op) out.push(op)
  }
  return out
}

function upsertById(arr, id, value) {
  const idx = arr.findIndex((item) => item && item.id === id)
  if (idx >= 0) {
    arr[idx] = value
  } else {
    arr.push(value)
  }
}

function removeById(arr, id) {
  const idx = arr.findIndex((item) => item && item.id === id)
  if (idx >= 0) arr.splice(idx, 1)
}

/**
 * 将一组 op 应用到文档对象（返回浅拷贝的新文档对象，内部数组已拷贝）。
 */
function applyOpsToDoc(baseDoc, ops) {
  const doc = isPlainObj(baseDoc) ? { ...baseDoc } : {}
  let nodes = null
  let conns = null
  let chats = null
  const getNodes = () => (nodes ??= ensureArray(doc.nodes).map((x) => (isPlainObj(x) ? x : x)))
  const getConns = () => (conns ??= ensureArray(doc.connections).map((x) => (isPlainObj(x) ? x : x)))
  const getChats = () => (chats ??= ensureArray(doc.chatSessions).map((x) => (isPlainObj(x) ? x : x)))

  for (const op of ops) {
    switch (op.t) {
      case 'node.upsert': {
        upsertById(getNodes(), op.id, op.node)
        break
      }
      case 'node.patch': {
        const list = getNodes()
        const idx = list.findIndex((item) => item && item.id === op.id)
        if (idx < 0) break // 节点已被删除时跳过 patch（冲突检测会先拦截）
        const next = { ...list[idx] }
        if (op.set) Object.assign(next, op.set)
        if (op.unset) {
          for (const k of op.unset) delete next[k]
        }
        next.id = op.id
        list[idx] = next
        break
      }
      case 'node.meta': {
        const list = getNodes()
        const idx = list.findIndex((item) => item && item.id === op.id)
        if (idx < 0) break
        const prev = list[idx]
        const meta = isPlainObj(prev.metadata) ? { ...prev.metadata } : {}
        if (op.set) Object.assign(meta, op.set)
        if (op.unset) {
          for (const k of op.unset) delete meta[k]
        }
        list[idx] = { ...prev, metadata: meta }
        break
      }
      case 'node.del': {
        removeById(getNodes(), op.id)
        break
      }
      case 'conn.upsert': {
        upsertById(getConns(), op.id, op.conn)
        break
      }
      case 'conn.del': {
        removeById(getConns(), op.id)
        break
      }
      case 'chat.upsert': {
        upsertById(getChats(), op.id, op.session)
        break
      }
      case 'chat.del': {
        removeById(getChats(), op.id)
        break
      }
      case 'meta.set': {
        if (op.set) Object.assign(doc, op.set)
        if (op.unset) {
          for (const k of op.unset) delete doc[k]
        }
        break
      }
      default:
        break
    }
  }

  if (nodes !== null) doc.nodes = nodes
  if (conns !== null) doc.connections = conns
  if (chats !== null) doc.chatSessions = chats
  return doc
}

/**
 * 提取一条 op 涉及的字段集合（用于字段级无冲突 rebase 判定）。
 * 返回 { scope, id, fields, destructive }
 */
function touchKeys(op) {
  if (op.t === 'meta.set') {
    const fields = new Set([...Object.keys(op.set || {}), ...(op.unset || [])])
    // viewport / updatedAt 永远允许 last-writer-wins，不作为真冲突源。
    fields.delete('viewport')
    fields.delete('updatedAt')
    return { scope: 'meta', id: '*', fields, destructive: false }
  }
  if (op.t === 'node.patch' || op.t === 'node.meta') {
    const fields = new Set([...Object.keys(op.set || {}), ...(op.unset || [])])
    return { scope: op.t === 'node.meta' ? 'node.meta' : 'node.top', id: op.id, fields, destructive: false }
  }
  if (op.t === 'node.del') return { scope: 'node', id: op.id, fields: null, destructive: true }
  if (op.t === 'node.upsert') return { scope: 'node', id: op.id, fields: null, destructive: false }
  if (op.t === 'conn.del' || op.t === 'conn.upsert') return { scope: 'conn', id: op.id, fields: null, destructive: op.t === 'conn.del' }
  if (op.t === 'chat.del' || op.t === 'chat.upsert') return { scope: 'chat', id: op.id, fields: null, destructive: op.t === 'chat.del' }
  return null
}

function stableEqual(a, b) {
  if (a === b) return true
  if (a == null || b == null || typeof a !== typeof b) return false
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

function getOpFieldValue(op, field) {
  if (op.set && Object.prototype.hasOwnProperty.call(op.set, field)) return { exists: true, value: op.set[field] }
  return { exists: false, value: undefined }
}

/**
 * 判断客户端提交的 localOps 与服务端已落地的 remoteEntries（[{ clientId, ops }]）是否存在真实字段冲突。
 * 同 clientId 的历史写入（自撞）直接视为不冲突。
 */
function detectOpsConflict(localOps, remoteEntries, clientId) {
  for (const entry of remoteEntries) {
    // 自己先前的在途请求：不视为跨端冲突
    if (clientId && entry.clientId && entry.clientId === clientId) continue
    for (const rOp of entry.ops || []) {
      const rt = touchKeys(rOp)
      if (!rt) continue
      for (const lOp of localOps) {
        const lt = touchKeys(lOp)
        if (!lt) continue

        // 文档级 meta：仅当双方改了同一个非 viewport 字段且值不同才算冲突
        if (lt.scope === 'meta' && rt.scope === 'meta') {
          for (const f of lt.fields) {
            if (!rt.fields.has(f)) continue
            if (!stableEqual(getOpFieldValue(lOp, f), getOpFieldValue(rOp, f))) {
              return { conflict: true, reason: `meta.${f}` }
            }
          }
          continue
        }

        if (lt.id !== rt.id) continue

        // 同一个 node：一方删、另一方改/增/再删
        const lIsNode = lt.scope === 'node' || lt.scope === 'node.top' || lt.scope === 'node.meta'
        const rIsNode = rt.scope === 'node' || rt.scope === 'node.top' || rt.scope === 'node.meta'
        if (lIsNode && rIsNode) {
          if (lt.destructive && rt.destructive) continue // 两边都删同一个节点 = 幂等
          if (lt.destructive || rt.destructive) return { conflict: true, reason: `node.${lt.id}.delete` }
          if (lt.scope === 'node' || rt.scope === 'node') {
            if (lOp.t === 'node.upsert' && rOp.t === 'node.upsert' && stableEqual(lOp.node, rOp.node)) continue
            return { conflict: true, reason: `node.${lt.id}.replace` }
          }
          if (lt.scope !== rt.scope) continue // 一个改顶层（如 position），一个改 metadata（如 prompt）= 无冲突
          for (const f of lt.fields) {
            if (!rt.fields.has(f)) continue
            if (!stableEqual(getOpFieldValue(lOp, f), getOpFieldValue(rOp, f))) {
              return { conflict: true, reason: `node.${lt.id}.${f}` }
            }
          }
          continue
        }

        // 同一个 conn
        if (lt.scope === 'conn' && rt.scope === 'conn') {
          if (lt.destructive && rt.destructive) continue
          if (lt.destructive || rt.destructive) return { conflict: true, reason: `conn.${lt.id}.delete` }
          if (!stableEqual(lOp.conn, rOp.conn)) return { conflict: true, reason: `conn.${lt.id}.replace` }
          continue
        }

        // 同一个 chat session
        if (lt.scope === 'chat' && rt.scope === 'chat') {
          if (lt.destructive && rt.destructive) continue
          if (lt.destructive || rt.destructive) return { conflict: true, reason: `chat.${lt.id}.delete` }
          if (!stableEqual(lOp.session, rOp.session)) return { conflict: true, reason: `chat.${lt.id}.replace` }
        }
      }
    }
  }
  return { conflict: false, reason: '' }
}

function compressDocJson(docJson) {
  return gzipSync(Buffer.from(String(docJson || ''), 'utf8'), { level: 6 })
}

function decompressVersionRow(row) {
  if (!row) return ''
  if (row.encoding === 'gzip' && row.doc_gz) {
    return gunzipSync(Buffer.from(row.doc_gz)).toString('utf8')
  }
  return String(row.doc_json || '')
}

module.exports = {
  MAX_OPS_RETAIN,
  normalizeOps,
  applyOpsToDoc,
  detectOpsConflict,
  compressDocJson,
  decompressVersionRow,
}
