'use strict'
// canvas-app（fork 的 infinite-canvas）专用画布文档存储。
// 与旧版 canvases 表的强校验 cards 结构不同，这里对 doc_json 整体透传、零结构校验，
// 文档形状完全由前端 CanvasProject 类型决定（nodes/connections/chatSessions/viewport 等）。
const { createHash, randomUUID } = require('node:crypto')
const { db, transaction } = require('./ccsDb.js')
const {
  MAX_OPS_RETAIN,
  normalizeOps,
  applyOpsToDoc,
  detectOpsConflict,
  compressDocJson,
  decompressVersionRow,
} = require('./canvasPatch.js')

const now = () => Date.now()

function str(v, d = '') {
  if (typeof v === 'string') return v
  return v == null ? d : String(v)
}

function touchRow(row) {
  if (!row) return null
  let doc = null
  try { doc = JSON.parse(row.doc_json) } catch { doc = null }
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // 客户端要把它带回来才能写（见 docWriteDecision）；老库缺列时按 1 计。
    version: Number(row.version) || 1,
    // 最后一次覆盖写的页面实例 id（老数据/老前端为 null）。前端拿它分辨"自己刚写的"与"别人写的"。
    updatedBy: row.updated_by ?? null,
    // 置顶时间戳（ms，null 表示未置顶）。
    pinnedAt: row.pinned_at ? Number(row.pinned_at) : null,
    doc: doc && typeof doc === 'object' ? doc : null,
  }
}

/**
 * 画布标题的**单一事实源是列 `title`**，`doc_json.title` 只是它的镜像。
 *
 * 2026-10-29 踩到的坑：标题在两处各存一份（列 / doc），改名接口只写列，而编辑器读的是
 * `doc.title || row.title`（doc 优先）—— 于是「首页把未命名画布改成 X → 进画布还是未命名画布」。
 * 生产库里已攒下 7 行两处不一致（其中 5 行就是这条路径留下的）。
 *
 * 现在改成「列说话」：写入侧每次落库都把 doc.title 拉齐到列值（本函数），读取侧前端也以列为准
 * （`resolveProjectTitle`）。这样既修好展示，也堵住 drift 的源头 —— 一个持有旧快照的页面再保存，
 * 也只会把 doc.title 写成列上的最新名字，不可能把改名抹掉。
 *
 * 坏 JSON / 非对象文档原样返回：用户文档一律不被这里吃掉。
 */
function withDocTitle(docJson, title) {
  let doc = null
  try { doc = JSON.parse(docJson) } catch { return docJson }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return docJson
  if (doc.title === title) return docJson // 已经一致就别重写整份字符串
  doc.title = title
  return JSON.stringify(doc)
}

/**
 * 判定一次覆盖写能不能接受。
 *
 * - `ok`       客户端带的版本与服务端一致 → 可以写。
 * - `conflict` 不一致 → 说明这段时间别处保存过，**拒绝覆盖**（写下去就是把别人的改动抹掉）。
 * - `legacy`   客户端没带版本（改版之前的前端/其它调用方）→ 沿用旧的盲写行为。
 *   刻意不把它当成冲突：否则没刷新的页面会直接存不进去，比丢数据更难解释。
 */
function docWriteDecision(rowVersion, baseVersion) {
  const base = Number(baseVersion) || 0
  if (!base) return 'legacy'
  return base === (Number(rowVersion) || 1) ? 'ok' : 'conflict'
}

/**
 * 计算用户画布列表的轻量内容指纹（不读 doc_json 大列，仅用 id/updated_at/version/title）。
 * 供 GET /api/canvas-app/projects 在 304 命中时跳过整库读取与 4MB+ JSON.parse/stringify。
 */
function listDocsEtag(viewer, mode = 'full') {
  const rows = db.prepare('SELECT id, updated_at, version, title, pinned_at FROM canvas_app_docs WHERE owner_id=? ORDER BY updated_at DESC').all(viewer.id)
  const hash = createHash('sha1')
  for (const row of rows) {
    hash.update(`${row.id}:${row.updated_at}:${row.version ?? 1}:${row.title}:${row.pinned_at ?? 0}\n`)
  }
  const tagPrefix = mode === 'summary' ? 'pls' : 'pl'
  return `W/"${tagPrefix}-${rows.length}-${hash.digest('hex').slice(0, 16)}"`
}

function listDocs(viewer) {
  const rows = db.prepare('SELECT * FROM canvas_app_docs WHERE owner_id=? ORDER BY updated_at DESC').all(viewer.id)
  // 列表页只需要元信息 + 轻量预览数据；doc 里含完整节点也一并返回，
  // 避免前端再做 N+1 请求（本地单用户场景数据量可控）。
  return rows.map(touchRow).filter(Boolean)
}

function listDocsSummary(viewer) {
  const rows = db
    .prepare('SELECT id, title, created_at, updated_at, version, updated_by, summary_json, pinned_at FROM canvas_app_docs WHERE owner_id=? ORDER BY updated_at DESC')
    .all(viewer.id)
  let readDocStmt = null
  let writeSummaryStmt = null
  return rows.map((row) => {
    let summary = null
    if (row.summary_json) {
      try { summary = JSON.parse(row.summary_json) } catch { summary = null }
    }
    // 存量行未生成过 summary_json 时懒补算一次并回写，之后永远跳过 doc_json 大列读取。
    if (!summary || typeof summary !== 'object') {
      if (!readDocStmt) readDocStmt = db.prepare('SELECT doc_json FROM canvas_app_docs WHERE id=?')
      if (!writeSummaryStmt) writeSummaryStmt = db.prepare('UPDATE canvas_app_docs SET summary_json=? WHERE id=?')
      const full = readDocStmt.get(row.id)
      let parsed = null
      try { parsed = full ? JSON.parse(full.doc_json) : null } catch { parsed = null }
      summary = {
        nodeCount: Array.isArray(parsed?.nodes) ? parsed.nodes.length : 0,
        connectionCount: Array.isArray(parsed?.connections) ? parsed.connections.length : 0,
      }
      try { writeSummaryStmt.run(JSON.stringify(summary), row.id) } catch { /* ignore */ }
    }
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: Number(row.version) || 1,
      updatedBy: row.updated_by ?? null,
      pinnedAt: row.pinned_at ? Number(row.pinned_at) : null,
      summary,
      doc: null,
    }
  })
}

function getDoc(id, viewer) {
  const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(String(id || ''))
  if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')
  return touchRow(row)
}

function createDoc(viewer, input) {
  // 画布 ID 由前端生成（nanoid），前端 URL 与后续 PUT/DELETE 都以它为准。
  // 服务器直接沿用 doc.id，避免"行 ID 与 doc.id 不一致"导致刷新后编辑器打不开。
  const requestedId = str(input?.doc?.id, '').trim()
  const idTaken = requestedId ? db.prepare('SELECT id FROM canvas_app_docs WHERE id=?').get(requestedId) : null
  const id = requestedId && !idTaken ? requestedId : randomUUID()
  const title = str(input?.title, '').trim() || str(input?.doc?.title, '').trim() || '未命名画布'
  const rawDoc = input?.doc && typeof input.doc === 'object' ? input.doc : { nodes: [], connections: [], chatSessions: [], activeChatId: null, backgroundMode: 'lines', showImageInfo: false, viewport: { x: 0, y: 0, k: 1 } }
  const normalizedDoc = rawDoc && !Array.isArray(rawDoc) ? (rawDoc.title === title ? rawDoc : { ...rawDoc, title }) : rawDoc
  const docJson = JSON.stringify(normalizedDoc)
  const summaryJson = JSON.stringify({
    nodeCount: Array.isArray(normalizedDoc?.nodes) ? normalizedDoc.nodes.length : 0,
    connectionCount: Array.isArray(normalizedDoc?.connections) ? normalizedDoc.connections.length : 0,
  })
  const ts = now()
  try {
    db.prepare('INSERT INTO canvas_app_docs(id,owner_id,title,doc_json,created_at,updated_at,summary_json) VALUES (?,?,?,?,?,?,?)')
      .run(id, viewer.id, title, docJson, ts, ts, summaryJson)
  } catch {
    // 兼容无 summary_json 列的旧库副本测试
    db.prepare('INSERT INTO canvas_app_docs(id,owner_id,title,doc_json,created_at,updated_at) VALUES (?,?,?,?,?,?)')
      .run(id, viewer.id, title, docJson, ts, ts)
  }
  return {
    id,
    title,
    createdAt: ts,
    updatedAt: ts,
    version: 1,
    updatedBy: null,
    doc: normalizedDoc && typeof normalizedDoc === 'object' ? normalizedDoc : null,
  }
}

const AUTO_VERSION_INTERVAL_MS = 3 * 60 * 1000
const MAX_VERSIONS_PER_DOC = 25

function insertVersionSnapshot(row, docJson, summaryJson, label, ts) {
  const vid = `ver_${randomUUID()}`
  const gz = compressDocJson(docJson)
  try {
    db.prepare(
      'INSERT INTO canvas_app_versions(id, doc_id, owner_id, version, label, summary_json, doc_json, doc_gz, encoding, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run(vid, row.id, row.owner_id, Number(row.version) || 1, str(label).slice(0, 60), summaryJson || null, '', gz, 'gzip', ts)
  } catch {
    db.prepare(
      'INSERT INTO canvas_app_versions(id, doc_id, owner_id, version, label, summary_json, doc_json, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(vid, row.id, row.owner_id, Number(row.version) || 1, str(label).slice(0, 60), summaryJson || null, docJson, ts)
  }
  const overflow = db
    .prepare('SELECT id FROM canvas_app_versions WHERE doc_id=? AND owner_id=? ORDER BY created_at DESC LIMIT -1 OFFSET ?')
    .all(row.id, row.owner_id, MAX_VERSIONS_PER_DOC)
  if (overflow.length) {
    const del = db.prepare('DELETE FROM canvas_app_versions WHERE id=?')
    for (const old of overflow) del.run(old.id)
  }
  return vid
}

function maybeRecordAutoVersion(row, docJson, summaryJson, ts) {
  try {
    const latest = db
      .prepare('SELECT created_at FROM canvas_app_versions WHERE doc_id=? AND owner_id=? ORDER BY created_at DESC LIMIT 1')
      .get(row.id, row.owner_id)
    if (latest && ts - Number(latest.created_at) < AUTO_VERSION_INTERVAL_MS) return
    insertVersionSnapshot({ ...row, version: (Number(row.version) || 1) + 1 }, docJson, summaryJson, '自动保存快照', ts)
  } catch {
    /* 历史表尚未建立或写失败时不阻塞主保存 */
  }
}

function listDocVersions(docId, viewer) {
  const row = db.prepare('SELECT id, owner_id FROM canvas_app_docs WHERE id=?').get(String(docId || ''))
  if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')
  const rows = db
    .prepare('SELECT id, doc_id, version, label, summary_json, created_at FROM canvas_app_versions WHERE doc_id=? AND owner_id=? ORDER BY created_at DESC')
    .all(row.id, viewer.id)
  return rows.map((item) => {
    let summary = null
    try {
      summary = item.summary_json ? JSON.parse(item.summary_json) : null
    } catch {
      summary = null
    }
    return {
      id: item.id,
      docId: item.doc_id,
      version: Number(item.version) || 1,
      label: item.label || '版本快照',
      summary,
      createdAt: Number(item.created_at) || 0,
    }
  })
}

function createDocVersion(docId, viewer, label) {
  const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(String(docId || ''))
  if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')
  let parsed = null
  try {
    parsed = JSON.parse(row.doc_json)
  } catch {
    parsed = null
  }
  const summaryJson =
    row.summary_json ||
    JSON.stringify({
      nodeCount: Array.isArray(parsed?.nodes) ? parsed.nodes.length : 0,
      connectionCount: Array.isArray(parsed?.connections) ? parsed.connections.length : 0,
    })
  const ts = now()
  const finalLabel = str(label).trim() || '手动快照'
  const id = insertVersionSnapshot(row, row.doc_json, summaryJson, finalLabel, ts)
  return {
    id,
    docId: row.id,
    version: Number(row.version) || 1,
    label: finalLabel,
    summary: JSON.parse(summaryJson),
    createdAt: ts,
  }
}

function restoreDocVersion(docId, viewer, versionId) {
  const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(String(docId || ''))
  if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')
  const target = db
    .prepare('SELECT * FROM canvas_app_versions WHERE id=? AND doc_id=? AND owner_id=?')
    .get(String(versionId || ''), row.id, viewer.id)
  if (!target) throw new Error('指定的历史版本不存在')
  const ts = now()
  insertVersionSnapshot(row, row.doc_json, row.summary_json || null, '恢复前自动备份', ts)
  const restoredDocJson = withDocTitle(decompressVersionRow(target), row.title)
  const nextVersion = (Number(row.version) || 1) + 1
  let parsed = null
  try {
    parsed = JSON.parse(restoredDocJson)
  } catch {
    parsed = null
  }
  const summaryJson = JSON.stringify({
    nodeCount: Array.isArray(parsed?.nodes) ? parsed.nodes.length : 0,
    connectionCount: Array.isArray(parsed?.connections) ? parsed.connections.length : 0,
  })
  db.prepare('UPDATE canvas_app_docs SET doc_json=?, updated_at=?, version=?, summary_json=? WHERE id=?').run(
    restoredDocJson,
    ts,
    nextVersion,
    summaryJson,
    row.id,
  )
  // 整文档恢复后清空旧 op-log，迫使持有旧 baseVersion 的端触发 needFullSync 而不是误 rebase。
  try { db.prepare('DELETE FROM canvas_app_ops WHERE doc_id=?').run(row.id) } catch { /* ignore */ }
  return touchRow(db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(row.id))
}

function updateDoc(id, viewer, input) {
  const docId = String(id || '')
  const hasDocInput = input?.doc !== undefined
  // 若传入了完整 doc，无需从库里再读旧的 doc_json 大列（省去每次保存读取 1MB+ 磁盘页）。
  const row = hasDocInput
    ? db.prepare('SELECT id, owner_id, title, created_at, updated_at, version, updated_by FROM canvas_app_docs WHERE id=?').get(docId)
    : db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(docId)
  if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')
  const decision = docWriteDecision(row.version, input?.version)
  if (decision === 'conflict') {
    // 不写、不合并，只把冲突如实报出去：让前端决定怎么保住两边（见 use-canvas-store 的处理）。
    const error = new Error('这张画布的版本落后了，已拒绝覆盖')
    error.code = 'canvas_conflict'
    error.serverVersion = Number(row.version) || 1
    // 谁把版本号顶旧的。前端认得出"是我自己上一个在途请求"，就不会为一次自撞打断用户。
    error.lastWriter = row.updated_by ?? null
    throw error
  }
  // 标题只认列：doc.title 是镜像，**不许反过来盖列**。
  // （曾经的实现 doc.title 优先，改完名一保存就被旧快照里的「未命名画布」写回去，等于没改。）
  const title = input?.title !== undefined ? (str(input.title).trim() || row.title) : row.title
  let docJson
  let resultDoc = null
  let summaryJson = null
  if (hasDocInput) {
    const rawDoc = input.doc ?? {}
    if (rawDoc && typeof rawDoc === 'object' && !Array.isArray(rawDoc)) {
      resultDoc = rawDoc.title === title ? rawDoc : { ...rawDoc, title }
      docJson = JSON.stringify(resultDoc)
      summaryJson = JSON.stringify({
        nodeCount: Array.isArray(resultDoc.nodes) ? resultDoc.nodes.length : 0,
        connectionCount: Array.isArray(resultDoc.connections) ? resultDoc.connections.length : 0,
      })
    } else {
      docJson = withDocTitle(JSON.stringify(rawDoc), title)
    }
  } else {
    docJson = withDocTitle(row.doc_json, title)
  }
  // 没带 clientId 的老前端不动这一列：留 null 比填个假身份好（前端只会把它当"别人写的"，保守方向）。
  const clientId = typeof input?.clientId === 'string' ? input.clientId.slice(0, 64) : ''
  const updatedBy = clientId || (row.updated_by ?? null)
  const ts = now()
  const nextVersion = (Number(row.version) || 1) + 1
  // 版本一律递增：legacy 盲写（没带版本）也把版本推上去，之后带版本的客户端就能正常比对，
  // 不会因为"服务端从未变过版本"而误判通过。
  if (summaryJson !== null) {
    try {
      db.prepare('UPDATE canvas_app_docs SET title=?, doc_json=?, updated_at=?, version=?, updated_by=?, summary_json=? WHERE id=?')
        .run(title, docJson, ts, nextVersion, updatedBy, summaryJson, docId)
    } catch {
      db.prepare('UPDATE canvas_app_docs SET title=?, doc_json=?, updated_at=?, version=?, updated_by=? WHERE id=?')
        .run(title, docJson, ts, nextVersion, updatedBy, docId)
    }
  } else {
    db.prepare('UPDATE canvas_app_docs SET title=?, doc_json=?, updated_at=?, version=?, updated_by=? WHERE id=?')
      .run(title, docJson, ts, nextVersion, updatedBy, docId)
  }
  // 覆盖写后清空该文档旧 op-log，确保其它旧版本客户端自动收到 needFullSync。
  try { db.prepare('DELETE FROM canvas_app_ops WHERE doc_id=?').run(docId) } catch { /* ignore */ }
  if (typeof maybeRecordAutoVersion === 'function') {
    maybeRecordAutoVersion(row, docJson, summaryJson, ts)
  }
  return {
    id: row.id,
    title,
    createdAt: row.created_at,
    updatedAt: ts,
    version: nextVersion,
    updatedBy,
    doc: resultDoc,
  }
}

/**
 * 增量 Patch 写接口（支持字段级自动 rebase + patchId 幂等重放 + BEGIN IMMEDIATE 事务）。
 *
 * 冲突策略：
 *  - baseVersion === row.version：直接应用 ops 并递增 version；
 *  - baseVersion < row.version：回溯 canvas_app_ops，若 op-log 连续且与本批 ops 字段级无冲突，
 *    自动 rebase 提交并返回 remoteOps 让前端合入内存；否则抛 409（conflict / needFullSync）。
 */
function patchDoc(id, viewer, input) {
  const docId = String(id || '')
  const baseVersion = Number(input?.baseVersion) || 0
  if (!baseVersion) throw new Error('PATCH 缺少 baseVersion')
  const clientId = typeof input?.clientId === 'string' ? input.clientId.slice(0, 64) : ''
  const patchId = typeof input?.patchId === 'string' ? input.patchId.trim().slice(0, 80) : ''
  const ops = normalizeOps(input?.ops)

  return transaction(() => {
    const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(docId)
    if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')

    // 幂等去重：重传（如网络抖动 / keepalive 与普通请求重叠）直接回上次结果。
    if (patchId) {
      const seen = db.prepare('SELECT version, created_at FROM canvas_app_ops WHERE doc_id=? AND patch_id=?').get(docId, patchId)
      if (seen) {
        return {
          id: row.id,
          version: Number(row.version) || 1,
          appliedVersion: Number(seen.version),
          updatedAt: Number(row.updated_at) || Number(seen.created_at),
          appliedOps: 0,
          deduped: true,
          rebased: false,
          remoteOps: [],
        }
      }
    }

    const currentVersion = Number(row.version) || 1
    if (!ops.length) {
      return {
        id: row.id,
        version: currentVersion,
        updatedAt: Number(row.updated_at) || now(),
        appliedOps: 0,
        rebased: false,
        remoteOps: [],
      }
    }

    let rebased = false
    const remoteOpsFlat = []
    if (baseVersion !== currentVersion) {
      if (baseVersion > currentVersion || currentVersion - baseVersion > MAX_OPS_RETAIN) {
        const error = new Error('画布版本差距过大或已全量重置，需要重新同步')
        error.code = 'canvas_conflict'
        error.needFullSync = true
        error.serverVersion = currentVersion
        error.lastWriter = row.updated_by ?? null
        throw error
      }
      const rows = db
        .prepare('SELECT version, client_id, ops_json FROM canvas_app_ops WHERE doc_id=? AND version>? AND version<=? ORDER BY version ASC')
        .all(docId, baseVersion, currentVersion)
      // 若中间有 PUT / restore 抹掉了 op-log，rows.length 会小于版本差，拒绝盲目 rebase。
      if (rows.length !== currentVersion - baseVersion) {
        const error = new Error('画布存在全量覆盖或版本恢复记录，需要重新同步')
        error.code = 'canvas_conflict'
        error.needFullSync = true
        error.serverVersion = currentVersion
        error.lastWriter = row.updated_by ?? null
        throw error
      }
      const remoteEntries = rows.map((r) => {
        let parsedOps = []
        try { parsedOps = JSON.parse(r.ops_json) } catch { parsedOps = [] }
        return { version: Number(r.version), clientId: r.client_id || '', ops: Array.isArray(parsedOps) ? parsedOps : [] }
      })
      const check = detectOpsConflict(ops, remoteEntries, clientId)
      if (check.conflict) {
        const error = new Error(`这张画布在别处同时修改了同一处（${check.reason}），已拒绝覆盖`)
        error.code = 'canvas_conflict'
        error.serverVersion = currentVersion
        error.lastWriter = row.updated_by ?? null
        throw error
      }
      rebased = true
      for (const entry of remoteEntries) {
        if (clientId && entry.clientId && entry.clientId === clientId) continue
        remoteOpsFlat.push(...entry.ops)
      }
    }

    let baseDoc = {}
    try { baseDoc = JSON.parse(row.doc_json) } catch { baseDoc = {} }
    const nextDoc = applyOpsToDoc(baseDoc, ops)
    // 标题单一事实源仍认列值，禁止 patch 改写 title。
    if (nextDoc && typeof nextDoc === 'object' && !Array.isArray(nextDoc)) nextDoc.title = row.title
    const docJson = JSON.stringify(nextDoc)
    const summaryJson = JSON.stringify({
      nodeCount: Array.isArray(nextDoc?.nodes) ? nextDoc.nodes.length : 0,
      connectionCount: Array.isArray(nextDoc?.connections) ? nextDoc.connections.length : 0,
    })
    const ts = now()
    const nextVersion = currentVersion + 1
    const updatedBy = clientId || (row.updated_by ?? null)

    db.prepare('UPDATE canvas_app_docs SET doc_json=?, updated_at=?, version=?, updated_by=?, summary_json=? WHERE id=?')
      .run(docJson, ts, nextVersion, updatedBy, summaryJson, docId)
    db.prepare('INSERT INTO canvas_app_ops(doc_id, version, patch_id, client_id, ops_json, created_at) VALUES (?,?,?,?,?,?)')
      .run(docId, nextVersion, patchId || null, clientId || null, JSON.stringify(ops), ts)
    db.prepare('DELETE FROM canvas_app_ops WHERE doc_id=? AND version<=?')
      .run(docId, nextVersion - MAX_OPS_RETAIN)

    if (typeof maybeRecordAutoVersion === 'function') {
      maybeRecordAutoVersion(row, docJson, summaryJson, ts)
    }

    return {
      id: row.id,
      version: nextVersion,
      updatedAt: ts,
      appliedOps: ops.length,
      rebased,
      remoteOps: remoteOpsFlat,
    }
  })
}

function renameDoc(id, viewer, title) {
  const row = db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(String(id || ''))
  if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')
  const nextTitle = str(title).trim() || row.title
  // 改名必须**同时**写 doc 里的镜像：只改列的话，下一页读到的仍是旧名（2026-10-29 那条
  // 「首页改名 → 进画布还是未命名画布」）。不动 version —— 改名不该让别处的保存撞 409。
  const docJson = withDocTitle(row.doc_json, nextTitle)
  db.prepare('UPDATE canvas_app_docs SET title=?, doc_json=?, updated_at=? WHERE id=?').run(nextTitle, docJson, now(), id)
  return touchRow(db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(id))
}

function pinDoc(id, viewer, pinned) {
  const row = db.prepare('SELECT id, owner_id FROM canvas_app_docs WHERE id=?').get(String(id || ''))
  if (!row || row.owner_id !== viewer.id) throw new Error('画布不存在或无权访问')
  const nextPinnedAt = pinned ? now() : null
  // 置顶只更新 pinned_at 列，不碰 doc_json、version 或 updated_at，避免影响打开中的画布保存与排序基线。
  db.prepare('UPDATE canvas_app_docs SET pinned_at=? WHERE id=?').run(nextPinnedAt, id)
  return touchRow(db.prepare('SELECT * FROM canvas_app_docs WHERE id=?').get(id))
}

function deleteDocs(ids, viewer) {
  const idList = (Array.isArray(ids) ? ids : [ids]).map(str).filter(Boolean)
  if (!idList.length) return 0
  let deleted = 0
  transaction(() => {
    const stmt = db.prepare('DELETE FROM canvas_app_docs WHERE id=? AND owner_id=?')
    for (const id of idList) {
      deleted += stmt.run(id, viewer.id).changes
    }
  })
  return deleted
}

function hasMigrationDone(key) {
  try {
    return Boolean(db.prepare('SELECT 1 FROM app_migrations WHERE key=?').get(key))
  } catch { return false }
}

function markMigrationDone(key) {
  try {
    db.prepare('INSERT OR REPLACE INTO app_migrations(key, done_at) VALUES (?, ?)').run(key, now())
  } catch { /* ignore */ }
}

// 一次性修复历史数据：早期版本服务器自造行 ID，与 doc.id 不一致，
// 会导致前端刷新后按 URL（doc.id）找不到画布。这里把行 ID 对齐为 doc.id。
function repairDocIds() {
  if (hasMigrationDone('canvas_app_docs_repair_ids_v1')) return
  try {
    const rows = db.prepare('SELECT id, doc_json FROM canvas_app_docs').all()
    const exists = db.prepare('SELECT id FROM canvas_app_docs WHERE id=?')
    const update = db.prepare('UPDATE canvas_app_docs SET id=? WHERE id=?')
    for (const row of rows) {
      let doc = null
      try { doc = JSON.parse(row.doc_json) } catch { doc = null }
      const docId = doc && typeof doc.id === 'string' ? doc.id.trim() : ''
      if (!docId || docId === row.id || exists.get(docId)) continue
      update.run(docId, row.id)
    }
    markMigrationDone('canvas_app_docs_repair_ids_v1')
  } catch (_) { /* 修复失败不阻塞启动 */ }
}
repairDocIds()

/**
 * 一次性修复历史数据：2026-10-29 之前的改名只写 title 列、不写 doc 里的镜像，
 * 于是库里攒下一批「列=新名字、doc=未命名画布」的行。前端现在按列取值（列说话），
 * 展示已经正确；这里再把镜像拉齐一次，让任何还按 doc 读的老页面/老客户端也看到新名字。
 *
 * 只改 doc_json 里的 title 字段，不动 version、不动任何内容；解析失败的文档整行跳过。
 */
let skipRepairDocTitlesOnce = hasMigrationDone('canvas_app_docs_repair_titles_v1')
function repairDocTitles() {
  if (typeof skipRepairDocTitlesOnce !== 'undefined' && skipRepairDocTitlesOnce) return
  try {
    const rows = db.prepare('SELECT id, title, doc_json FROM canvas_app_docs').all()
    const update = db.prepare('UPDATE canvas_app_docs SET doc_json=? WHERE id=?')
    let fixed = 0
    for (const row of rows) {
      const next = withDocTitle(row.doc_json, row.title)
      if (next === row.doc_json) continue
      update.run(next, row.id)
      fixed += 1
    }
    if (fixed) console.log(`[db] 迁移：${fixed} 张画布的 doc.title 已对齐到标题列`)
  } catch (_) { /* 修复失败不阻塞启动 */ }
}
repairDocTitles()
if (!skipRepairDocTitlesOnce) markMigrationDone('canvas_app_docs_repair_titles_v1')
skipRepairDocTitlesOnce = false

module.exports = {
  listDocs,
  listDocsSummary,
  listDocsEtag,
  getDoc,
  createDoc,
  updateDoc,
  patchDoc,
  renameDoc,
  pinDoc,
  deleteDocs,
  listDocVersions,
  createDocVersion,
  restoreDocVersion,
  // 判据本身（纯函数）导出给用例钉住，见 scripts/verify-doc-version.cjs
  docWriteDecision,
  withDocTitle,
}
