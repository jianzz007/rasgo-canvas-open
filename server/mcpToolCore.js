'use strict'

const { CANVAS_MCP_TOOLS } = require('./mcpCanvasDoc')

const LOCAL_QWEN_KEYS = new Set(['qwen-image-2.1', 'qwen-image', 'qwen2.1'])
const LOCAL_QWEN_EDIT_KEY = 'qwen-image-edit-2.1'
const LOCAL_QWEN_ID = 'qwen-image-2.1'
const LOCAL_QWEN_LABEL = 'Qwen-Image 2.1（本地）'
const LOCAL_QWEN_MAX_REFERENCES = 10
const MCP_DEFAULT_IMAGE_MODEL = 'gpt-image-2.6-sunburst'

const GENERATION_MCP_TOOLS = [
  {
    name: 'generation_precheck',
    description: '无副作用生成前预检：检查模型可用性、规格边界、预计积分与本地 GPU 队列，不创建任务也不扣费',
    readOnly: true,
    multiCanvas: false,
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['image', 'video', 'audio'] },
        model: { type: 'string' },
        prompt: { type: 'string' },
        resolution: { type: 'string' },
        size: { type: 'string' },
        n: { type: 'number' },
        seconds: { type: 'number' },
        refCount: { type: 'number' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'list_models',
    description: '列出 rasgo-canvas 当前可用的生图/视频模型；展示给用户时优先用 name（自定义名），调用生成/改图/视频时 model 参数传 id',
    readOnly: true,
    multiCanvas: false,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'generate_image',
    description: '生成图片。云端模型同步返回 OpenAI 风格 images 数组；本地模型 qwen-image-2.1（含别名，带 references 则图生图）异步返回 {taskId,pollIntervalMs}，用 get_task_status 轮询；产物落画布「MCP 生图」或指定 canvasId',
    readOnly: false,
    multiCanvas: false,
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: '模型 id，见 list_models' },
        prompt: { type: 'string', description: '生图提示词' },
        size: { type: 'string', description: '可选，如 1024x1024' },
        n: { type: 'number', description: '可选，张数，默认 1' },
        references: { type: 'array', items: { type: 'string' }, description: '可选，参考图（URL 或 data URL），仅本地模型支持，最多 10 张' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'generate_image_async',
    description: '异步提交生图任务，立即返回 {taskId, pollIntervalMs}。用 get_task_status 轮询',
    readOnly: false,
    multiCanvas: false,
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        prompt: { type: 'string' },
        size: { type: 'string' },
        n: { type: 'number' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'edit_image',
    description: '异步提交图片编辑任务（提示词改图），立即返回 {taskId, pollIntervalMs}。用 get_task_status 轮询。model 传本地键 qwen-image-edit-2.1 时走本地 ComfyUI 图生图轨（参考图最多 10 张）',
    readOnly: false,
    multiCanvas: false,
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: '可选，模型 id；缺省走云端 edits' },
        prompt: { type: 'string', description: '编辑指令' },
        image: { type: 'string', description: '参考图 URL 或 data URL' },
        references: { type: 'array', items: { type: 'string' }, description: '可选（本地轨），多参考图 URL/data URL 列表，上限 10' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'create_video',
    description: '异步提交视频生成任务，立即返回 {taskId, pollIntervalMs}。用 get_task_status 轮询',
    readOnly: false,
    multiCanvas: false,
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        prompt: { type: 'string' },
      },
      required: ['model', 'prompt'],
    },
  },
  {
    name: 'get_task_status',
    description: '查询 async 任务状态：running / done / error / canceled',
    readOnly: true,
    multiCanvas: false,
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string', description: 'async 提交返回的任务 id' } },
      required: ['taskId'],
    },
  },
  {
    name: 'cancel_task',
    description: '取消一个 running 状态的 async 任务',
    readOnly: false,
    multiCanvas: false,
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
]

const ALL_MCP_TOOLS = [
  ...GENERATION_MCP_TOOLS,
  ...CANVAS_MCP_TOOLS.map((tool) => ({
    ...tool,
    multiCanvas: tool.name === 'list_canvases' || tool.name === 'create_canvas',
  })),
]

function normalizeModelKey(value) {
  return String(value || '').trim().toLowerCase()
}

function collectLocalReferences(args) {
  const list = []
  if (typeof args.image === 'string' && args.image.trim()) list.push(args.image.trim())
  for (const item of Array.isArray(args.references) ? args.references : []) {
    const value = typeof item === 'string' ? item : (item && (item.dataUrl || item.url)) || ''
    if (String(value).trim()) list.push(String(value).trim())
  }
  return list
}

function getScopedMcpTools({ readOnly = false, canvasId = '' } = {}) {
  const pinned = Boolean(String(canvasId || '').trim())
  return ALL_MCP_TOOLS
    .filter((tool) => (!readOnly || tool.readOnly))
    .filter((tool) => (!pinned || !tool.multiCanvas))
    .map(({ readOnly: _ro, multiCanvas: _mc, ...schema }) => schema)
}

function okText(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] }
}

function failText(msg) {
  return { content: [{ type: 'text', text: String(msg) }], isError: true }
}

async function listMcpResources({ restCall, pinnedCanvasId = '' }) {
  const pinned = String(pinnedCanvasId || '').trim()
  if (pinned) {
    return [{ uri: `rasgo://canvas/${pinned}/summary`, name: 'Pinned Canvas Summary', mimeType: 'application/json' }]
  }
  const r = await restCall('GET', '/api/canvas-app/projects?summary=1', null)
  const projects = !r.error && r.status < 400 && Array.isArray(r.json?.projects) ? r.json.projects : []
  return [
    { uri: 'rasgo://canvases', name: 'Canvas Projects', mimeType: 'application/json' },
    ...projects.slice(0, 30).map((item) => ({
      uri: `rasgo://canvas/${item.id}/summary`,
      name: item.title || item.id,
      mimeType: 'application/json',
    })),
  ]
}

async function readMcpResource({ uri, restCall, pinnedCanvasId = '' }) {
  const target = String(uri || '')
  const pinned = String(pinnedCanvasId || '').trim()
  if (target === 'rasgo://canvases') {
    if (pinned) throw new Error('超出当前连接绑定画布范围')
    const r = await restCall('GET', '/api/canvas-app/projects?summary=1', null)
    if (r.error) throw new Error(r.error)
    if (r.status >= 400) throw new Error(JSON.stringify(r.json))
    return r.json?.projects || []
  }
  const match = /^rasgo:\/\/canvas\/([^/]+)\/summary$/.exec(target)
  if (!match) throw new Error(`Unknown resource: ${target}`)
  const cid = decodeURIComponent(match[1])
  if (pinned && cid !== pinned) throw new Error('超出当前连接绑定画布范围')
  const r = await restCall('GET', `/api/mcp/canvas/${encodeURIComponent(cid)}?summary=1`, null)
  if (r.error) throw new Error(r.error)
  if (r.status >= 400) throw new Error(JSON.stringify(r.json))
  return r.json?.snapshot || r.json
}

async function executeSharedMcpTool({ name, args, restCall, readOnly = false, pinnedCanvasId = '', defaultPersistCanvasId = '' }) {
  const a = args || {}
  const pinned = String(pinnedCanvasId || '').trim()
  const persistCanvasId = pinned || String(defaultPersistCanvasId || '').trim()
  try {
    if (name === 'generation_precheck') {
      const r = await restCall('POST', '/api/mcp/precheck', a)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json)
    }
    if (name === 'list_models') {
      const r = await restCall('GET', '/api/settings', null)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      const entries = (r.json && r.json.modelChannel && r.json.modelChannel.availableModelEntries) || []
      const localLabels = (r.json && r.json.modelChannel && r.json.modelChannel.localModelLabels) || {}
      const seen = new Set()
      const data = []
      for (const e of entries) {
        if (!e || !e.name || seen.has(e.name)) continue
        const caps = e.caps || []
        if (!caps.includes('image') && !caps.includes('video')) continue
        seen.add(e.name)
        const customName = String(e.label || '').trim() || e.name
        data.push({ id: e.name, name: customName, caps, object: 'model', owned_by: 'gateway' })
      }
      const deniedLocal = (r.json && r.json.modelChannel && r.json.modelChannel.deniedLocalModels) || []
      if (!deniedLocal.includes(LOCAL_QWEN_ID)) {
        const localCustomName = String(localLabels[LOCAL_QWEN_ID] || '').trim() || LOCAL_QWEN_LABEL
        data.push({
          id: LOCAL_QWEN_ID,
          object: 'model',
          owned_by: 'local-comfyui',
          name: localCustomName,
          caps: ['image'],
          aliases: [...LOCAL_QWEN_KEYS],
          note: '本地 ComfyUI 引擎；generate_image 走 async+get_task_status 轮询；产物落画布「MCP 生图」',
        })
      }
      return okText({ object: 'list', data })
    }
    if (name === 'generate_image' || name === 'generate_image_async') {
      if (readOnly) return failText('当前连接为只读模式')
      const reqPath = name === 'generate_image' ? '/api/v1/images/generations' : '/api/v1/images/generations/async'
      const effectiveModel = (a.model && String(a.model).trim()) || MCP_DEFAULT_IMAGE_MODEL
      const localKey = normalizeModelKey(effectiveModel)
      const localRefs = collectLocalReferences(a)
      if (localKey === LOCAL_QWEN_EDIT_KEY) {
        if (!localRefs.length) return failText(`${effectiveModel}：该模型为图生图，请附参考图`)
        if (localRefs.length > LOCAL_QWEN_MAX_REFERENCES) {
          return failText(`本地模型参考图最多 ${LOCAL_QWEN_MAX_REFERENCES} 张（收到 ${localRefs.length} 张）`)
        }
      } else if (localRefs.length && !LOCAL_QWEN_KEYS.has(localKey)) {
        return failText('references 仅支持本地模型 qwen-image-2.1（含别名）；云端模型图生图请用 edit_image')
      }
      if (localKey === LOCAL_QWEN_EDIT_KEY || LOCAL_QWEN_KEYS.has(localKey)) {
        const body = { platform: 'comfy', model: LOCAL_QWEN_ID, prompt: a.prompt, mcpPersist: true }
        if (localRefs.length) {
          body.mode = 'i2i'
          body.references = localRefs
        }
        if (a.size) body.size = a.size
        if (a.n) body.n = a.n
        if (persistCanvasId) body.persistCanvasId = persistCanvasId
        const r = await restCall('POST', '/api/canvas/generate/async', body)
        if (r.error) return failText(r.error)
        if (r.status >= 400 || (r.json && r.json.error)) return failText(JSON.stringify(r.json))
        return okText({
          ...r.json,
          note: `本地模型 ${LOCAL_QWEN_ID} 已提交任务${localRefs.length ? `（参考图 ${localRefs.length} 张）` : ''}，请用 get_task_status 轮询 taskId`,
        })
      }
      const body = { model: effectiveModel, prompt: a.prompt, mcpPersist: true }
      if (a.size) body.size = a.size
      if (a.n) body.n = a.n
      if (persistCanvasId) body.persistCanvasId = persistCanvasId
      const r = await restCall('POST', reqPath, body)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json)
    }
    if (name === 'edit_image') {
      if (readOnly) return failText('当前连接为只读模式')
      const editKey = normalizeModelKey(a.model)
      const refs = collectLocalReferences(a)
      if (editKey === LOCAL_QWEN_EDIT_KEY || (editKey && LOCAL_QWEN_KEYS.has(editKey) && refs.length)) {
        if (!refs.length) return failText(`${a.model}：该模型为图生图，请附参考图`)
        if (refs.length > LOCAL_QWEN_MAX_REFERENCES) {
          return failText(`本地模型参考图最多 ${LOCAL_QWEN_MAX_REFERENCES} 张（收到 ${refs.length} 张）`)
        }
        const body = { platform: 'comfy', model: LOCAL_QWEN_ID, mode: 'i2i', prompt: a.prompt, references: refs, mcpPersist: true }
        if (a.size) body.size = a.size
        if (a.n) body.n = a.n
        if (persistCanvasId) body.persistCanvasId = persistCanvasId
        const r = await restCall('POST', '/api/canvas/generate/async', body)
        if (r.error) return failText(r.error)
        if (r.status >= 400 || (r.json && r.json.error)) return failText(JSON.stringify(r.json))
        return okText({ ...r.json, note: `本地模型 ${a.model} 图生图任务已提交，请用 get_task_status 轮询 taskId` })
      }
      const body = { prompt: a.prompt, image: a.image, mcpPersist: true }
      if (persistCanvasId) body.persistCanvasId = persistCanvasId
      const r = await restCall('POST', '/api/v1/images/edits/async', body)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json)
    }
    if (name === 'create_video') {
      if (readOnly) return failText('当前连接为只读模式')
      const body = { model: a.model, prompt: a.prompt }
      if (persistCanvasId) body.persistCanvasId = persistCanvasId
      const r = await restCall('POST', '/api/v1/videos', body)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json)
    }
    if (name === 'get_task_status') {
      const r = await restCall('POST', '/api/canvas/query-generation', { taskId: a.taskId })
      if (r.error) return failText(r.error)
      if (r.status >= 400 || (r.json && r.json.error)) return failText(JSON.stringify(r.json))
      return okText(r.json)
    }
    if (name === 'cancel_task') {
      if (readOnly) return failText('当前连接为只读模式')
      const r = await restCall('POST', '/api/canvas/cancel-generation', { taskId: a.taskId })
      if (r.error) return failText(r.error)
      if (r.status >= 400 || (r.json && r.json.error)) return failText(JSON.stringify(r.json))
      return okText(r.json)
    }
    if (name === 'list_canvases') {
      if (pinned) return failText('当前连接已锁定单画布，禁止枚举其他画布')
      const r = await restCall('GET', '/api/canvas-app/projects?summary=1', null)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json?.projects || [])
    }
    if (name === 'create_canvas') {
      if (readOnly) return failText('当前连接为只读模式')
      if (pinned) return failText('当前连接已锁定单画布，禁止新建画布')
      const r = await restCall('POST', '/api/canvas-app/projects', { title: a.title || '未命名画布' })
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json?.project || r.json)
    }
    if (name === 'get_canvas_snapshot') {
      const targetId = pinned || String(a.canvasId || '')
      if (pinned && a.canvasId && String(a.canvasId) !== pinned) return failText('超出当前连接绑定画布范围')
      const qs = new URLSearchParams()
      if (a.summary) qs.set('summary', '1')
      if (Array.isArray(a.nodeIds) && a.nodeIds.length) qs.set('nodeIds', a.nodeIds.map(String).join(','))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      const r = await restCall('GET', `/api/mcp/canvas/${encodeURIComponent(targetId)}${suffix}`, null)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json?.snapshot || r.json)
    }
    if (name === 'apply_canvas_ops') {
      if (readOnly) return failText('当前连接为只读模式')
      const targetId = pinned || String(a.canvasId || '')
      if (pinned && a.canvasId && String(a.canvasId) !== pinned) return failText('超出当前连接绑定画布范围')
      const payload = { ops: a.ops }
      if (a.expectedVersion !== undefined) payload.expectedVersion = a.expectedVersion
      if (a.operationId) payload.operationId = a.operationId
      const r = await restCall('POST', `/api/mcp/canvas/${encodeURIComponent(targetId)}/ops`, payload)
      if (r.error) return failText(r.error)
      if (r.status >= 400) return failText(JSON.stringify(r.json))
      return okText(r.json?.result || r.json)
    }
    return failText(`Unknown tool: ${name}`)
  } catch (err) {
    return failText(err && err.message ? err.message : String(err))
  }
}

module.exports = {
  GENERATION_MCP_TOOLS,
  ALL_MCP_TOOLS,
  getScopedMcpTools,
  listMcpResources,
  readMcpResource,
  executeSharedMcpTool,
}
