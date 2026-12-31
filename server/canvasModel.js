'use strict'
const { randomUUID } = require('node:crypto')
const { db, transaction } = require('./ccsDb.js')
const { listAuthUsers } = require('./auth.js')
const { getNode, isInTrash, isWithinRoot, removeNode, restoreNode } = require('./fsStore.js')

const MODES = ['t2i', 'i2i', 't2v', 'i2v', 'v2v', 'ia2v']
const STATUSES = ['idle', 'queued', 'running', 'ready', 'error']

const now = () => Date.now()
const json = (value) => JSON.stringify(value ?? null)

function num(v, d = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : d
}

function str(v, d = '') {
  if (typeof v === 'string') return v
  return v == null ? d : String(v)
}

class CanvasConflictError extends Error {
  constructor() {
    super('画布已被其他窗口修改，请刷新后重试')
    this.name = 'CanvasConflictError'
  }
}

function safeMediaRef(raw, role) {
  if (!raw || typeof raw !== 'object') return null
  const r = raw
  const nodeId = str(r.nodeId)
  if (!nodeId) return null
  const ref = { nodeId, url: str(r.url) || `/api/fs/raw/${nodeId}`, role }
  const nameNode = getNode(nodeId)
  const name = nameNode?.name || str(r.name).trim() || ''
  if (name) ref.name = name.slice(0, 240)
  if (r.kind === 'video' || r.kind === 'image' || r.kind === 'audio' || r.kind === 'file') ref.kind = r.kind
  if (r.w != null) ref.w = num(r.w)
  if (r.h != null) ref.h = num(r.h)
  if (typeof r.poster === 'string' && r.poster.startsWith('data:image/jpeg;base64,') && r.poster.length <= 1_200_000) ref.poster = r.poster
  if (r.posterVersion != null) ref.posterVersion = Math.max(0, Math.min(10, Math.round(num(r.posterVersion))))
  if (r.prompt != null) ref.prompt = str(r.prompt)
  return ref
}

function safeTextRef(raw, role) {
  if (!raw || typeof raw !== 'object') return null
  const r = raw
  const text = str(r.text).trim()
  if (!text) return null
  const artifactId = str(r.artifactId) || randomUUID()
  const ref = { artifactId, text, role }
  if (r.prompt != null) ref.prompt = str(r.prompt)
  return ref
}

function safeHubState(raw) {
  if (!raw || typeof raw !== 'object') return null
  const r = raw
  const kind = r.kind === 'run' ? 'run' : r.kind === 'junction' ? 'junction' : null
  if (!kind) return null
  const params = r.params && typeof r.params === 'object' && !Array.isArray(r.params) ? r.params : {}
  const hub = {
    kind,
    ...(r.appId != null ? { appId: str(r.appId) } : {}),
    ...(r.sourceCardId != null ? { sourceCardId: str(r.sourceCardId) } : {}),
    ...(Array.isArray(r.outputCardIds) ? { outputCardIds: r.outputCardIds.map(str).filter(Boolean) } : {}),
    params: {
      prompt: str(params.prompt),
      mode: MODES.includes(params.mode) ? params.mode : 't2i',
      platform: params.platform === 'comfy' ? 'comfy' : 'api',
      engine: str(params.engine),
      model: str(params.model),
      ...(params.sizeMode === 'auto' || params.sizeMode === 'system' || params.sizeMode === 'custom' ? { sizeMode: params.sizeMode } : {}),
      ...(params.ratio != null ? { ratio: str(params.ratio) } : {}),
      ...(params.resolution === '1k' || params.resolution === '2k' || params.resolution === '4k' ? { resolution: params.resolution } : {}),
      ...(params.quality === 'auto' || params.quality === 'standard' || params.quality === 'hd' || params.quality === 'high' ? { quality: params.quality } : {}),
      ...(params.count != null ? { count: Math.max(1, Math.min(10, num(params.count, 1))) } : {}),
      ...(params.protocolParams && typeof params.protocolParams === 'object' && !Array.isArray(params.protocolParams) ? { protocolParams: { ...params.protocolParams } } : {}),
    },
    ...(r.startedAt != null ? { startedAt: num(r.startedAt) } : {}),
    collapsed: r.collapsed !== false,
  }
  return hub
}

function safeCard(raw) {
  const ts = now()
  const r = (raw && typeof raw === 'object' ? raw : {})
  const inputs = (Array.isArray(r.inputs) ? r.inputs : []).map(i => safeMediaRef(i, 'input')).filter(Boolean)
  const history = (Array.isArray(r.history) ? r.history : []).map(i => safeMediaRef(i, 'result')).filter(Boolean)
  const result = r.result ? safeMediaRef(r.result, 'result') : null
  const textHistory = (Array.isArray(r.textHistory) ? r.textHistory : []).map(i => safeTextRef(i, 'result')).filter(Boolean)
  const textResult = r.textResult ? safeTextRef(r.textResult, 'result') : null
  const p = (r.params && typeof r.params === 'object' ? r.params : {})
  const run = (r.run && typeof r.run === 'object' ? r.run : {})
  const mode = MODES.includes(p.mode) ? p.mode : inputs.length ? 'i2i' : 't2i'
  const hub = safeHubState(r.hub)
  const legacySkill = r.kind === 'skill'
  const acceptedKind = r.kind === 'generator' || r.kind === 'junction' || r.kind === 'sticky' || r.kind === 'prompt' || r.kind === 'image' || r.kind === 'group' || r.kind === 'llm' || r.kind === 'table' ? r.kind : undefined
  const migratedKind = legacySkill ? 'llm' : acceptedKind
  const recoveredKind = migratedKind || (!acceptedKind && hub?.kind === 'junction' && str(r.title) === '转接点' ? 'junction' : undefined)
  const isJunction = recoveredKind === 'junction'
  const legacyJunction = isJunction && !acceptedKind
  const safeWidth = legacyJunction && num(r.w) === 220 ? 68 : num(r.w, isJunction ? 68 : 300)
  const safeHeight = legacyJunction && num(r.h) === 160 ? 42 : num(r.h, isJunction ? 42 : 340)
  const card = {
    id: str(r.id) || randomUUID(),
    x: num(r.x),
    y: num(r.y),
    w: Math.max(isJunction ? 48 : 220, safeWidth),
    h: Math.max(isJunction ? 32 : 160, safeHeight),
    inputs,
    params: { prompt: str(p.prompt), mode, platform: p.platform === 'comfy' ? 'comfy' : 'api', engine: str(p.engine), model: str(p.model) },
    result,
    history,
    run: { status: STATUSES.includes(run.status) ? run.status : 'idle' },
    createdAt: num(r.createdAt, ts),
    updatedAt: ts,
  }
  if (r.appId != null) card.appId = str(r.appId)
  if (recoveredKind) card.kind = recoveredKind
  if (r.groupId != null) card.groupId = str(r.groupId)
  if (r.title != null) card.title = str(r.title)
  if (!card.kind && !card.appId && !result && inputs[0]?.name) card.title = inputs[0].name
  if (!card.kind && card.title === '新建分组' && card.w === 560 && card.h === 380 && !inputs.length && !result) card.kind = 'group'
  if (textResult) card.textResult = textResult
  if (textHistory.length) card.textHistory = textHistory
  if (hub) card.hub = hub
  if (p.negativePrompt != null) card.params.negativePrompt = str(p.negativePrompt)
  if (p.size != null) card.params.size = str(p.size)
  if (p.sizeMode === 'system' || p.sizeMode === 'custom') card.params.sizeMode = p.sizeMode
  else if (p.sizeMode === 'auto') card.params.sizeMode = 'auto'
  if (p.resolution === '1k' || p.resolution === '2k' || p.resolution === '4k') card.params.resolution = p.resolution
  if (p.customWidth != null) card.params.customWidth = Math.max(1, Math.round(num(p.customWidth)))
  if (p.customHeight != null) card.params.customHeight = Math.max(1, Math.round(num(p.customHeight)))
  if (p.quality === 'standard' || p.quality === 'hd' || p.quality === 'high') card.params.quality = p.quality
  else if (p.quality === 'auto') card.params.quality = 'auto'
  if (p.ratio != null) card.params.ratio = str(p.ratio)
  if (p.count != null) card.params.count = Math.max(1, Math.min(10, num(p.count, 1)))
  if (p.protocolParams && typeof p.protocolParams === 'object' && !Array.isArray(p.protocolParams)) {
    card.params.protocolParams = { ...p.protocolParams }
  }
  if (legacySkill) {
    const protocolParams = card.params.protocolParams || {}
    card.params.protocolParams = { ...protocolParams, llmExecutionMode: 'skill', llmSkillId: str(protocolParams.skillId), llmOutputMode: 'text', migratedFromStandaloneSkill: true }
    card.appId = 'canvas.llm'
    card.title = str(r.title) && str(r.title) !== 'Skill' ? str(r.title) : '原 Skill 节点'
    card.w = Math.max(360, card.w)
    card.h = Math.max(310, card.h)
  }
  if (run.taskId != null) card.run.taskId = str(run.taskId)
  if (run.startedAt != null) card.run.startedAt = num(run.startedAt)
  if (run.error != null) card.run.error = str(run.error)
  return card
}

function safeConnection(raw) {
  if (!raw || typeof raw !== 'object') return null
  const r = raw
  const from = str(r.from)
  const to = str(r.to)
  if (!from || !to || from === to) return null
  const conn = { id: str(r.id) || randomUUID(), from, to, kind: r.kind === 'flow' ? 'flow' : 'ref' }
  if (r.fromPort) conn.fromPort = str(r.fromPort)
  if (r.toPort) conn.toPort = str(r.toPort)
  const hub = safeHubState(r.hub)
  if (hub) conn.hub = hub
  return conn
}

function cardNodeIds(card) {
  return [...card.inputs.map(ref => ref.nodeId), ...(card.result ? [card.result.nodeId] : []), ...card.history.map(ref => ref.nodeId)].filter(Boolean)
}

function documentNodeIds(doc) {
  return new Set(doc.cards.flatMap(cardNodeIds))
}

function defaultDocument(id, ownerId, title, projectId) {
  const ts = now()
  // 独立单用户版：画布固定「仅自己可见」，不做共享/成员/邀请。
  return { id, ...(projectId ? { projectId } : {}), ownerId, title, visibility: 'private', members: [], cards: [], connections: [], assetLibrarySources: [], viewport: { x: 0, y: 0, scale: 1 }, version: 1, createdAt: ts, updatedAt: ts, access: 'owner' }
}

function parseDocument(row) {
  let raw = {}
  try { raw = JSON.parse(row.document_json) } catch { raw = {} }
  const cards = (Array.isArray(raw.cards) ? raw.cards : []).map(safeCard)
  const ids = new Set(cards.map(c => c.id))
  const connections = (Array.isArray(raw.connections) ? raw.connections : []).map(safeConnection).filter(conn => conn !== null && ids.has(conn.from) && ids.has(conn.to))
  const assetLibrarySources = safeAssetLibrarySources(raw.assetLibrarySources)
  return {
    id: row.id,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ownerId: row.owner_id,
    title: row.title,
    visibility: 'private',
    members: [],
    cards,
    connections,
    assetLibrarySources,
    viewport: { x: num(raw.viewport?.x), y: num(raw.viewport?.y), scale: Math.max(0.2, Math.min(4, num(raw.viewport?.scale, 1))) },
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function safeAssetLibrarySources(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const result = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const raw = item
    const type = raw.type === 'canvas' || raw.type === 'folder' ? raw.type : null
    const id = str(raw.id).trim()
    if (!type || !id || seen.has(`${type}:${id}`)) continue
    seen.add(`${type}:${id}`)
    const scope = raw.scope === 'mine' || raw.scope === 'shared' || raw.scope === 'folder' ? raw.scope : undefined
    result.push({ type, id, name: str(raw.name).trim().slice(0, 160) || '未命名来源', ...(scope ? { scope } : {}) })
    if (result.length >= 50) break
  }
  return result
}

function firstVisual(doc) {
  for (const card of doc.cards) {
    const ref = card.result || card.inputs[0]
    if (ref?.url) return ref.url
  }
  return undefined
}

function summaryOf(doc, viewer, ownerName = '已删除用户') {
  const thumb = firstVisual(doc)
  return {
    id: doc.id,
    ...(doc.projectId ? { projectId: doc.projectId } : {}),
    ownerId: doc.ownerId,
    ownerName,
    title: doc.title,
    visibility: doc.visibility,
    members: doc.members,
    mine: doc.ownerId === viewer.id,
    access: doc.ownerId === viewer.id ? 'owner' : 'read',
    cardCount: doc.cards.length,
    ...(thumb ? { thumbnail: thumb } : {}),
    version: doc.version,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}

function trashSummaryOf(row, viewer, ownerName) {
  const doc = parseDocument(row)
  return { ...summaryOf(doc, viewer, ownerName), deletedAt: row.deleted_at || row.updated_at }
}

function rowById(id) {
  return db.prepare('SELECT * FROM canvases WHERE id=?').get(id)
}

function canvasAccess(row, viewer) {
  if (row.deleted_at !== null) return null
  if (row.project_id && (!getNode(row.project_id) || isInTrash(row.project_id))) return null
  if (row.owner_id === viewer.id) return 'owner'
  // 独立单用户版：仅创建者本人可访问。
  return null
}

function canView(row, viewer) {
  return canvasAccess(row, viewer) !== null
}

function canEditCanvas(id, viewer) {
  const row = rowById(id)
  const access = row ? canvasAccess(row, viewer) : null
  return access === 'edit' || access === 'owner'
}

function documentReferencesNode(doc, nodeId) {
  return doc.cards.some(card => card.inputs.some(media => media.nodeId === nodeId) || card.result?.nodeId === nodeId || card.history.some(media => media.nodeId === nodeId))
}

function canViewCanvasMedia(nodeId, viewer, canvasId) {
  const rows = canvasId ? [rowById(canvasId)].filter(Boolean) : db.prepare('SELECT * FROM canvases WHERE deleted_at IS NULL').all()
  return rows.some(row => canView(row, viewer) && documentReferencesNode(parseDocument(row), nodeId))
}

function canManage(row, viewer) {
  return row.owner_id === viewer.id
}

function hasActiveProject(row) {
  return !row.project_id || (!!getNode(row.project_id) && !isInTrash(row.project_id))
}

function requireViewable(id, viewer) {
  const row = rowById(id)
  if (!row || !canView(row, viewer)) throw new Error('画布不存在或无权访问')
  return row
}

function listCanvases(viewer) {
  const rows = db.prepare('SELECT * FROM canvases WHERE deleted_at IS NULL AND owner_id=? ORDER BY updated_at DESC').all(viewer.id)
  const ownerNames = new Map(listAuthUsers().map(user => [user.id, user.username]))
  return rows.filter(hasActiveProject).map(row => summaryOf(parseDocument(row), viewer, ownerNames.get(row.owner_id)))
}

function listTrashedCanvases(viewer) {
  const rows = db.prepare('SELECT * FROM canvases WHERE deleted_at IS NOT NULL AND owner_id=? ORDER BY deleted_at DESC').all(viewer.id)
  const ownerNames = new Map(listAuthUsers().map(user => [user.id, user.username]))
  return rows.filter(hasActiveProject).map(row => trashSummaryOf(row, viewer, ownerNames.get(row.owner_id)))
}

function createCanvas(input) {
  const id = randomUUID()
  const ownerId = input.viewer.id
  const title = str(input.title, '').trim() || '未命名项目'
  // 独立单用户版：固定「仅自己可见」，不接收前端传的 visibility/members。
  const visibility = 'private'
  const members = []
  const doc = defaultDocument(id, ownerId, title, input.projectId)
  db.prepare('INSERT INTO canvases(id,project_id,owner_id,title,visibility,document_json,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, input.projectId || null, ownerId, title, visibility, json(doc), 1, doc.createdAt, doc.updatedAt)
  return doc
}

function getCanvas(id, viewer) {
  const row = requireViewable(id, viewer)
  return { ...parseDocument(row), access: canvasAccess(row, viewer) || 'read' }
}

function updateCanvas(id, viewer, input) {
  const row = requireViewable(id, viewer)
  if ((input.document !== undefined || input.title !== undefined) && !canEditCanvas(id, viewer)) throw new Error('当前邀请仅允许查看，不能编辑画布')
  if (input.baseVersion !== undefined && Number(input.baseVersion) !== row.version) throw new CanvasConflictError()
  const current = parseDocument(row)
  const patch = input.document || {}
  const cards = Array.isArray(patch.cards) ? patch.cards.map(safeCard) : current.cards
  const ids = new Set(cards.map(c => c.id))
  const connections = (Array.isArray(patch.connections) ? patch.connections.map(safeConnection) : current.connections).filter(conn => conn !== null && ids.has(conn.from) && ids.has(conn.to))
  const viewport = patch.viewport ? { x: num(patch.viewport.x), y: num(patch.viewport.y), scale: Math.max(0.2, Math.min(4, num(patch.viewport.scale, 1))) } : current.viewport
  const assetLibrarySources = patch.assetLibrarySources === undefined ? current.assetLibrarySources : safeAssetLibrarySources(patch.assetLibrarySources)
  const title = str(input.title ?? patch.title ?? current.title).trim() || current.title
  // 独立单用户版：可见范围与成员始终固定，前端传入的 visibility/members 一律忽略。
  const ts = now()
  const version = row.version + 1
  const saved = { ...current, title, cards, connections, assetLibrarySources, viewport, version, updatedAt: ts, access: canvasAccess(row, viewer) || 'read' }
  db.prepare('UPDATE canvases SET title=?,document_json=?,version=?,updated_at=? WHERE id=?').run(title, json(saved), version, ts, id)
  return saved
}

function syncCanvas(id, viewer, input) {
  const row = requireViewable(id, viewer)
  if (!canEditCanvas(id, viewer)) throw new Error('没有该数据的编辑权限')
  const current = parseDocument(row)
  const deleted = new Set((input.deletedIds || []).map(String).filter(Boolean))
  const byId = new Map(current.cards.filter(card => !deleted.has(card.id)).map(card => [card.id, card]))
  for (const raw of input.upserts || []) {
    const card = safeCard(raw)
    if (!deleted.has(card.id)) byId.set(card.id, card)
  }
  const cards = [...byId.values()]
  if (current.projectId) {
    const previousReferences = documentNodeIds(current)
    const nextReferences = documentNodeIds({ ...current, cards })
    for (const nodeId of nextReferences) {
      if (!previousReferences.has(nodeId) && isInTrash(nodeId) && isWithinRoot(current.projectId, nodeId)) restoreNode(nodeId)
    }
  }
  if (deleted.size && current.projectId) {
    const candidates = new Set(current.cards.filter(card => deleted.has(card.id)).flatMap(cardNodeIds))
    const retained = documentNodeIds({ ...current, cards })
    const otherRows = db.prepare('SELECT * FROM canvases WHERE id<>?').all(id)
    for (const otherRow of otherRows) {
      for (const nodeId of documentNodeIds(parseDocument(otherRow))) retained.add(nodeId)
    }
    for (const nodeId of candidates) {
      if (!retained.has(nodeId) && isWithinRoot(current.projectId, nodeId) && !isInTrash(nodeId)) removeNode(nodeId)
    }
  }
  const ids = new Set(cards.map(c => c.id))
  const connections = (input.connections ? input.connections.map(safeConnection) : current.connections).filter(conn => conn !== null && ids.has(conn.from) && ids.has(conn.to))
  const viewport = input.viewport ? { x: num(input.viewport.x, current.viewport.x), y: num(input.viewport.y, current.viewport.y), scale: Math.max(Number.MIN_VALUE, num(input.viewport.scale, current.viewport.scale)) } : current.viewport
  const assetLibrarySources = input.assetLibrarySources === undefined ? current.assetLibrarySources : safeAssetLibrarySources(input.assetLibrarySources)
  const ts = now()
  const saved = { ...current, cards, connections, assetLibrarySources, viewport, version: row.version + 1, updatedAt: ts, access: canvasAccess(row, viewer) || 'read' }
  db.prepare('UPDATE canvases SET document_json=?,version=?,updated_at=? WHERE id=?').run(json(saved), saved.version, ts, id)
  return saved
}

function trashCanvas(id, viewer) {
  const row = rowById(id)
  if (!row || !canManage(row, viewer)) throw new Error('画布不存在或无权删除')
  if (row.deleted_at !== null) return
  db.prepare('UPDATE canvases SET deleted_at=?,updated_at=? WHERE id=?').run(now(), now(), id)
}

function purgeCanvas(id, viewer) {
  const row = rowById(id)
  if (!row || row.deleted_at === null || !canManage(row, viewer)) throw new Error('回收站中不存在该项目或无权删除')
  transaction(() => {
    db.prepare('DELETE FROM canvases WHERE id=?').run(id)
  })
}

function deleteCanvasesForProjectRoot(rootId) {
  const rows = db.prepare('SELECT id,project_id FROM canvases WHERE project_id IS NOT NULL').all()
  const ids = rows.filter(row => row.project_id && (row.project_id === rootId || isWithinRoot(rootId, row.project_id))).map(row => row.id)
  if (!ids.length) return 0
  transaction(() => {
    for (const id of ids) {
      db.prepare('DELETE FROM canvases WHERE id=?').run(id)
    }
  })
  return ids.length
}

function restoreCanvas(id, viewer) {
  const row = rowById(id)
  if (!row || row.deleted_at === null || !canManage(row, viewer)) throw new Error('回收站中不存在该项目或无权恢复')
  db.prepare('UPDATE canvases SET deleted_at=NULL,updated_at=? WHERE id=?').run(now(), id)
}

module.exports = {
  CanvasConflictError,
  canEditCanvas,
  canViewCanvasMedia,
  listCanvases,
  listTrashedCanvases,
  createCanvas,
  getCanvas,
  updateCanvas,
  syncCanvas,
  trashCanvas,
  purgeCanvas,
  deleteCanvasesForProjectRoot,
  restoreCanvas,
}