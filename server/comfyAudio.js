'use strict'
// 本地音频引擎：ACE-Step 1.5（音乐）+ MiniMax Music3（歌曲）+ Stable Audio Open 1.0（音效）。
//
// 与 comfyVideo（MiniMax-H3）**共用 8001 那一个 ComfyUI 进程**（comfy.js 实例工厂同款），
// 生命周期/互斥闸/闲置关闭/产物按坐标现取全部沿用，本文件不重复实现。
//
// ⚠️ 互斥是**双向**的：8001 同一时刻只跑一个重型任务。
//   - 本模块的 handleCreate 会拦「视频在飞 / 生图在飞」；
//   - comfyVideo.handleCreate 与 generate.js 的本地生图入口也要反过来拦「音频在飞」
//     （它们对 comfyAudio 的 require 是**函数内惰性**的，避免循环依赖——与 generate↔comfyVideo 同款）。
//
// 三个引擎都是 ComfyUI 0.37.1 的**核心节点**（零自定义节点），模板在 tools/comfy/*.api.json，
// 由 Comfy-Org 官方模板（audio_ace_step_1_5_split / audio_minimax_music_3 / audio_stable_audio_example）
// 展开转写；权重放 data/models 对应目录即可（README 见 scripts/download-audio-models.cmd）。
//
// 产物字节**不留在内存**：与视频同款——任务成功服务端代存（persistGeneratedMedia），
// 失败/未代存时前端回源 8001 现取。闲置 5 分钟关实例后未取的产物不可回源（同视频的既有边界）。
//
// 环境变量：COMFY_AUDIO_TIMEOUT_MS（单次音频上限，默认 15 分钟）

const path = require('path')
const { randomUUID } = require('crypto')
const { genInstance } = require('./comfy')
const { isVideoBusy } = require('./comfyVideo')
// 8002 的 TTS 也参与四向闸 —— 惰性 require 避免循环（comfyTTS 顶层 require 了本模块）。
const isTtsBusy = () => require('./comfyTTS').isTtsBusy()
// generate.js 对本模块 / comfyVideo 都是函数内延迟 require（见 generate.js isVideoBusy 调用点），
// 所以这里顶层 require 它是安全的（与 comfyVideo.js 同一安排，两边都顶层才会拿到空 exports）。
const { persistGeneratedMedia } = require('./generate')
const { readBlob } = require('./fsStore')
const { withGpuSlot } = require('./gpuQueue')

const TEMPLATE_DIR = path.join(__dirname, '..', 'tools', 'comfy')

const AUDIO_TIMEOUT_MS = Number(process.env.COMFY_AUDIO_TIMEOUT_MS || 15 * 60 * 1000)
const TASK_MAX = 200

/** SaveAudioAdvanced 的产物挂 history 哪个键。视频那侧实测定过 'images'，音频侧按节点实现取 'audio'。 */
const ARTIFACT_KEYS = ['audio', 'images', 'videos', 'gifs']

/**
 * 三引擎的引擎表。字段名与各 .api.json 一字对应（改动必须两边同步）。
 * seconds 语义：ace/music3 是「期望时长」（模型可能提前结束），sfx 是硬上限（Open 1.0 训练上界 ~47.6s）。
 */
const AUDIO_ENGINES = {
  ace: {
    label: 'ACE-Step 1.5（音乐·本地）',
    template: 'ace15-t2m.api.json',
    // 与官方模板逐字一致：8 步 / cfg 1 / euler / simple / shift 3（ModelSamplingAuraFlow）
    ready: ['TextEncodeAceStepAudio1.5', 'EmptyAceStep1.5LatentAudio', 'SaveAudioAdvanced', 'VAEDecodeAudio'],
    maxSeconds: 600,
    mime: 'audio/mpeg',
    slots: [
      { node: '1', field: 'unet_name', info: 'UNETLoader', key: 'unet_name' },
      { node: '2', field: 'clip_name1', info: 'DualCLIPLoader', key: 'clip_name1' },
      { node: '2', field: 'clip_name2', info: 'DualCLIPLoader', key: 'clip_name2' },
      { node: '3', field: 'vae_name', info: 'VAELoader', key: 'vae_name' },
    ],
    save: '10',
  },
  music3: {
    label: 'MiniMax Music3（歌曲·本地）',
    template: 'music3.api.json',
    // 官方模板：30 步 / cfg 1.7 / euler / simple；TE 侧另带 cfg_scale 1.7 + top_k 50
    ready: ['MiniMaxMusic3TextEncode', 'EmptyMiniMaxMusic3LatentAudio', 'SaveAudioAdvanced', 'VAEDecodeAudio'],
    maxSeconds: 360,
    mime: 'audio/mpeg',
    slots: [
      { node: '1', field: 'unet_name', info: 'UNETLoader', key: 'unet_name' },
      { node: '2', field: 'clip_name', info: 'CLIPLoader', key: 'clip_name' },
      { node: '3', field: 'vae_name', info: 'VAELoader', key: 'vae_name' },
    ],
    save: '9',
  },
  sfx: {
    label: 'Stable Audio Open（音效·本地）',
    template: 'stableaudio.api.json',
    // 官方模板：50 步 / cfg 4.5 / dpmpp_3m_sde_gpu / exponential
    ready: ['EmptyLatentAudio', 'SaveAudioAdvanced', 'VAEDecodeAudio'],
    maxSeconds: 47.6,
    mime: 'audio/flac',
    slots: [
      { node: '1', field: 'ckpt_name', info: 'CheckpointLoaderSimple', key: 'ckpt_name' },
      { node: '2', field: 'clip_name', info: 'CLIPLoader', key: 'clip_name' },
    ],
    save: '8',
  },
}

// ── 模型文件名对齐（与 comfyVideo.resolveModelNames 同一套逐字匹配法）────────────

const baseName = (value) => String(value || '').split(/[\\/]/).pop().toLowerCase()

function comboOptions(raw) {
  if (!Array.isArray(raw)) return null
  if (Array.isArray(raw[0])) return raw[0]
  if (raw[1] && Array.isArray(raw[1].options)) return raw[1].options
  return null
}

let modelLists = null
let modelListsAt = 0
const MODEL_TTL_MS = 60 * 1000

async function resolveModelNames(workflow, slots) {
  if (!modelLists || Date.now() - modelListsAt > MODEL_TTL_MS) {
    const fetched = {}
    for (const info of new Set(slots.map((slot) => slot.info))) {
      try {
        const resp = await fetch(`${genInstance.SERVER_URL}/object_info/${info}`)
        const payload = resp.ok ? await resp.json() : null
        const required = payload && payload[info] && payload[info].input && payload[info].input.required
        for (const key of Object.keys(required || {})) {
          const options = comboOptions(required[key])
          if (options && options.length && typeof options[0] === 'string') fetched[`${info}#${key}`] = options
        }
      } catch {
        // 服务没起 / 节点不存在：留空，下面按「没匹配到就沿用模板值」处理
      }
    }
    modelLists = fetched
    modelListsAt = Date.now()
  }
  const missing = []
  for (const slot of slots) {
    const wanted = workflow[slot.node] && workflow[slot.node].inputs[slot.field]
    const list = modelLists[`${slot.info}#${slot.key}`]
    if (!wanted || !list) continue
    const hit = list.find((item) => baseName(item) === baseName(wanted))
    if (hit) workflow[slot.node].inputs[slot.field] = hit
    else missing.push(`${slot.field} ← ${wanted}`)
  }
  return missing
}

// ── 就绪闸门（comfyVideo.waitEngineReady 同款时序坑：端口通了 ≠ 节点已注册）────────

const READY_TIMEOUT_MS = Number(process.env.COMFY_AUDIO_READY_TIMEOUT_MS || 120 * 1000)

async function waitAudioReady(nodeNames) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let absent = nodeNames
  while (Date.now() < deadline) {
    const present = []
    for (const node of nodeNames) {
      try {
        const resp = await fetch(`${genInstance.SERVER_URL}/object_info/${node}`)
        const payload = resp.ok ? await resp.json() : null
        if (payload && payload[node]) present.push(node)
      } catch {
        // 还在导入中：这一轮当作没就绪
      }
    }
    absent = nodeNames.filter((node) => !present.includes(node))
    if (!absent.length) return
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error(`本地 ComfyUI 里没有这些节点：${absent.join('、')}。音频三引擎要 0.37.1 那台实例（端口 8001），请重启该实例。`)
}

// ── 工作流组装 ─────────────────────────────────────────────────────

/**
 * 引擎差异只落在「提示词字段名 + 时长节点 + seed 落点」上，采样参数全部沿用官方模板原值
 * （ace: 8 步/cfg1/shift3；music3: 30 步/cfg1.7；sfx: 50 步/cfg4.5）——别随手"优化"。
 */
function buildAudioWorkflow({ engine, fields, seconds, seed }) {
  const spec = AUDIO_ENGINES[engine]
  const workflow = genInstance.loadTemplate(path.join(TEMPLATE_DIR, spec.template))
  const patch = (nodeId, fieldName, value) => {
    if (value === undefined || value === null) return
    if (workflow[nodeId] && workflow[nodeId].inputs) workflow[nodeId].inputs[fieldName] = value
  }
  patch(spec.save, 'filename_prefix', `canvas/${engine}`)
  if (engine === 'ace') {
    // #4 TextEncode：tags 必填、lyrics 可选；duration 同时写进 #6 Empty 的 seconds
    patch('4', 'tags', fields.tags)
    patch('4', 'lyrics', fields.lyrics)
    patch('4', 'seed', seed)
    patch('4', 'duration', seconds)
    patch('6', 'seconds', seconds)
    patch('8', 'seed', seed)
  } else if (engine === 'music3') {
    // #4 TextEncode：caption 必填、lyrics 可选；max_duration 与 #6 seconds 同步
    patch('4', 'caption', fields.caption)
    patch('4', 'lyrics', fields.lyrics)
    patch('4', 'seed', seed)
    patch('4', 'max_duration', seconds)
    patch('6', 'seconds', seconds)
    patch('7', 'seed', seed)
  } else {
    // sfx：#3 正向 / #4 负向（可为空串）
    patch('3', 'text', fields.prompt)
    patch('4', 'text', fields.negative || '')
    patch('5', 'seconds', seconds)
    patch('6', 'seed', seed)
  }
  return workflow
}

// ── 任务表（与视频轨同形：内存 Map + finished-first 淘汰）────────────────────

const audioTasks = new Map()

function evictAudioTasks() {
  if (audioTasks.size <= TASK_MAX) return
  const finished = [...audioTasks.values()]
    .filter((t) => t.status === 'succeeded' || t.status === 'failed' || t.status === 'canceled')
    .sort((a, b) => a.createdAt - b.createdAt)
  for (const task of finished) {
    if (audioTasks.size <= TASK_MAX) break
    audioTasks.delete(task.id)
  }
}

function audioPayload(task) {
  const payload = {
    id: task.id,
    status: task.status,
    engine: task.engine,
    created_at: Math.floor(task.createdAt / 1000),
  }
  if (task.error) payload.error = task.error
  payload.seed = task.seed
  payload.seconds = task.seconds
  if (task.status === 'succeeded') {
    payload.audio_url = `/api/canvas/audio-task/${task.id}/content`
    payload.url = payload.audio_url
    payload.mime = task.mime
    if (task.persisted) payload.persisted = { nodeId: task.persisted.nodeId, url: task.persisted.url, bytes: task.persisted.bytes, mime: task.persisted.mime }
  }
  return payload
}

let audioBusy = false

function isAudioBusy() {
  return audioBusy
}

/**
 * 本地音频预扣（2026-11-22 六改）：按次计价，模型串=引擎名（ace/music3/sfx），kind='audio' 价表。
 * credits/priceRules 惰性 require（文件头同款理由：模块加载不碰库）。
 */
function prechargeLocalAudio(user, engine) {
  const credits = require('./credits.js')
  const priceRules = require('./priceRules.js')
  if (!user || !user.id) return null
  if (user.id === 'svc-mcp-gateway') return null // svc 服务身份不扣（P1-7 对齐）
  if (!credits.enabled()) return null
  const price = priceRules.resolveAudioPrice(engine)
  if (!price) {
    console.warn(`[credits] 本地音频引擎「${engine}」没有定价规则，本次不扣费（补规则见 price_rules 表 kind='audio'）`)
    return null
  }
  return credits.chargeOrReject(user.id, price.points, { reason: 'local-audio', model: String(engine) })
}

async function runAudioTask(task) {
  task.status = 'processing'
  try {
    const { artifacts } = await withGpuSlot(
      'audio',
      () => genInstance.runWorkflow(task.workflow, {
        timeoutMs: AUDIO_TIMEOUT_MS,
        artifactKeys: ARTIFACT_KEYS,
        infoOnly: true,
        signal: task.controller && task.controller.signal,
      }),
      { signal: task.controller && task.controller.signal },
    )
    if (!artifacts || !artifacts.length) throw new Error('ComfyUI 执行完成但没有产出音频')
    if (task.status === 'canceled') return
    task.artifact = artifacts[0]
    // 成功即代存（与视频同款：8001 闲置被关就取不到字节；代存失败退回「前端回源 8001」）
    if (task.canvasId && task.ownerId) {
      try {
        const buffer = await genInstance.fetchImage(task.artifact)
        task.persisted = await persistGeneratedMedia({
          user: { id: task.ownerId },
          buffer,
          mime: task.mime,
          prompt: task.promptTrail,
          canvasProjectId: task.canvasId,
          prefix: 'aud',
        })
      } catch (e) {
        console.error(`[comfyAudio] ${task.id} 代存失败，仍由前端回传：${String((e && e.message) || e)}`)
      }
    }
    task.status = 'succeeded'
    console.log(`[comfyAudio] ${task.id} 完成 ${task.engine} · ${task.seconds}s · 用时 ${Math.round((Date.now() - task.createdAt) / 1000)}s`)
  } catch (e) {
    if (task.status === 'canceled') {
      console.log(`[comfyAudio] ${task.id} 已取消`)
      return
    }
    task.status = 'failed'
    task.error = String((e && e.message) || e)
    console.log(`[comfyAudio] ${task.id} 失败：${task.error}`)
  } finally {
    audioBusy = false
    // 积分结算/退款（2026-11-22 六改）：终态 finally 必到 —— 成功 settle，其余（failed/取消/超时）refund。
    if (task.charge && task.charge.ledgerId) {
      const credits = require('./credits.js')
      try {
        if (task.status === 'succeeded') credits.settleCharge(task.charge.ledgerId)
        else credits.refundCharge(task.charge.ledgerId)
      } catch (e) {
        console.error(`[credits] 本地音频结算/退款失败 ${task.charge.ledgerId}: ${String((e && e.message) || e)}`)
      }
    }
    // 使用统计（2026-11-14）：本地音频引擎终态（成败都记），秒数按任务请求的 seconds。
    require('./usageStats.js').record({
      userId: task.ownerId, kind: 'audio', model: String(task.engine || ''), channel: 'local-comfy',
      outcome: task.status === 'succeeded' ? 'done' : task.status === 'canceled' ? 'canceled' : 'error',
      quantity: Math.max(1, Number(task.seconds) || 1), durationMs: Date.now() - task.createdAt,
      ...(task.status === 'failed' && task.error ? { error: task.error } : {}),
    })
  }
}

// ── 路由处理 ───────────────────────────────────────────────────────

function reject(res, message, code = 400) {
  res.status(code).json({ error: { message: String(message || '') } })
}

/**
 * POST /api/canvas/audio-task
 * body: { engine: 'ace'|'music3'|'sfx', tags?/caption?/prompt?, lyrics?, negative?, seconds, seed?, canvasId? }
 * 提示词留痕 promptTrail 取各引擎的主字段（代存资产里能看到当时写了什么）。
 */
async function handleCreate(req, res) {
  const body = req.body || {}
  const user = (req.auth && req.auth.user) || null
  const canvasId = String(body.canvasId || '')
  if (!user) return reject(res, '没有可用的登录会话', 401)
  // 音频权限闸（2026-12-25 解耦 localEngine）：对外版可关 localEngine（禁本地生图/视频）而单独开放音频。
  if (!require('./credits.js').allows(user, 'audioGen')) return reject(res, '当前账号无音频生成权限', 403)
  const engine = Object.prototype.hasOwnProperty.call(AUDIO_ENGINES, String(body.engine)) ? String(body.engine) : null
  if (!engine) return reject(res, `不支持的音频引擎「${body.engine}」，可选 ace / music3 / sfx`, 400)
  if (!require('./modelAccess.js').canUserUseModel(user, 'local-comfyui', `comfy-audio-${engine}`)) return reject(res, '当前账号无权使用该模型', 403)
  const spec = AUDIO_ENGINES[engine]
  const fields = {}
  let promptTrail = ''
  if (engine === 'ace') {
    fields.tags = String(body.tags || '').trim()
    fields.lyrics = String(body.lyrics || '').trim()
    if (!fields.tags) return reject(res, '请先填写风格标签（tags）', 400)
    promptTrail = fields.lyrics ? `${fields.tags}\n${fields.lyrics}` : fields.tags
  } else if (engine === 'music3') {
    fields.caption = String(body.caption || '').trim()
    fields.lyrics = String(body.lyrics || '').trim()
    if (!fields.caption) return reject(res, '请先填写歌曲描述（caption）', 400)
    promptTrail = fields.lyrics ? `${fields.caption}\n${fields.lyrics}` : fields.caption
  } else {
    fields.prompt = String(body.prompt || '').trim()
    fields.negative = String(body.negative || '').trim()
    if (!fields.prompt) return reject(res, '请先填写音效描述', 400)
    promptTrail = fields.prompt
  }
  const seconds = Math.min(spec.maxSeconds, Math.max(1, Math.round(Number(body.seconds) * 10) / 10 || 60))
  const seed = Number.isInteger(body.seed) && body.seed >= 0 ? body.seed : Math.floor(Math.random() * 2 ** 31)
  if (audioBusy || isVideoBusy() || isTtsBusy() || genInstance.activeRunCount() > 0) {
    return reject(res, '本地引擎正在出图/出视频/出音频/配音（8001/8002 同一时刻只跑一个重型任务），请等当前任务结束后再试', 409)
  }

  try {
    await genInstance.ensureComfyService()
    await waitAudioReady(spec.ready)
    const workflow = buildAudioWorkflow({ engine, fields, seconds, seed })
    const missing = await resolveModelNames(workflow, spec.slots)
    if (missing.length) {
      return reject(res, `本地 ComfyUI 里没有这些模型文件，请先放到 models 目录（见 scripts/download-audio-models.cmd）：${missing.join('、')}`, 400)
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 24)
    const task = {
      id, status: 'queued', error: '', workflow, engine, seconds, seed, promptTrail,
      mime: spec.mime, artifact: null, persisted: null, createdAt: Date.now(),
      ownerId: user.id, canvasId, controller: new AbortController(),
    }
    // 积分预扣（2026-11-22 六改）：所有校验都过了、任务即将排队 —— 余额不足 402 不占忙位。
    // 结算/退款挂 runAudioTask 终态 finally（成功 settle，失败/取消 refund）。
    let charge = null
    try {
      charge = prechargeLocalAudio(user, engine)
    } catch (e) {
      return reject(res, String((e && e.message) || e), (e && e.status) || 402)
    }
    task.charge = charge
    audioBusy = true
    audioTasks.set(id, task)
    evictAudioTasks()
    res.json(audioPayload(task))
    void runAudioTask(task)
  } catch (e) {
    audioBusy = false
    const message = String((e && e.message) || e)
    console.log(`[comfyAudio] 提交失败：${message}`)
    return reject(res, message, 500)
  }
}

function handleStatus(req, res) {
  const task = audioTasks.get(String(req.params.id || ''))
  if (!task) return reject(res, '音频任务不存在或已过期', 404)
  res.json(audioPayload(task))
}

/** 取消：与视频轨同语义（先置终态再 abort，属主校验，越权同句 404）。 */
function handleCancel(req, res) {
  const user = (req.auth && req.auth.user) || null
  const task = audioTasks.get(String(req.params.id || ''))
  if (!task || !user || task.ownerId !== user.id) return reject(res, '音频任务不存在或已过期', 404)
  if (task.status !== 'queued' && task.status !== 'processing') return res.json(audioPayload(task))
  task.status = 'canceled'
  task.error = '已取消'
  try {
    task.controller.abort()
  } catch {
    /* abort 失败不影响状态机 */
  }
  console.warn(`[comfyAudio] ${task.id} 收到取消`)
  res.json(audioPayload(task))
}

async function handleContent(req, res) {
  const task = audioTasks.get(String(req.params.id || ''))
  if (!task) return reject(res, '音频任务不存在或已过期', 404)
  if (task.status !== 'succeeded') return reject(res, task.error || '音频尚未生成完成', 409)
  try {
    if (task.persisted) {
      const stored = readBlob(task.persisted.nodeId)
      if (stored && stored.length) {
        res.setHeader('X-Persisted-Node', task.persisted.nodeId)
        res.status(200)
        res.setHeader('Content-Type', task.persisted.mime || task.mime)
        res.setHeader('Content-Length', String(stored.length))
        res.end(stored)
        return
      }
      console.warn(`[comfyAudio] ${task.id} 已登记代存 ${task.persisted.nodeId}，但盘上字节不在，退回 8001`)
    }
    if (!task.artifact) return reject(res, '本地 ComfyUI 已重启或被闲置关闭，这次产物取不到了 —— 请重新生成', 409)
    const buffer = await genInstance.fetchImage(task.artifact)
    res.status(200)
    res.setHeader('Content-Type', task.mime)
    res.setHeader('Content-Length', String(buffer.length))
    res.end(buffer)
  } catch (e) {
    reject(res, `取回音频失败：${String((e && e.message) || e)}`, 502)
  }
}

module.exports = {
  AUDIO_ENGINES,
  ARTIFACT_KEYS,
  buildAudioWorkflow,
  resolveModelNames,
  waitAudioReady,
  isAudioBusy,
  handleCreate,
  handleStatus,
  handleCancel,
  handleContent,
}
