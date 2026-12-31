'use strict'
// MCP 生图产物落画布文档（2026-11-10 拍板：MCP 生图含本地轨跟随账号落画布）。
// 网关按 token→账号映射以 X-MCP-Act-As 身份调用画布服务（auth.serviceAuthOrSession 解析），
// 本模块负责两件事：
//   1. resolveMcpCanvas：给账号找（没有就建）一张固定的「MCP 生图」画布 —— 每账号一张，
//      不每次新建刷爆列表；显式指定的画布 id 必须属于该账号，否则 403（防跨账号写入）。
//   2. appendImageNode：把已落 fs 的生成图作为 image 节点追加进画布文档（doc_json）。
//      文档里只挂引用（content 指向 /api/fs/raw/<nodeId>），字节仍在 data/blobs ——
//      与网页端 storeServerImage 之后的节点形态完全一致（image-storage.ts:92），前端零适配。
// 并发：用户浏览器开着同一张画布时，本模块 version+1 直写会让浏览器下次保存撞
// docWriteDecision conflict（canvasAppModel.js:62-66）—— 既有保护，刷新后可存，不新增处理。
const { randomUUID } = require('node:crypto')
const { db } = require('./ccsDb.js')
const canvasAppModel = require('./canvasAppModel.js')

const DEFAULT_NODE_SIZES = {
  image: { width: 340, height: 240 },
  video: { width: 420, height: 236 },
  audio: { width: 340, height: 120 },
  text: { width: 340, height: 240 },
  config: { width: 340, height: 240 },
  group: { width: 760, height: 480 },
  'batch-table': { width: 760, height: 420 },
  'character-card': { width: 372, height: 380 },
  storyboard: { width: 840, height: 460 },
}

const CANVAS_MCP_TOOLS = [
  {
    name: 'list_canvases',
    description: '列出当前账号下全部无限画布项目（id、标题、节点数、连线数、更新时间）',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_canvas',
    description: '在当前账号下新建一个空白无限画布项目，返回画布 id 与标题',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '画布名称，可选，默认「未命名画布」' },
      },
    },
  },
  {
    name: 'get_canvas_snapshot',
    description: '读取指定画布快照；大画布建议传 summary=true 或 nodeIds 按需展开',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        canvasId: { type: 'string', description: '画布项目 id（见 list_canvases）' },
        summary: { type: 'boolean', description: 'true 返回紧凑摘要（省略完整 metadata）' },
        nodeIds: { type: 'array', items: { type: 'string' }, description: '仅展开指定节点详情' },
      },
      required: ['canvasId'],
    },
  },
  {
    name: 'apply_canvas_ops',
    description: '批量编排画布节点与连线（支持 expectedVersion 乐观锁与 operationId 幂等重放）',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        canvasId: { type: 'string', description: '目标画布项目 id' },
        expectedVersion: { type: 'number', description: '可选，版本不一致时拒写并返回最新版本号' },
        operationId: { type: 'string', description: '可选，同 id 重试直接回放上次结果' },
        ops: {
          type: 'array',
          description: '按顺序执行的画布操作列表',
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['add_node', 'update_node', 'delete_node', 'connect_nodes', 'disconnect_nodes', 'delete_connections'],
              },
              id: { type: 'string' },
              ids: { type: 'array', items: { type: 'string' } },
              nodeId: { type: 'string' },
              nodeType: { type: 'string' },
              title: { type: 'string' },
              position: { type: 'object' },
              width: { type: 'number' },
              height: { type: 'number' },
              metadata: { type: 'object' },
              fromNodeId: { type: 'string' },
              toNodeId: { type: 'string' },
              connectionId: { type: 'string' },
            },
            required: ['type'],
          },
        },
      },
      required: ['canvasId', 'ops'],
    },
  },
]

function getCanvasMcpTools({ readOnly = false, canvasId = '' } = {}) {
  const pinned = Boolean(canvasId)
  return CANVAS_MCP_TOOLS
    .filter((tool) => (!readOnly || tool.readOnly))
    .filter((tool) => (!pinned || (tool.name !== 'list_canvases' && tool.name !== 'create_canvas')))
    .map(({ readOnly: _ro, ...schema }) => schema)
}

const OP_RECEIPT_TTL_MS = 10 * 60 * 1000
const OP_RECEIPT_MAX = 500
const opReceipts = new Map()

function pruneOpReceipts(now = Date.now()) {
  for (const [key, entry] of opReceipts) {
    if (entry.expiresAt <= now) opReceipts.delete(key)
  }
  while (opReceipts.size > OP_RECEIPT_MAX) {
    const oldest = opReceipts.keys().next().value
    if (oldest === undefined) break
    opReceipts.delete(oldest)
  }
}

function sanitizeSnapshotDoc(row, options = {}) {
  const doc = row.doc || {}
  const summary = Boolean(options.summary)
  const filterIds = Array.isArray(options.nodeIds) && options.nodeIds.length
    ? new Set(options.nodeIds.map((id) => String(id)))
    : null
  const rawNodes = Array.isArray(doc.nodes) ? doc.nodes : []
  const rawConnections = Array.isArray(doc.connections) ? doc.connections : []
  const nodes = rawNodes
    .filter((n) => (!filterIds || filterIds.has(String(n.id))))
    .map((n) => {
      if (summary && !filterIds) {
        return {
          id: n.id,
          type: n.type,
          title: n.title,
          position: n.position,
          width: n.width,
          height: n.height,
          status: n.metadata && typeof n.metadata === 'object' ? n.metadata.status : undefined,
        }
      }
      return {
        id: n.id,
        type: n.type,
        title: n.title,
        position: n.position,
        width: n.width,
        height: n.height,
        metadata: n.metadata,
      }
    })
  return {
    id: row.id,
    title: row.title,
    version: row.version,
    updatedAt: row.updatedAt,
    summary,
    nodeCount: rawNodes.length,
    connectionCount: rawConnections.length,
    nodes,
    connections: summary && !filterIds ? [] : rawConnections,
  }
}

function applyCanvasOps(docId, user, ops, options = {}) {
  if (!user || !user.id) throw new Error('缺少用户身份')
  const list = Array.isArray(ops) ? ops : []
  if (!list.length) throw new Error('ops 不能为空数组')

  const expectedVersion = options.expectedVersion !== undefined && options.expectedVersion !== null && options.expectedVersion !== ''
    ? Number(options.expectedVersion)
    : undefined
  if (expectedVersion !== undefined && !Number.isFinite(expectedVersion)) {
    const err = new Error('expectedVersion 必须是数字')
    err.status = 400
    throw err
  }
  const operationId = typeof options.operationId === 'string' ? options.operationId.trim() : ''
  const receiptKey = operationId ? `${user.id}:${String(docId || '')}:${operationId}` : ''
  if (receiptKey) {
    pruneOpReceipts()
    const cached = opReceipts.get(receiptKey)
    if (cached) return { ...cached.result, replayed: true }
  }

  let lastError = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(String(docId || ''))
    if (!row || row.owner_id !== user.id) {
      const err = new Error(`画布不存在或无权访问：${docId}`)
      err.status = 403
      throw err
    }
    const currentVersion = Number(row.version) || 1
    if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
      const err = new Error(`画布版本冲突：期望 v${expectedVersion}，当前 v${currentVersion}`)
      err.status = 409
      err.code = 'canvas_conflict'
      err.currentVersion = currentVersion
      throw err
    }
    let doc = null
    try { doc = JSON.parse(row.doc_json) } catch { doc = null }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = { nodes: [], connections: [] }
    if (!Array.isArray(doc.nodes)) doc.nodes = []
    if (!Array.isArray(doc.connections)) doc.connections = []

    const addedNodeIds = []
    const skipped = []
    for (let i = 0; i < list.length; i++) {
      const op = list[i]
      if (!op || typeof op !== 'object') {
        skipped.push({ index: i, type: '', reason: 'invalid_op' })
        continue
      }
      const kind = String(op.type || '')
      if (kind === 'add_node') {
        const nodeType = String(op.nodeType || 'text')
        const defSize = DEFAULT_NODE_SIZES[nodeType] || { width: 340, height: 240 }
        const id = String(op.id || `${nodeType}-${randomUUID().slice(0, 8)}`)
        const width = Number(op.width) > 0 ? Number(op.width) : defSize.width
        const height = Number(op.height) > 0 ? Number(op.height) : defSize.height
        const hasPos = op.position && typeof op.position.x === 'number' && typeof op.position.y === 'number'
        const position = hasPos
          ? { x: Number(op.position.x), y: Number(op.position.y) }
          : { x: Math.max(BASE, rightmostEdge(doc.nodes) + GAP), y: BASE }
        const existingIdx = doc.nodes.findIndex((n) => n.id === id)
        const nextNode = {
          id,
          type: nodeType,
          title: String(op.title || nodeType),
          position,
          width,
          height,
          metadata: op.metadata && typeof op.metadata === 'object' ? op.metadata : { status: 'idle' },
        }
        if (existingIdx >= 0) doc.nodes[existingIdx] = nextNode
        else doc.nodes.push(nextNode)
        addedNodeIds.push(id)
      } else if (kind === 'update_node') {
        const targetId = String(op.nodeId || op.id || '')
        const target = doc.nodes.find((n) => n.id === targetId)
        if (!target) {
          skipped.push({ index: i, type: kind, reason: `node_not_found:${targetId}` })
          continue
        }
        if (op.title !== undefined) target.title = String(op.title)
        if (op.position && typeof op.position.x === 'number' && typeof op.position.y === 'number') {
          target.position = { x: Number(op.position.x), y: Number(op.position.y) }
        }
        if (Number(op.width) > 0) target.width = Number(op.width)
        if (Number(op.height) > 0) target.height = Number(op.height)
        if (op.metadata && typeof op.metadata === 'object') {
          target.metadata = { ...(target.metadata || {}), ...op.metadata }
        }
      } else if (kind === 'delete_node') {
        const idList = Array.isArray(op.ids) && op.ids.length
          ? op.ids.map((v) => String(v))
          : [String(op.nodeId || op.id || '')].filter(Boolean)
        const beforeCount = doc.nodes.length
        const idSet = new Set(idList)
        doc.nodes = doc.nodes.filter((n) => !idSet.has(n.id))
        doc.connections = doc.connections.filter((c) => !idSet.has(c.fromNodeId) && !idSet.has(c.toNodeId))
        if (doc.nodes.length === beforeCount) {
          skipped.push({ index: i, type: kind, reason: `node_not_found:${idList.join(',')}` })
        }
      } else if (kind === 'connect_nodes') {
        const fromId = String(op.fromNodeId || '')
        const toId = String(op.toNodeId || '')
        if (!fromId || !toId || fromId === toId) {
          skipped.push({ index: i, type: kind, reason: 'invalid_endpoints' })
          continue
        }
        const fromOk = doc.nodes.some((n) => n.id === fromId)
        const toOk = doc.nodes.some((n) => n.id === toId)
        if (!fromOk || !toOk) {
          skipped.push({ index: i, type: kind, reason: `endpoint_not_found:${fromId}->${toId}` })
          continue
        }
        if (!doc.connections.some((c) => c.fromNodeId === fromId && c.toNodeId === toId)) {
          doc.connections.push({ id: String(op.id || `conn-${randomUUID().slice(0, 8)}`), fromNodeId: fromId, toNodeId: toId })
        }
      } else if (kind === 'disconnect_nodes' || kind === 'delete_connections') {
        if (op.all === true) {
          doc.connections = []
        } else if (Array.isArray(op.ids) && op.ids.length) {
          const idSet = new Set(op.ids.map((v) => String(v)))
          doc.connections = doc.connections.filter((c) => !idSet.has(c.id))
        } else if (op.connectionId || op.id) {
          const cid = String(op.connectionId || op.id)
          doc.connections = doc.connections.filter((c) => c.id !== cid)
        } else if (op.fromNodeId && op.toNodeId) {
          doc.connections = doc.connections.filter(
            (c) => !(c.fromNodeId === String(op.fromNodeId) && c.toNodeId === String(op.toNodeId)),
          )
        } else {
          skipped.push({ index: i, type: kind, reason: 'missing_selector' })
        }
      } else {
        skipped.push({ index: i, type: kind, reason: `unsupported_op:${kind}` })
      }
    }

    try {
      const updated = canvasAppModel.updateDoc(row.id, user, { doc, version: currentVersion })
      const receipt = {
        id: row.id,
        version: updated.version,
        nodeCount: doc.nodes.length,
        connectionCount: doc.connections.length,
        addedNodeIds,
        ...(skipped.length ? { skipped } : {}),
        ...(operationId ? { operationId } : {}),
      }
      if (receiptKey) {
        opReceipts.set(receiptKey, { result: receipt, expiresAt: Date.now() + OP_RECEIPT_TTL_MS })
      }
      return receipt
    } catch (error) {
      lastError = error
      if (error.code !== 'canvas_conflict' || expectedVersion !== undefined) throw error
    }
  }
  throw lastError || new Error('画布写入冲突，重试耗尽')
}

const MCP_CANVAS_TITLE = 'MCP 生图'
// 追加节点的排布：链式往右排（与前端生成节点的 +96 间距同款），批量时一行排开。
const GAP = 96
const BASE = 40
const MAX_DIM = 320

/** 找该用户名下标题为「MCP 生图」的画布；没有就建一张。overrideId 显式指定时校验归属。 */
function resolveMcpCanvas(user, overrideId) {
  if (!user || !user.id) throw new Error('缺少用户身份，无法落画布')
  if (overrideId) {
    const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(String(overrideId))
    if (!row || row.owner_id !== user.id) {
      const error = new Error(`指定的画布不存在或不属于当前账号：${overrideId}`)
      error.status = 403
      throw error
    }
    return row.id
  }
  const row = db.prepare('SELECT id FROM canvas_app_docs WHERE owner_id=? AND title=? ORDER BY created_at ASC LIMIT 1')
    .get(user.id, MCP_CANVAS_TITLE)
  if (row) return row.id
  const created = canvasAppModel.createDoc(user, { title: MCP_CANVAS_TITLE })
  console.log(`[mcp-canvas] 已为账号 ${user.username} 创建画布「${MCP_CANVAS_TITLE}」（${created.id}）`)
  return created.id
}

/** 等比缩进节点格子（最大边 MAX_DIM），读不出尺寸时给方格兜底 —— 不编造假比例。 */
function fitSize(width, height) {
  const w = Number(width) || 0
  const h = Number(height) || 0
  if (!w || !h) return { width: MAX_DIM, height: MAX_DIM }
  const scale = Math.min(1, MAX_DIM / Math.max(w, h))
  return { width: Math.max(64, Math.round(w * scale)), height: Math.max(64, Math.round(h * scale)) }
}

function rightmostEdge(nodes) {
  let max = 0
  for (const node of nodes || []) {
    const edge = (Number(node.position && node.position.x) || 0) + (Number(node.width) || 0)
    if (edge > max) max = edge
  }
  return max
}

/**
 * 把一张已落 fs 的生成图追加进画布文档。item 字段与 persistGeneratedImage 的返回一致：
 * { nodeId, url, width, height, bytes, mime }，prompt/model 可选（节点留痕用）。
 * 版本冲突（浏览器恰好同时保存）重读重试最多 3 次，仍冲突如实抛错 ——
 * 调用方按「图已落资产不丢」兜底，不因追加失败报任务失败。
 */
function appendImageNode(docId, user, item) {
  if (!user || !user.id) throw new Error('缺少用户身份，无法追加画布节点')
  if (!item || !item.nodeId || !item.url) throw new Error('追加画布节点缺少产物引用（nodeId/url）')
  let lastError = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(String(docId))
    if (!row || row.owner_id !== user.id) throw new Error(`画布不存在或不属于当前账号：${docId}`)
    let doc = null
    try { doc = JSON.parse(row.doc_json) } catch { doc = null }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`画布文档损坏，无法追加节点：${docId}`)
    if (!Array.isArray(doc.nodes)) doc.nodes = []
    if (!Array.isArray(doc.connections)) doc.connections = []
    const size = fitSize(item.width, item.height)
    const node = {
      id: randomUUID(),
      type: 'image',
      title: String(item.prompt || '').trim().slice(0, 32) || MCP_CANVAS_TITLE,
      position: { x: Math.max(BASE, rightmostEdge(doc.nodes) + GAP), y: BASE },
      width: size.width,
      height: size.height,
      metadata: {
        content: item.url,
        storageKey: `image:${item.nodeId}`,
        status: 'success',
        naturalWidth: Number(item.width) || 0,
        naturalHeight: Number(item.height) || 0,
        bytes: Number(item.bytes) || 0,
        mimeType: item.mime || item.mimeType || 'image/png',
        ...(String(item.prompt || '').trim() ? { prompt: String(item.prompt).trim() } : {}),
        ...(item.model ? { model: String(item.model) } : {}),
        createdAt: new Date().toISOString(),
      },
    }
    doc.nodes.push(node)
    try {
      // 带上刚读到的 version：与服务端直写同一口径（canvasAppModel.updateDoc 的版本闸）。
      canvasAppModel.updateDoc(row.id, user, { doc, version: Number(row.version) || 1 })
      return node.id
    } catch (error) {
      lastError = error
      if (error.code !== 'canvas_conflict') throw error
    }
  }
  throw lastError || new Error('画布文档写入冲突，重试耗尽')
}

module.exports = {
  resolveMcpCanvas,
  appendImageNode,
  applyCanvasOps,
  sanitizeSnapshotDoc,
  getCanvasMcpTools,
  CANVAS_MCP_TOOLS,
  MCP_CANVAS_TITLE,
}
