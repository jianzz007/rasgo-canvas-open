'use strict'
// 本地 TTS 引擎：IndexTTS-2.5（配音/声音克隆）+ VibeVoice（多角色对话），跑在 **8002 独立实例**。
//
// 与 8001（生图/视频/音乐三引擎）**完全分开**：这两个是自定义节点（transformers/bitsandbytes
// 等依赖与钉死 0.37.1 的实例会打架），实例工厂（comfy.js 的 ttsInstance）负责探活→拉起→闲置关闭。
//
// ⚠️ 显存闸门是**四向**的：本机 16GB 显存，8001 的重型任务（H3 视频/Qwen 生图）峰值接近吃满，
// TTS 模型（VibeVoice 1.5B ≈6GB）并发必 OOM。所以「8001 任意在飞」和「TTS 在飞」互相挡，
// 各自内部（生图/视频/音乐 vs 配音/对话）也互斥 —— 宁可排队，不冒静默崩实例的险。
//
// 参考音（克隆音色）经 /upload/image 上传到 8002 的 input 目录（LoadAudio 的前端同款通道），
// 画布上游音频节点的字节由服务端直接读资产库（inputNodeIds，与视频轨首帧同一套防隧道慢传法）。
//
// 环境变量：COMFY_TTS_TIMEOUT_MS（单次任务上限，默认 15 分钟）

const path = require('path')
const { randomUUID } = require('crypto')
const { genInstance, ttsInstance } = require('./comfy')
const { isVideoBusy } = require('./comfyVideo')
const { isAudioBusy } = require('./comfyAudio')
const { persistGeneratedMedia } = require('./generate')
const { readBlob } = require('./fsStore')
const { withGpuSlot } = require('./gpuQueue')

const TEMPLATE_DIR = path.join(__dirname, '..', 'tools', 'comfy')

const TTS_TIMEOUT_MS = Number(process.env.COMFY_TTS_TIMEOUT_MS || 15 * 60 * 1000)
const TASK_MAX = 100
const ARTIFACT_KEYS = ['audio', 'images', 'videos', 'gifs']
/** VibeVoice 多说话人节点最多 4 个克隆位（speaker1..4_voice）。 */
const MAX_SPEAKER_REFS = 4

const TTS_ENGINES = {
  dub: {
    label: 'IndexTTS-2（配音·克隆）',
    template: 'indextts-dub.api.json',
    ready: ['IndexTTS2Run', 'LoadAudio', 'SaveAudioAdvanced'],
    mime: 'audio/flac',
    maxRefs: 1,
  },
  chat: {
    label: 'VibeVoice（多角色对话）',
    template: 'vibevoice-chat.api.json',
    ready: ['VibeVoiceMultipleSpeakersNode', 'LoadAudio', 'SaveAudioAdvanced'],
    mime: 'audio/flac',
    maxRefs: MAX_SPEAKER_REFS,
  },
}

/** 8002 任意在飞（给 8001 侧的三向闸反向查询用）。 */
let ttsBusy = false

function isTtsBusy() {
  return ttsBusy
}

/** 8001 侧任意在飞（生图/视频/音乐）—— 四向闸的另一半。 */
function heavyBusy() {
  return isVideoBusy() || isAudioBusy() || genInstance.activeRunCount() > 0
}

// ── 就绪闸门（与 comfyVideo/comfyAudio 同款：端口通了 ≠ 自定义节点导入完）────────

const READY_TIMEOUT_MS = Number(process.env.COMFY_TTS_READY_TIMEOUT_MS || 180 * 1000)

async function waitTtsReady(nodeNames) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let absent = nodeNames
  while (Date.now() < deadline) {
    const present = []
    for (const node of nodeNames) {
      try {
        const resp = await fetch(`${ttsInstance.SERVER_URL}/object_info/${node}`)
        const payload = resp.ok ? await resp.json() : null
        if (payload && payload[node]) present.push(node)
      } catch {
        // 还在导入中
      }
    }
    absent = nodeNames.filter((node) => !present.includes(node))
    if (!absent.length) return
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error(`8002 实例里没有这些节点：${absent.join('、')}。请确认 D:\\ComfyUI-TTS 的两个自定义节点已安装并重启实例。`)
}

// ── 工作流组装 ─────────────────────────────────────────────────────

/**
 * VibeVoice 的 model 下拉值是「models/vibevoice/ 子文件夹名」经 transform_folder_name 变换来的
 * 展示名 —— 不猜变换规则，直接拿 /object_info 的真实 combo 选项，只有一份模型时取唯一项，
 * 多份时优先含 VibeVoice 的项。拿不到就保留模板值让 ComfyUI 校验错误如实冒出来。
 */
async function resolveVibeVoiceModel(workflow) {
  try {
    const resp = await fetch(`${ttsInstance.SERVER_URL}/object_info/VibeVoiceMultipleSpeakersNode`)
    const payload = resp.ok ? await resp.json() : null
    const required = payload && payload.VibeVoiceMultipleSpeakersNode && payload.VibeVoiceMultipleSpeakersNode.input
      && payload.VibeVoiceMultipleSpeakersNode.input.required
    const raw = required && required.model
    const options = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : null
    if (options && options.length) {
      workflow['1'].inputs.model = options.find((item) => /vibevoice/i.test(String(item))) || options[0]
    }
  } catch {
    // 实例没起 / 节点没注册：保留模板值
  }
  return workflow
}

/**
 * 参考音两种来源（与视频轨首帧同一套）：inputNodeIds → 服务端直读画布资产；references → data URL。
 * 顺序即语义：dub 取第 1 段当克隆音色；chat 按序对应 speaker1..4。
 * 返回可在 LoadAudio 里引用的 input 目录文件名列表。
 */
async function uploadReferenceAudios(body, user, canvasId, maxRefs) {
  const inputNodeIds = Array.isArray(body.inputNodeIds) ? body.inputNodeIds.map(String) : []
  const references = Array.isArray(body.references) ? body.references.filter(Boolean) : []
  const buffers = []
  if (inputNodeIds.length) {
    const { getNode } = require('./fsStore')
    const { canViewCanvasMedia } = require('./canvasModel')
    for (const id of inputNodeIds) {
      if (buffers.length >= maxRefs) break
      const node = getNode(id)
      const buffer = readBlob(id)
      if (!node || !buffer) continue
      const ownFile = !node.ownerId || node.ownerId === user.id
      if (!ownFile && !canViewCanvasMedia(id, user, canvasId)) continue
      buffers.push(buffer)
    }
  }
  for (const item of references) {
    if (buffers.length >= maxRefs) break
    const value = typeof item === 'string' ? item : (item && item.dataUrl) || ''
    if (!value) continue
    // 复用 decodeImage 的三通道（data URL / http(s) / /api/fs/raw）—— 它只做字节解码不看扩展名
    buffers.push(await ttsInstance.decodeImage(value))
  }
  const names = []
  for (const buffer of buffers) {
    names.push(await ttsInstance.uploadImage(buffer, `tts-ref-${Date.now().toString(36)}-${names.length}.wav`))
  }
  return names
}

function buildDubWorkflow({ text, refName, emoText }) {
  const workflow = ttsInstance.loadTemplate(path.join(TEMPLATE_DIR, TTS_ENGINES.dub.template))
  workflow['1'].inputs.audio = refName
  workflow['2'].inputs.value = text
  // IndexTTS2Run 没有 seed 输入（temperature/num_beams 控随机性），别乱塞 seed 键
  if (emoText) {
    workflow['3'].inputs.use_emo_text = true
    workflow['3'].inputs.emo_text = emoText
  }
  return workflow
}

function buildChatWorkflow({ text, refNames, seed }) {
  const workflow = ttsInstance.loadTemplate(path.join(TEMPLATE_DIR, TTS_ENGINES.chat.template))
  workflow['1'].inputs.text = text
  workflow['1'].inputs.seed = seed
  // 参考音按序挂到 speaker1..4_voice；每个动态加一个 LoadAudio 节点（id 20+，避开模板占用的 1/9）
  refNames.slice(0, MAX_SPEAKER_REFS).forEach((name, index) => {
    const nodeId = String(20 + index)
    workflow[nodeId] = {
      class_type: 'LoadAudio',
      inputs: { audio: name },
      _meta: { title: `说话人 ${index + 1} 克隆音色` },
    }
    workflow['1'].inputs[`speaker${index + 1}_voice`] = [nodeId, 0]
  })
  return workflow
}

// ── 任务表（与音频/视频轨同形）──────────────────────────────────────

const ttsTasks = new Map()

function evictTtsTasks() {
  if (ttsTasks.size <= TASK_MAX) return
  const finished = [...ttsTasks.values()]
    .filter((t) => t.status === 'succeeded' || t.status === 'failed' || t.status === 'canceled')
    .sort((a, b) => a.createdAt - b.createdAt)
  for (const task of finished) {
    if (ttsTasks.size <= TASK_MAX) break
    ttsTasks.delete(task.id)
  }
}

function ttsPayload(task) {
  const payload = {
    id: task.id,
    status: task.status,
    engine: task.engine,
    created_at: Math.floor(task.createdAt / 1000),
  }
  if (task.error) payload.error = task.error
  if (task.status === 'succeeded') {
    payload.audio_url = `/api/canvas/tts-task/${task.id}/content`
    payload.url = payload.audio_url
    payload.mime = task.mime
    if (task.persisted) payload.persisted = { nodeId: task.persisted.nodeId, url: task.persisted.url, bytes: task.persisted.bytes, mime: task.persisted.mime }
  }
  return payload
}

/**
 * 本地 TTS 预扣（2026-11-22 六改）：按次计价，模型串=引擎名（dub/chat），与本地音频同一张 kind='audio' 价表。
 * credits/priceRules 惰性 require（与文件头惰性约定同理由：模块加载不碰库）。
 */
function prechargeLocalTts(user, engine) {
  const credits = require('./credits.js')
  const priceRules = require('./priceRules.js')
  if (!user || !user.id) return null
  if (user.id === 'svc-mcp-gateway') return null // svc 服务身份不扣（P1-7 对齐）
  if (!credits.enabled()) return null
  const price = priceRules.resolveAudioPrice(engine)
  if (!price) {
    console.warn(`[credits] 本地 TTS 引擎「${engine}」没有定价规则，本次不扣费（补规则见 price_rules 表 kind='audio'）`)
    return null
  }
  return credits.chargeOrReject(user.id, price.points, { reason: 'local-tts', model: String(engine) })
}

async function runTtsTask(task) {
  task.status = 'processing'
  try {
    const { artifacts } = await withGpuSlot(
      'tts',
      () => ttsInstance.runWorkflow(task.workflow, {
        timeoutMs: TTS_TIMEOUT_MS,
        artifactKeys: ARTIFACT_KEYS,
        infoOnly: true,
        signal: task.controller && task.controller.signal,
      }),
      { signal: task.controller && task.controller.signal },
    )
    if (!artifacts || !artifacts.length) throw new Error('8002 执行完成但没有产出音频')
    if (task.status === 'canceled') return
    task.artifact = artifacts[0]
    if (task.canvasId && task.ownerId) {
      try {
        const buffer = await ttsInstance.fetchImage(task.artifact)
        task.persisted = await persistGeneratedMedia({
          user: { id: task.ownerId },
          buffer,
          mime: task.mime,
          prompt: task.promptTrail,
          canvasProjectId: task.canvasId,
          prefix: 'tts',
        })
      } catch (e) {
        console.error(`[comfyTTS] ${task.id} 代存失败，仍由前端回传：${String((e && e.message) || e)}`)
      }
    }
    task.status = 'succeeded'
    console.log(`[comfyTTS] ${task.id} 完成 ${task.engine} · 用时 ${Math.round((Date.now() - task.createdAt) / 1000)}s`)
  } catch (e) {
    if (task.status === 'canceled') {
      console.log(`[comfyTTS] ${task.id} 已取消`)
      return
    }
    task.status = 'failed'
    task.error = String((e && e.message) || e)
    console.log(`[comfyTTS] ${task.id} 失败：${task.error}`)
  } finally {
    ttsBusy = false
    // 积分结算/退款（2026-11-22 六改）：终态 finally 必到 —— 成功 settle，其余（failed/取消/超时）refund。
    if (task.charge && task.charge.ledgerId) {
      const credits = require('./credits.js')
      try {
        if (task.status === 'succeeded') credits.settleCharge(task.charge.ledgerId)
        else credits.refundCharge(task.charge.ledgerId)
      } catch (e) {
        console.error(`[credits] 本地 TTS 结算/退款失败 ${task.charge.ledgerId}: ${String((e && e.message) || e)}`)
      }
    }
    // 使用统计（2026-11-14）：TTS 终态记次数（成败都记）。
    require('./usageStats.js').record({
      userId: task.ownerId, kind: 'tts', model: String(task.engine || ''), channel: 'local',
      outcome: task.status === 'succeeded' ? 'done' : task.status === 'canceled' ? 'canceled' : 'error',
      quantity: 1, durationMs: Date.now() - task.createdAt,
      ...(task.status === 'failed' && task.error ? { error: task.error } : {}),
    })
  }
}

// ── 路由处理 ───────────────────────────────────────────────────────

function reject(res, message, code = 400) {
  res.status(code).json({ error: { message: String(message || '') } })
}

/**
 * POST /api/canvas/tts-task
 * body: { engine:'dub'|'chat', text, inputNodeIds?: [音频资产id], references?: [dataURL],
 *         emoText?（dub 情绪描述）, seed?（chat 用）, canvasId? }
 * - dub（IndexTTS）：text = 台词，第 1 段参考音 = 克隆音色（必填）
 * - chat（VibeVoice）：text = 带 [N]: 标记的对话脚本，参考音按序 = 说话人 1..4 的克隆音色（可选）
 */
async function handleCreate(req, res) {
  const body = req.body || {}
  const user = (req.auth && req.auth.user) || null
  const canvasId = String(body.canvasId || '')
  if (!user) return reject(res, '没有可用的登录会话', 401)
  const engine = Object.prototype.hasOwnProperty.call(TTS_ENGINES, String(body.engine)) ? String(body.engine) : null
  if (!engine) return reject(res, `不支持的 TTS 引擎「${body.engine}」，可选 dub / chat`, 400)
  // 音频/配音权限闸（2026-12-25 解耦 localEngine）：对外版可关 localEngine（禁本地生图/视频）而单独开放音频/配音。
  if (!require('./credits.js').allows(user, 'audioGen')) return reject(res, '当前账号无音频生成权限', 403)
  if (!require('./modelAccess.js').canUserUseModel(user, 'local-comfyui', `comfy-tts-${engine}`)) return reject(res, '当前账号无权使用该模型', 403)
  const spec = TTS_ENGINES[engine]
  const text = String(body.text || '').trim()
  if (!text) return reject(res, '请先填写台词', 400)
  if (ttsBusy || heavyBusy()) {
    return reject(res, '本地引擎正在跑重型任务（8001/8002 同一时刻只跑一个），请等当前任务结束后再试', 409)
  }
  const seed = Number.isInteger(body.seed) && body.seed >= 0 ? body.seed : Math.floor(Math.random() * 2 ** 31)
  const emoText = engine === 'dub' ? String(body.emoText || '').trim() : ''

  try {
    await ttsInstance.ensureComfyService()
    await waitTtsReady(spec.ready)
    const refNames = await uploadReferenceAudios(body, user, canvasId, spec.maxRefs)
    if (engine === 'dub' && !refNames.length) {
      return reject(res, '配音需要一段参考音（克隆音色）：请把音频节点连到本节点的上游', 400)
    }
    let workflow
    if (engine === 'dub') {
      workflow = buildDubWorkflow({ text, refName: refNames[0], emoText })
    } else {
      workflow = buildChatWorkflow({ text, refNames, seed })
      await resolveVibeVoiceModel(workflow)
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 24)
    const task = {
      id, status: 'queued', error: '', workflow, engine, seed, promptTrail: text,
      mime: spec.mime, artifact: null, persisted: null, createdAt: Date.now(),
      ownerId: user.id, canvasId, controller: new AbortController(),
    }
    // 积分预扣（2026-11-22 六改）：所有校验都过了、任务即将排队 —— 余额不足 402 不占忙位。
    // 结算/退款挂 runTtsTask 终态 finally（成功 settle，失败/取消 refund）。
    let charge = null
    try {
      charge = prechargeLocalTts(user, engine)
    } catch (e) {
      return reject(res, String((e && e.message) || e), (e && e.status) || 402)
    }
    task.charge = charge
    ttsBusy = true
    ttsTasks.set(id, task)
    evictTtsTasks()
    res.json(ttsPayload(task))
    void runTtsTask(task)
  } catch (e) {
    ttsBusy = false
    const message = String((e && e.message) || e)
    console.log(`[comfyTTS] 提交失败：${message}`)
    return reject(res, message, 500)
  }
}

function handleStatus(req, res) {
  const task = ttsTasks.get(String(req.params.id || ''))
  if (!task) return reject(res, 'TTS 任务不存在或已过期', 404)
  res.json(ttsPayload(task))
}

function handleCancel(req, res) {
  const user = (req.auth && req.auth.user) || null
  const task = ttsTasks.get(String(req.params.id || ''))
  if (!task || !user || task.ownerId !== user.id) return reject(res, 'TTS 任务不存在或已过期', 404)
  if (task.status !== 'queued' && task.status !== 'processing') return res.json(ttsPayload(task))
  task.status = 'canceled'
  task.error = '已取消'
  try {
    task.controller.abort()
  } catch {
    /* abort 失败不影响状态机 */
  }
  console.warn(`[comfyTTS] ${task.id} 收到取消`)
  res.json(ttsPayload(task))
}

async function handleContent(req, res) {
  const task = ttsTasks.get(String(req.params.id || ''))
  if (!task) return reject(res, 'TTS 任务不存在或已过期', 404)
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
    }
    if (!task.artifact) return reject(res, '8002 实例已重启或被闲置关闭，这次产物取不到了 —— 请重新生成', 409)
    const buffer = await ttsInstance.fetchImage(task.artifact)
    res.status(200)
    res.setHeader('Content-Type', task.mime)
    res.setHeader('Content-Length', String(buffer.length))
    res.end(buffer)
  } catch (e) {
    reject(res, `取回音频失败：${String((e && e.message) || e)}`, 502)
  }
}

module.exports = {
  TTS_ENGINES,
  buildDubWorkflow,
  buildChatWorkflow,
  isTtsBusy,
  handleCreate,
  handleStatus,
  handleCancel,
  handleContent,
}
