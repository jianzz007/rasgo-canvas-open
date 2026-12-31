'use strict'
// AI 抠图（去背景）本地推理接口 —— 双引擎版。
//
// 与「超分」的关系：走同一套架构 —— 常驻 Python 服务 + 按需拉起 + 闲置关闭，
// 因为抠图同样是 GPU 任务，torch 冷启动 + 权重加载（实测 8.2s）不能每请求付一遍。
//
// 两个引擎（2026-10-25 横向实测定档，见 抠图效果升级评测-2026-10.md）：
//   1. birefnet（tools/matting/matting_server.py，端口 3235，生产 venv / torch 2.5.1）
//      承载 lucida（默认）/ rmbg2 / general / portrait / hr —— 五个都是 BiRefNet 架构。
//   2. feynobg（tools/matting/feynobg_server.py，端口 3236，eval venv / torch 2.6）
//      FeyNoBg 走 nobg/transformers 5.x 生态，**要求 torch>=2.6**，与生产 venv 不兼容，
//      所以是独立进程独立 venv；HTTP 协议与 birefnet 引擎逐字段一致，这里只做路由。
// 两个引擎的拉起/健康探测/闲置回收逻辑完全同构，由 makeEngine 工厂各生成一份。
//
// 依赖本机的一个工具目录，默认 <项目根>/tools/matting，可用 MATTING_DIR 覆盖。
// 接口形状与 aiGateway / upscale 保持一致：{ created, data: [{ b64_json }] }。
// 但**输出永远是带 alpha 的 PNG，且尺寸与输入完全一致**（抠图不缩放交付物）。
const express = require('express')
// 与网关那四条慢接口共用同一份心跳实现：抠图要等 Python 冷启动 + GPU 推理，
// 经隧道时全程无字节回传会被 Cloudflare 掐断（实测静默 150s → 524 @ 125.96s）。
const { startHeartbeat, sendJson } = require('./httpHeartbeat')
const usageStats = require('./usageStats.js')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const net = require('net')

const { fetchToBuffer } = require('./generate')
const { withGpuSlot } = require('./gpuQueue')

const router = express.Router()

const MATTING_DIR = String(process.env.MATTING_DIR || '').trim()
  || path.join(__dirname, '..', '..', 'tools', 'matting')

/** venv 里的 python 可执行文件（Windows 是 Scripts/python.exe，其他是 bin/python）。 */
function pythonExe(venvDir) {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python')
}

const MATTING_ENTRY = path.join(MATTING_DIR, 'matting_server.py')
const MATTING_PYTHON = pythonExe(path.join(MATTING_DIR, 'venv'))
const MATTING_SERVICE_URL = String(process.env.MATTING_SERVICE_URL || `http://127.0.0.1:${process.env.MATTING_PORT || 3235}`).replace(/\/+$/, '')

const FEYNOBG_ENTRY = path.join(MATTING_DIR, 'feynobg_server.py')
const FEYNOBG_PYTHON = String(process.env.FEYNOBG_PYTHON || '').trim()
  || pythonExe(path.join(MATTING_DIR, 'eval-2026-10', 'venv'))
const FEYNOBG_SERVICE_URL = String(process.env.FEYNOBG_SERVICE_URL || `http://127.0.0.1:${process.env.FEYNOBG_PORT || 3236}`).replace(/\/+$/, '')

// 模型清单：短 id -> 所属引擎 + 权重相对路径（相对 MATTING_DIR/models）。
// ready 判定就是这个文件存在与否；没下载的模型前端置灰。
// 旧 BiRefNet 三档（general/portrait/hr）实测垫底/偏科，2026-10-25 已随权重一起移除。
const MODEL_FILES = {
  lucida: { engine: 'birefnet', file: 'BiRefNet-lucida.safetensors' },
  rmbg2: { engine: 'birefnet', file: 'BiRefNet-rmbg2.safetensors' },
  feynobg: { engine: 'feynobg', file: path.join('FeyNoBg', 'model.safetensors') },
}
const DEFAULT_MODEL = 'lucida'

// 首次请求要加载权重（实测 8.2s），加上 torch 冷启动，给足
const MATTING_START_TIMEOUT_MS = 180 * 1000
// 抠图本身很快（4K 分块 3.4s），但大图 + 首轮显存分配留足余量
const MATTING_TIMEOUT_MS = 10 * 60 * 1000
// 闲置多久后自动关掉（毫秒）。设 0 = 不自动关闭。两个引擎共用。
const MATTING_IDLE_TIMEOUT_MS = Math.max(0, Number(process.env.MATTING_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0)

function sendError(res, error, code = 502) {
  const message = typeof error === 'string' ? error : String((error && error.message) || error)
  // 心跳已经发过头了（跑过 20 秒的慢单）：状态码改不了，只能用 JSON 体表达错误。
  // 前端 parseImagePayload 认 body 里的 error，两边是对齐的。
  if (res.headersSent) {
    res.end(JSON.stringify({ error: { message, type: 'matting_error' } }))
    return
  }
  res.status(code).json({ error: { message, type: 'matting_error' } })
}

/** 裸 TCP 探测端口是否被占用（用于识别「有残留进程但不健康」的情况）。 */
function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const done = (value) => { try { socket.destroy() } catch { /* ignore */ } resolve(value) }
    socket.setTimeout(800)
    socket.on('connect', () => done(true))
    socket.on('timeout', () => done(false))
    socket.on('error', () => done(false))
  })
}

/**
 * 按端口号找到监听者并整树杀掉。
 * 与 upscale.js 里的同名函数同思路：Node 重启后旧 Python 子进程会变孤儿，
 * shutdown() 拿不到句柄就杀不掉，所以留一条从端口反查 PID 的兜底路径。
 */
async function killPortHolder(port, logTag) {
  try {
    let pids = []
    if (process.platform === 'win32') {
      const out = await new Promise((resolve) => {
        const cp = spawn('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true })
        let buf = ''
        cp.stdout.on('data', (d) => { buf += d.toString() })
        cp.on('close', () => resolve(buf))
        cp.on('error', () => resolve(''))
      })
      for (const line of out.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line)) continue
        if (!line.match(new RegExp(`[:.]${port}\\s`))) continue
        const pid = line.trim().split(/\s+/).pop()
        if (pid && /^\d+$/.test(pid)) pids.push(pid)
      }
    } else {
      const out = await new Promise((resolve) => {
        const cp = spawn('lsof', ['-ti', `:${port}`])
        let buf = ''
        cp.stdout.on('data', (d) => { buf += d.toString() })
        cp.on('close', () => resolve(buf))
        cp.on('error', () => resolve(''))
      })
      pids = out.split(/\s+/).filter((x) => /^\d+$/.test(x))
    }

    pids = [...new Set(pids)]
    if (!pids.length) return 0
    for (const pid of pids) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/T', '/F', '/PID', pid], { windowsHide: true, stdio: 'ignore' })
        } else {
          process.kill(Number(pid), 'SIGKILL')
        }
      } catch { /* ignore */ }
    }
    console.log(`[${logTag}] 已回收端口 ${port} 上的残留进程：${pids.join(', ')}`)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    return pids.length
  } catch {
    return 0
  }
}

/**
 * 常驻 Python 服务管理器：probe / ensure / call / shutdown / touch。
 * matting_server 与 feynobg_server 的 HTTP 协议一致，这里参数化端口与入口即可复用。
 */
function makeEngine(cfg) {
  // cfg: { name, entry, python, url, portEnv, defaultPort, dir, startHint }
  const state = { child: null, starting: null, idleTimer: null }
  const tag = cfg.name

  /** 探测服务是否在线（超时 2s，不阻塞主流程）。 */
  async function probe() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    try {
      const resp = await fetch(`${cfg.url}/health`, { signal: controller.signal })
      if (!resp.ok) return null
      const info = await resp.json()
      return info && info.ok ? info : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /** 确保服务在跑：已健康直接返回；否则拉起子进程并等它就绪。幂等。 */
  async function ensure() {
    if (process.env.DISABLE_MATTING_AUTOSTART === '1') {
      throw new Error(`「${tag}」自动启动已用 DISABLE_MATTING_AUTOSTART=1 关闭。${cfg.startHint}`)
    }
    if (await probe()) {
      touch()
      return { started: false, alreadyRunning: true }
    }
    if (state.starting) return state.starting

    state.starting = (async () => {
      if (!fs.existsSync(cfg.entry)) {
        throw new Error(`未找到「${tag}」服务脚本：${cfg.entry}。抠图是可选的额外组件，不装不影响其他功能。`)
      }
      if (!fs.existsSync(cfg.python)) {
        throw new Error(`未找到「${tag}」的 Python 环境：${cfg.python}。${cfg.startHint}`)
      }
      const port = Number(new URL(cfg.url).port || 80)
      if (await portInUse(port)) {
        if (!state.child) {
          await killPortHolder(port, tag)
          if (await portInUse(port)) {
            throw new Error(`端口 ${port} 仍被占用且「${tag}」服务没有响应，请手动结束该进程后重试。`)
          }
        } else {
          throw new Error(`端口 ${port} 被占用但「${tag}」服务没有响应，可能有残留进程。请结束它后重试，或重启画布服务。`)
        }
      }

      try {
        state.child = spawn(cfg.python, [cfg.entry], {
          cwd: cfg.dir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, [cfg.portEnv]: String(port), PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
        })
        state.child.stdout.on('data', (d) => process.stdout.write(`[${tag}] ${d}`))
        state.child.stderr.on('data', (d) => process.stderr.write(`[${tag}] ${d}`))
        state.child.on('error', (err) => console.error(`[${tag}] 子进程启动失败:`, err.message))
        state.child.on('exit', (code) => {
          console.log(`[${tag}] 子进程已退出 (code=${code})`)
          state.child = null
        })
        console.log(`[${tag}] 已自动拉起服务（127.0.0.1:${port}），首次加载权重需数秒…`)
      } catch (err) {
        throw new Error(`拉起「${tag}」服务失败：${err.message}`)
      }

      const deadline = Date.now() + MATTING_START_TIMEOUT_MS
      while (Date.now() < deadline) {
        if (await probe()) {
          touch()
          return { started: true, alreadyRunning: false }
        }
        await new Promise((resolve) => setTimeout(resolve, 700))
      }
      throw new Error(`「${tag}」服务启动超时（${Math.round(MATTING_START_TIMEOUT_MS / 1000)}s）。请查看服务日志里 [${tag}] 开头的行。`)
    })()

    try {
      return await state.starting
    } finally {
      state.starting = null
    }
  }

  /** 服务退出 / 闲置时收掉子进程。 */
  function shutdown() {
    if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null }
    const child = state.child
    state.child = null
    if (!child || child.killed || !child.pid) return
    try {
      if (process.platform === 'win32') {
        // Windows 上 venv 的 python.exe 是重定向器，必须整棵树杀，否则真进程变孤儿占着端口。
        spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      } else {
        child.kill()
      }
    } catch { /* ignore */ }
  }

  /** 记一次「被使用」，重置闲置关闭倒计时。只对**我们自己拉起的**服务生效。 */
  function touch() {
    if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null }
    if (!(MATTING_IDLE_TIMEOUT_MS > 0) || !state.child) return
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null
      if (!state.child) return
      console.log(`[${tag}] 闲置 ${Math.round(MATTING_IDLE_TIMEOUT_MS / 1000)}s，自动关闭服务（下次使用会自动拉起）`)
      shutdown()
    }, MATTING_IDLE_TIMEOUT_MS)
    if (typeof state.idleTimer.unref === 'function') state.idleTimer.unref()
  }

  /** 调用本机常驻服务。modelKey 仅作透传（birefnet 引擎用它选权重，feynobg 忽略）。 */
  async function call(modelKey, image) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), MATTING_TIMEOUT_MS)
    try {
      const resp = await fetch(`${cfg.url}/matting`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image, model: modelKey }),
        signal: controller.signal,
      })
      const payload = await resp.json().catch(() => null)
      if (!resp.ok || !payload) {
        throw new Error((payload && payload.error && payload.error.message) || `「${tag}」服务返回 HTTP ${resp.status}`)
      }
      const b64 = payload.data && payload.data[0] && payload.data[0].b64_json
      if (!b64) throw new Error('抠图服务没有返回图片数据')
      return {
        output: Buffer.from(b64, 'base64'),
        width: payload.width,
        height: payload.height,
        tiles: payload.tiles,
        seconds: payload.seconds,
      }
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error(`抠图服务超时（超过 ${Math.round(MATTING_TIMEOUT_MS / 60000)} 分钟）`)
      }
      const text = String((error && error.message) || error)
      if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(text)) {
        throw new Error(
          `连不上「${tag}」服务（${cfg.url}），自动拉起也没成功。`
          + `请查看服务日志里 [${tag}] 开头的行，或手动启动：${cfg.startHint}`,
        )
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  return { cfg, probe, ensure, shutdown, touch, call }
}

const birefnetEngine = makeEngine({
  name: 'matting',
  entry: MATTING_ENTRY,
  python: MATTING_PYTHON,
  url: MATTING_SERVICE_URL,
  portEnv: 'MATTING_PORT',
  dir: MATTING_DIR,
  startHint: '手动双击 tools\\matting\\start-matting-server.cmd',
})
const feynobgEngine = makeEngine({
  name: 'feynobg',
  entry: FEYNOBG_ENTRY,
  python: FEYNOBG_PYTHON,
  url: FEYNOBG_SERVICE_URL,
  portEnv: 'FEYNOBG_PORT',
  dir: MATTING_DIR,
  startHint: '用 tools\\matting\\eval-2026-10\\venv 手动运行 tools\\matting\\feynobg_server.py',
})
const ENGINES = { birefnet: birefnetEngine, feynobg: feynobgEngine }

function modelWeightPath(modelKey) {
  return path.join(MATTING_DIR, 'models', MODEL_FILES[modelKey].file)
}

function modelReady(modelKey) {
  return fs.existsSync(modelWeightPath(modelKey))
}

/** 把前端传来的 data URL / http(s) 地址 / 本站原始文件地址统一解成 data URL 交给 Python 侧。 */
async function resolveImageInput(value, user) {
  const text = String(value || '')
  if (/^data:/i.test(text)) return text
  let buffer = null
  if (/^https?:\/\//i.test(text)) {
    buffer = await fetchToBuffer(text)
  } else if (/^\/api\/fs\/raw\//.test(text)) {
    const { readBlob, getNode, canReadNode } = require('./fsStore')
    const id = decodeURIComponent(text.split('/').pop().split('?')[0])
    const node = getNode(id)
    if (!node || node.type !== 'file') throw new Error('找不到该图片文件')
    if (!user || !canReadNode(user, node)) throw new Error('没有该图片的访问权限')
    buffer = readBlob(id)
    if (!buffer) throw new Error('找不到该图片文件')
  } else {
    throw new Error('图片仅支持 data URL、http(s) 地址或本站文件地址')
  }
  return `data:image/png;base64,${buffer.toString('base64')}`
}

// 抠图模型清单（前端用来渲染下拉；backend 恒为本机 Python 服务）。
// service 字段保留 birefnet 引擎的探测信息（tile/分块是它的概念）；feynobg 单独给一行状态。
router.get('/api/v1/images/matting/models', async (_req, res) => {
  const svc = await birefnetEngine.probe()
  const feynSvc = await feynobgEngine.probe()
  res.json({
    object: 'list',
    data: Object.entries(MODEL_FILES).map(([id, meta]) => ({
      id,
      file: meta.file,
      engine: meta.engine,
      // 该权重是否已下载（feynobg 还要求它的 venv 在）—— 没就绪的让前端置灰，别让用户点了才报错
      ready: modelReady(id) && (meta.engine !== 'feynobg' || fs.existsSync(FEYNOBG_PYTHON)),
    })),
    service: {
      available: Boolean(svc),
      service_url: MATTING_SERVICE_URL,
      gpu: svc ? svc.gpu : null,
      tile: svc ? svc.tile : null,
      installed: fs.existsSync(MATTING_PYTHON) && fs.existsSync(MATTING_ENTRY),
      autostart: process.env.DISABLE_MATTING_AUTOSTART !== '1',
      idle_timeout_ms: MATTING_IDLE_TIMEOUT_MS,
      feynobg: {
        available: Boolean(feynSvc),
        service_url: FEYNOBG_SERVICE_URL,
        installed: fs.existsSync(FEYNOBG_PYTHON) && fs.existsSync(FEYNOBG_ENTRY),
      },
    },
  })
})

// 预热：用户在弹窗里选中模型时提前拉起 birefnet 引擎（幂等）。
// feynobg 引擎不在这里拉起（0.3B 权重冷加载约 80s），等用户真正提交 model=feynobg 时再拉。
router.post('/api/v1/images/matting/ensure', async (_req, res) => {
  try {
    const info = await birefnetEngine.ensure()
    const svc = await birefnetEngine.probe()
    const feynSvc = await feynobgEngine.probe()
    console.log(`[matting] 服务就绪（${info.alreadyRunning ? '已在运行' : '本次拉起'}）`)
    res.json({
      ok: true, ...info,
      service: svc ? { gpu: svc.gpu, tile: svc.tile } : null,
      feynobg: { available: Boolean(feynSvc) },
    })
  } catch (error) {
    console.error(`[matting] 拉起失败：${error && error.message ? error.message : error}`)
    sendError(res, error)
  }
})


// 抠图权限闸（2026-12-25 解耦 localEngine）：对外版可关 localEngine（禁本地生图/视频）而单独开放抠图。
function guardLocalEngineMatting(req, res) {
  const user = req.auth && req.auth.user
  if (!user || !require('./credits.js').allows(user, 'matting')) {
    res.status(403).json({ error: { message: '当前账号无抠图权限' } })
    return false
  }
  return true
}
router.post('/api/v1/images/matting', async (req, res) => {
  if (!guardLocalEngineMatting(req, res)) return
  const body = req.body || {}
  const modelKey = String(body.model || DEFAULT_MODEL).trim().toLowerCase()
  const meta = MODEL_FILES[modelKey]
  if (!meta) {
    return sendError(res, `不支持的抠图模型「${modelKey}」，可选：${Object.keys(MODEL_FILES).join(' / ')}`, 400)
  }
  if (!body.image) return sendError(res, '缺少待处理的图片', 400)
  if (!modelReady(modelKey)) {
    return sendError(res, `抠图权重未下载：${meta.file}。请参考 抠图效果升级评测-2026-10.md 下载。`, 400)
  }
  const engine = ENGINES[meta.engine]
  const user = req.auth && req.auth.user
  const userId = user && user.id
  const credits = require('./credits')
  const priceRules = require('./priceRules')
  if (user && !credits.allows(user, 'matting')) {
    return sendError(res, '当前账号无抠图权限', 403)
  }
  let charge = null
  if (credits.enabled() && userId) {
    const price = priceRules.resolveToolPrice('matting')
    if (price && price.points > 0) {
      try {
        charge = credits.chargeOrReject(userId, price.points, { reason: 'matting', model: '抠图 / 去背景' })
      } catch (err) {
        return sendError(res, err, err.status || 402)
      }
    }
  }

  // 冷启动（拉起 Python + 加载权重，允许到 180 秒）加大图分块推理，
  // 静默期远超隧道的忍耐度 —— 20 秒后开始用心跳续命，快请求与参数错误不受影响。
  const stopHeartbeat = startHeartbeat(res)
  // 使用统计（2026-11-14）：本地 GPU 工具也记（用户拍板），成败都记。
  const statStartedAt = Date.now()
  try {
    const image = await resolveImageInput(body.image, req.auth && req.auth.user)
    const result = await withGpuSlot('matting', async () => {
      try {
        await engine.ensure()
        return await engine.call(modelKey, image)
      } finally {
        engine.touch()
      }
    })
    if (charge) { try { credits.settleCharge(charge.ledgerId) } catch { /* 结算异常不影响交付 */ } }
    usageStats.record({
      userId, kind: 'matting', model: modelKey, channel: 'local',
      outcome: 'done', quantity: 1, durationMs: Date.now() - statStartedAt,
    })
    console.log(`[matting] ${modelKey} ${result.width}x${result.height} tiles=${result.tiles} ${result.seconds}s`)
    sendJson(res, stopHeartbeat, {
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: result.output.toString('base64') }],
      model: modelKey,
      width: result.width,
      height: result.height,
    })
  } catch (error) {
    if (charge) { try { credits.refundCharge(charge.ledgerId) } catch { /* 退款兜底 */ } }
    usageStats.record({
      userId, kind: 'matting', model: modelKey, channel: 'local',
      outcome: 'error', quantity: 1, durationMs: Date.now() - statStartedAt,
    })
    console.error(`[matting] 失败：${error && error.message ? error.message : error}`)
    sendError(res, error, error && error.status ? error.status : 502)
  }
})

/**
 * 内部兜底抠图（分层 PNG 等显式要求 transparent 背景但上游返回不透明图时调用）。
 * 仅在权重已就位且调用成功时返回真透明 PNG Buffer；任何异常静默返回 null，绝不阻断主交付链路。
 */
async function mattingBufferIfReady(buffer, modelKey = DEFAULT_MODEL) {
  try {
    if (!buffer || !buffer.length) return null
    const key = String(modelKey || DEFAULT_MODEL).trim().toLowerCase()
    const meta = MODEL_FILES[key]
    if (!meta || !modelReady(key)) return null
    const engine = ENGINES[meta.engine]
    if (!engine) return null
    const result = await withGpuSlot('matting:auto', async () => {
      try {
        await engine.ensure()
        return await engine.call(key, buffer)
      } finally {
        engine.touch()
      }
    })
    return result && result.output && result.output.length ? result.output : null
  } catch (error) {
    console.warn(`[matting] 透明兜底跳过：${error && error.message ? error.message : error}`)
    return null
  }
}

module.exports = { router, ensureMattingService: birefnetEngine.ensure, mattingBufferIfReady, shutdownMatting: () => { birefnetEngine.shutdown(); feynobgEngine.shutdown() } }
