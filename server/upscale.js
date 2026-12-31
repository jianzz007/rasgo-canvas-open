'use strict'
// AI 超分（Real-ESRGAN）本地推理接口。
//
// 与「放大」的区别：画布的「放大」是 Canvas 双三次插值（纯算法，不产生新细节）；
// 这里走的是真实的超分模型（realesrgan-ncnn-vulkan，Vulkan 直接用 GPU），会重建细节。
//
// 依赖本机的一个便携工具目录（无需 Python/PyTorch/CUDA），默认位于
// <项目根>/tools/realesrgan-ncnn-vulkan，可用环境变量 REALESRGAN_DIR 覆盖。
//
// 接口形状与 aiGateway 的图像接口保持一致：{ created, data: [{ b64_json }] }。
const express = require('express')
// 同抠图：同步 /api/v1/images/upscale 会一直静默到 GPU 算完，经隧道必被掐。
const { startHeartbeat, sendJson } = require('./httpHeartbeat')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile, spawn } = require('child_process')
const net = require('net')

const { fetchToBuffer, persistGeneratedImage } = require('./generate')
const usageStats = require('./usageStats.js')
const { withGpuSlot } = require('./gpuQueue')
// 超分 V3（本地 ComfyUI 工作流）——外部应用，生命周期与 HAT/OSEDiff 那套"我们自己 spawn"不同，
// 细节与坑都写在 server/comfy.js 顶部。
const comfy = require('./comfy')

// 可选依赖：装不上时降级为「只跑模型、不做收尾缩放」（见下方 resize 分支）。
let sharp = null
try { sharp = require('sharp') } catch { sharp = null }

const router = express.Router()

const TOOL_DIR = String(process.env.REALESRGAN_DIR || '').trim()
  || path.join(__dirname, '..', '..', 'tools', 'realesrgan-ncnn-vulkan')
const EXE_NAME = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan'
const EXE = path.join(TOOL_DIR, EXE_NAME)

// 前端传的是短 id；这里映射到工具里的模型名。新增模型只要加一行。
const MODEL_MAP = {
  x4plus: 'realesrgan-x4plus',
  anime: 'realesrgan-x4plus-anime',
}

// ── HAT（更高质量的保真型超分）走独立的常驻 Python 推理服务 ──
// 为什么单独一个进程：torch 冷启动 + CUDA 上下文初始化每次请求都付一遍不可接受，
// 所以模型常驻显存，Node 侧只做 HTTP 转发。
// 本服务会按需自动拉起它（与 index.js 托管 mcp-bridge 的做法一致：先探活、没有再拉）。
// 环境变量：DISABLE_HAT_AUTOSTART=1 关闭自动拉起；HAT_PORT / HAT_SERVICE_URL 自定义。
const HAT_SERVICE_URL = String(process.env.HAT_SERVICE_URL || `http://127.0.0.1:${process.env.HAT_PORT || 3232}`).replace(/\/+$/, '')
// 服务端模型 id -> Python 服务里的模型 key
const HAT_MODEL_MAP = {
  hat: 'x4plus',
  'hat-sharper': 'sharper',
}
const HAT_TIMEOUT_MS = 10 * 60 * 1000

const HAT_DIR = path.join(__dirname, '..', '..', 'tools', 'hat')
const HAT_ENTRY = path.join(HAT_DIR, 'hat_server.py')
const HAT_PYTHON = process.platform === 'win32'
  ? path.join(HAT_DIR, 'venv', 'Scripts', 'python.exe')
  : path.join(HAT_DIR, 'venv', 'bin', 'python')
const HAT_START_TIMEOUT_MS = 90 * 1000
// 闲置多久后自动关掉 HAT 服务（毫秒）。设 0 = 不自动关闭（一直常驻）。
// HAT 常驻约 13GB 内存，所以默认「用完几分钟就收掉」，下次用再自动拉起（首次约 3.5s）。
const HAT_IDLE_TIMEOUT_MS = Math.max(0, Number(process.env.HAT_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0)

// ── OSEDiff（生成式扩散超分）走另一个常驻 Python 服务 ──
// 与 HAT 同构（按需拉起 + 闲置关闭），但**路线不同**：
//   生成式 = 会「编」出纹理 → 皮肤/发丝质感明显更好；代价是**会把文字、logo 改坏**。
// 所以两者**并存**，由用户在弹窗里按素材选，不是互相替代。
// 环境变量：DISABLE_OSEDIFF_AUTOSTART=1 / OSEDIFF_PORT / OSEDIFF_SERVICE_URL / OSEDIFF_IDLE_TIMEOUT_MS
const OSEDIFF_SERVICE_URL = String(process.env.OSEDIFF_SERVICE_URL || `http://127.0.0.1:${process.env.OSEDIFF_PORT || 3233}`).replace(/\/+$/, '')
const OSEDIFF_MODEL_MAP = {
  osediff: 'osediff',
}
const OSEDIFF_TIMEOUT_MS = 10 * 60 * 1000
const OSEDIFF_DIR = path.join(__dirname, '..', '..', 'tools', 'osediff')
const OSEDIFF_ENTRY = path.join(OSEDIFF_DIR, 'osediff_server.py')
const OSEDIFF_PYTHON = process.platform === 'win32'
  ? path.join(OSEDIFF_DIR, 'venv', 'Scripts', 'python.exe')
  : path.join(OSEDIFF_DIR, 'venv', 'bin', 'python')
// OSEDiff 首次要加载 SD2.1 + LoRA（实测约 47s），启动超时给足
const OSEDIFF_START_TIMEOUT_MS = 180 * 1000
const OSEDIFF_IDLE_TIMEOUT_MS = Math.max(0, Number(process.env.OSEDIFF_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0)

// ── AdcSR（OSEDiff 的蒸馏版：纯图到图，加载 ~7s，皮肤质感 + 文字都干净）──
// 与 HAT/OSEDiff 同构：常驻 Python 服务 + 按需拉起 + 闲置关闭。
// 环境变量：DISABLE_ADCSR_AUTOSTART=1 / ADCSR_PORT / ADCSR_SERVICE_URL / ADCSR_IDLE_TIMEOUT_MS
const ADCSR_SERVICE_URL = String(process.env.ADCSR_SERVICE_URL || `http://127.0.0.1:${process.env.ADCSR_PORT || 3234}`).replace(/\/+$/, '')
const ADCSR_MODEL_MAP = { adcsr: 'adcsr' }
const ADCSR_TIMEOUT_MS = 10 * 60 * 1000
const ADCSR_DIR = path.join(__dirname, '..', '..', 'tools', 'adcsr')
const ADCSR_ENTRY = path.join(ADCSR_DIR, 'adcsr_server.py')
const ADCSR_PYTHON = process.platform === 'win32'
  ? (fs.existsSync(path.join(ADCSR_DIR, 'venv', 'Scripts', 'python.exe')) ? path.join(ADCSR_DIR, 'venv', 'Scripts', 'python.exe') : path.join(OSEDIFF_DIR, 'venv', 'Scripts', 'python.exe'))
  : (fs.existsSync(path.join(ADCSR_DIR, 'venv', 'bin', 'python')) ? path.join(ADCSR_DIR, 'venv', 'bin', 'python') : path.join(OSEDIFF_DIR, 'venv', 'bin', 'python'))
// AdcSR 加载 ~7s（不用 CLIP/text encoder，只 SD2.1 + halfDecoder + LoRA）
const ADCSR_START_TIMEOUT_MS = 90 * 1000
const ADCSR_IDLE_TIMEOUT_MS = Math.max(0, Number(process.env.ADCSR_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0)

const MAX_LONG_EDGE = 4096
const MIN_LONG_EDGE = 512
// 每轮固定 x4；最多两轮（473px 输入 → 1892 → 7568，足够覆盖到 4096）。
const MAX_ROUNDS = 2
const RUN_TIMEOUT_MS = 5 * 60 * 1000

function sendError(res, error, code = 502) {
  const message = typeof error === 'string' ? error : String((error && error.message) || error)
  // 心跳已发过头就不能再改状态码，慢单的错误一律走 JSON 体（与网关那四条一致）。
  if (res.headersSent) {
    res.end(JSON.stringify({ error: { message, type: 'upscale_error' } }))
    return
  }
  res.status(code).json({ error: { message, type: 'upscale_error' } })
}

/** 把前端传来的 data URL / http(s) 地址 / 本站原始文件地址统一解成 Buffer。 */
async function decodeImage(value, user) {
  const text = String(value || '')
  const dataUrl = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(text)
  if (dataUrl) {
    return dataUrl[2]
      ? Buffer.from(dataUrl[3], 'base64')
      : Buffer.from(decodeURIComponent(dataUrl[3]), 'utf8')
  }
  if (/^https?:\/\//i.test(text)) return fetchToBuffer(text)
  if (/^\/api\/fs\/raw\//.test(text)) {
    const { readBlob, getNode, canReadNode } = require('./fsStore')
    const id = decodeURIComponent(text.split('/').pop().split('?')[0])
    const node = getNode(id)
    if (!node || node.type !== 'file') throw new Error('找不到该图片文件')
    if (!user || !canReadNode(user, node)) throw new Error('没有该图片的访问权限')
    const buffer = readBlob(id)
    if (buffer) return buffer
    throw new Error('找不到该图片文件')
  }
  throw new Error('图片仅支持 data URL 或 http(s) 地址')
}

/**
 * Python 侧超分服务（HAT 3232 / OSEDiff 3233 / AdcSR 3234）的 decode_image 只认
 * data URL 和 http(s)（见 tools/osediff/osediff_server.py）。
 * 画布节点经网关代存后 content 是 `/api/fs/raw/<id>` 相对地址，浏览器端不会转 ——
 * 以前节点内容都是上游 http(s) URL 所以没暴露；这里在转发前统一解成 data URL。
 * 超分 V3（comfy.js）不用转：它的 decodeImage 本来就认本站地址。
 */
async function toServiceImageValue(value, user) {
  const text = String(value || '')
  if (!/^\/api\/fs\/raw\//.test(text)) return value
  const buffer = await decodeImage(text, user)
  let mime = 'image/png'
  try {
    const { getNode } = require('./fsStore')
    const node = getNode(text.split('/').pop())
    if (node && node.mime) mime = node.mime
  } catch { /* mime 拿不到就用默认 png */ }
  return `data:${mime};base64,${buffer.toString('base64')}`
}

function runExe(input, output, model, scale) {
  return new Promise((resolve, reject) => {
    execFile(
      EXE,
      ['-i', input, '-o', output, '-n', model, '-s', String(scale)],
      { cwd: TOOL_DIR, timeout: RUN_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = String(stderr || '').trim().slice(0, 200)
          reject(new Error(`超分进程失败：${detail || error.message}`))
          return
        }
        if (!fs.existsSync(output)) {
          reject(new Error('超分进程没有产出文件'))
          return
        }
        resolve()
      },
    )
  })
}

// GPU 推理统一走全局共享 FIFO 队列（./gpuQueue），避免与抠图/音频/TTS 并发抢显存。

/** 探测 HAT 服务是否在线（用于 /models 与错误提示，超时 2s，不阻塞主流程）。 */
async function probeHatService() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  try {
    const resp = await fetch(`${HAT_SERVICE_URL}/health`, { signal: controller.signal })
    if (!resp.ok) return null
    const info = await resp.json()
    return info && info.ok ? info : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 探测 AdcSR 服务是否在线（超时 2s，不阻塞主流程）。 */
async function probeAdcsrService() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  try {
    const resp = await fetch(`${ADCSR_SERVICE_URL}/health`, { signal: controller.signal })
    if (!resp.ok) return null
    const info = await resp.json()
    return info && info.ok ? info : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 探测 OSEDiff 服务是否在线（超时 2s，不阻塞主流程）。 */
async function probeOSEDiffService() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  try {
    const resp = await fetch(`${OSEDIFF_SERVICE_URL}/health`, { signal: controller.signal })
    if (!resp.ok) return null
    const info = await resp.json()
    return info && info.ok ? info : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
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
 *
 * 为什么需要：Node 进程重启后旧 Python 子进程会变孤儿，`shutdown*()` 拿不到句柄就杀不掉。
 * 所以这里提供一条**不依赖句柄**的兜底路径：直接从端口反查 PID 再 kill。
 * 仅用于我们自己占用的本机服务端口（HAT 3232 / OSEDiff 3233 / AdcSR 3234）。
 */
async function killPortHolder(port) {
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
      // 形如：  TCP    127.0.0.1:3234    0.0.0.0:0    LISTENING    38296
      for (const line of out.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line)) continue
        const m = line.match(new RegExp(`[:.]${port}\\s`))
        if (!m) continue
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
    console.log(`[upscale] 已回收端口 ${port} 上的残留进程：${pids.join(', ')}`)
    // 给 OS 一点时间真正释放端口
    await new Promise((resolve) => setTimeout(resolve, 1200))
    return pids.length
  } catch {
    return 0
  }
}


/**
 * 按端口号找到监听者并整树杀掉。
 *
 * 为什么需要：Node 进程重启后旧 Python 子进程会变孤儿，`shutdown*()` 拿不到句柄就杀不掉。
 * 所以这里提供一条**不依赖句柄**的兜底路径：直接从端口反查 PID 再 kill。
 * 仅用于我们自己占用的本机服务端口（HAT 3232 / OSEDiff 3233 / AdcSR 3234）。
 */
async function killPortHolder(port) {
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
      // 形如：  TCP    127.0.0.1:3234    0.0.0.0:0    LISTENING    38296
      for (const line of out.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line)) continue
        const m = line.match(new RegExp(`[:.]${port}\\s`))
        if (!m) continue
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
    console.log(`[upscale] 已回收端口 ${port} 上的残留进程：${pids.join(', ')}`)
    // 给 OS 一点时间真正释放端口
    await new Promise((resolve) => setTimeout(resolve, 1200))
    return pids.length
  } catch {
    return 0
  }
}

// HAT 子进程句柄 + 进行中的启动 Promise（并发请求复用它，避免重复拉起）
let hatChild = null
let hatStarting = null
let hatIdleTimer = null
/**
 * 正在飞的 HAT 任务数。有任务时**不排闲置关闭计时器**，
 * 否则长任务（大尺寸/多轮）会被自己的回收逻辑半路 taskkill 掉 —— 与 server/comfy.js 同一套防护。
 */
let hatActiveRuns = 0

/**
 * 确保 HAT 服务在跑：已健康直接返回；否则拉起子进程并等它就绪。
 * 做法与 server/index.js 托管 mcp-bridge 完全一致（先探活 → 没起才拉 → 子进程日志转发）。
 * 幂等：并发调用只会拉起一个进程。
 */
async function ensureHatService() {
  if (process.env.DISABLE_HAT_AUTOSTART === '1') {
    throw new Error('HAT 自动启动已用 DISABLE_HAT_AUTOSTART=1 关闭。请手动双击 tools\\hat\\start-hat-server.cmd，或把超分模型换回 Real-ESRGAN。')
  }
  if (await probeHatService()) {
    touchHatActivity()
    return { started: false, alreadyRunning: true }
  }
  if (hatStarting) return hatStarting

  hatStarting = (async () => {
    if (!fs.existsSync(HAT_ENTRY)) {
      throw new Error(`未找到 HAT 服务脚本：${HAT_ENTRY}。HAT 是可选的额外组件，不装也不影响 Real-ESRGAN 超分。`)
    }
    if (!fs.existsSync(HAT_PYTHON)) {
      throw new Error(`未找到 HAT 的 Python 环境：${HAT_PYTHON}。请参考 超分方案调研-2026-09.md 安装，或把超分模型换回 Real-ESRGAN（零依赖）。`)
    }
    // 端口被占但服务不健康 → 有残留实例，别再拉一个（否则必然 EADDRINUSE）
    const hatPort = Number(new URL(HAT_SERVICE_URL).port || 80)
    if (await portInUse(hatPort)) {
      // 走到这里说明：端口被占 + 探活失败。若我们手上没有子进程句柄，
      // 那就是上一轮 Node 留下的孤儿 —— 直接按端口回收，别让用户去手动杀。
      if (!hatChild) {
        await killPortHolder(hatPort)
        if (await portInUse(hatPort)) {
          throw new Error(`端口 ${hatPort} 仍被占用且 HAT 服务没有响应，请手动结束该进程后重试。`)
        }
      } else {
        throw new Error(`端口 ${hatPort} 被占用但 HAT 服务没有响应，可能有残留进程。请结束它后重试，或重启画布服务。`)
      }
    }

    try {
      hatChild = spawn(HAT_PYTHON, [HAT_ENTRY], {
        cwd: HAT_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, HAT_PORT: String(hatPort), PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      })
      hatChild.stdout.on('data', (d) => process.stdout.write(`[hat] ${d}`))
      hatChild.stderr.on('data', (d) => process.stderr.write(`[hat] ${d}`))
      hatChild.on('error', (err) => console.error('[hat] 子进程启动失败:', err.message))
      hatChild.on('exit', (code) => {
        console.log(`[hat] 子进程已退出 (code=${code})`)
        hatChild = null
      })
      console.log(`[hat] 已自动拉起 HAT 超分服务（127.0.0.1:${hatPort}），首次加载模型需数秒…`)
    } catch (err) {
      throw new Error(`拉起 HAT 服务失败：${err.message}`)
    }

    // 等它就绪：torch 冷启动 + CUDA 上下文约 5–15s
    const deadline = Date.now() + HAT_START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await probeHatService()) {
        touchHatActivity()
        return { started: true, alreadyRunning: false }
      }
      await new Promise((resolve) => setTimeout(resolve, 700))
    }
    throw new Error(`HAT 服务启动超时（${Math.round(HAT_START_TIMEOUT_MS / 1000)}s）。请查看服务窗口里 [hat] 开头的日志。`)
  })()

  try {
    return await hatStarting
  } finally {
    hatStarting = null
  }
}

/** 服务退出 / 闲置时收掉 HAT 子进程（与 shutdownBridge 同思路）。 */
function shutdownHat() {
  if (hatIdleTimer) { clearTimeout(hatIdleTimer); hatIdleTimer = null }
  const child = hatChild
  hatChild = null
  if (!child || child.killed || !child.pid) return
  try {
    if (process.platform === 'win32') {
      // ⚠️ Windows 上 venv 的 python.exe 是个「重定向器」，会再起一个真正的解释器当子进程。
      // 直接 kill() 只杀掉重定向器，真进程会变成孤儿继续占着 3232 —— 必须整棵树杀。
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
    } else {
      child.kill()
    }
  } catch { /* ignore */ }
}

/**
 * 记一次「HAT 被使用」，并把闲置关闭的倒计时重置。
 * 只对**我们自己拉起的**服务生效（用户手动双击启动的不会被我们关掉）。
 * HAT_IDLE_TIMEOUT_MS=0 时完全不自动关闭。
 *
 * ⚠️ 有任务正在跑时**不排关闭计时器** —— 否则长任务会被自己掐死。
 * 任务结束时会再调一次本函数（见 callHatService 的 finally），那时才开始算闲置。
 */
function touchHatActivity() {
  if (hatIdleTimer) { clearTimeout(hatIdleTimer); hatIdleTimer = null }
  if (!(HAT_IDLE_TIMEOUT_MS > 0) || !hatChild) return
  if (hatActiveRuns > 0) return
  hatIdleTimer = setTimeout(() => {
    hatIdleTimer = null
    if (!hatChild) return
    // 双保险：计时器排队期间又来了新任务
    if (hatActiveRuns > 0) { touchHatActivity(); return }
    console.log(`[hat] 闲置 ${Math.round(HAT_IDLE_TIMEOUT_MS / 1000)}s，自动关闭超分服务（下次使用会自动拉起）`)
    shutdownHat()
  }, HAT_IDLE_TIMEOUT_MS)
  // 别让这个定时器吊住进程退出
  if (typeof hatIdleTimer.unref === 'function') hatIdleTimer.unref()
}

/**
 * 调用本机 HAT 常驻服务。返回与本地 ncnn 分支一致的 { output, width, height }。
 * Python 侧内部已做 GPU 串行化，这里不再排队。
 */
async function callHatService(modelKey, image, target) {
  // 标记「有任务在飞」：期间 touchHatActivity 不会排闲置关闭计时器（否则长任务会被半路掐死）
  hatActiveRuns += 1
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HAT_TIMEOUT_MS)
  try {
    const resp = await fetch(`${HAT_SERVICE_URL}/upscale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, model: HAT_MODEL_MAP[modelKey], targetLongEdge: target }),
      signal: controller.signal,
    })
    const payload = await resp.json().catch(() => null)
    if (!resp.ok || !payload) {
      throw new Error((payload && payload.error && payload.error.message) || `HAT 服务返回 HTTP ${resp.status}`)
    }
    const b64 = payload.data && payload.data[0] && payload.data[0].b64_json
    if (!b64) throw new Error('HAT 服务没有返回图片数据')
    return { output: Buffer.from(b64, 'base64'), width: payload.width, height: payload.height }
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`HAT 服务超时（超过 ${Math.round(HAT_TIMEOUT_MS / 60000)} 分钟）`)
    }
    const text = String((error && error.message) || error)
    if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(text)) {
      throw new Error(
        `连不上 HAT 超分服务（${HAT_SERVICE_URL}），自动拉起也没成功。`
        + '请查看服务窗口里 [hat] 开头的日志，或手动双击 tools\\hat\\start-hat-server.cmd。'
        + '不想用 HAT 就把超分模型换回 Real-ESRGAN（零依赖，无需额外进程）。',
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
    // 无论成败，任务结束后才开始算「闲置」（成功/失败都算一次使用）
    hatActiveRuns -= 1
    touchHatActivity()
  }
}

// ── AdcSR 子进程管理（与 HAT/OSEDiff 完全同构）──
let adcsrChild = null
let adcsrStarting = null
let adcsrIdleTimer = null
/** 正在飞的 AdcSR 任务数（含义同 hatActiveRuns）。 */
let adcsrActiveRuns = 0

/** 确保 AdcSR 服务在跑。幂等。 */
async function ensureAdcsrService() {
  if (process.env.DISABLE_ADCSR_AUTOSTART === '1') {
    throw new Error('AdcSR 自动启动已用 DISABLE_ADCSR_AUTOSTART=1 关闭。')
  }
  if (await probeAdcsrService()) {
    touchAdcsrActivity()
    return { started: false, alreadyRunning: true }
  }
  if (adcsrStarting) return adcsrStarting
  adcsrStarting = (async () => {
    if (!fs.existsSync(ADCSR_ENTRY)) throw new Error(`未找到 AdcSR 服务脚本：${ADCSR_ENTRY}`)
    if (!fs.existsSync(ADCSR_PYTHON)) throw new Error(`未找到 AdcSR Python 环境：${ADCSR_PYTHON}`)
    const port = Number(new URL(ADCSR_SERVICE_URL).port || 80)
    if (await portInUse(port)) {
      if (!adcsrChild) {
        await killPortHolder(port)
        if (await portInUse(port)) {
          throw new Error(`端口 ${port} 仍被占用且 AdcSR 服务没有响应，请手动结束该进程后重试。`)
        }
      } else {
        throw new Error(`端口 ${port} 被占用但 AdcSR 服务没有响应，可能有残留进程。请结束它后重试，或重启画布服务。`)
      }
    }
    // 日志文件：data/logs/adcsr-<日期>.log，每次启动追加
    const logDir = require('./dataDir.js').dataPath('logs')
    try { fs.mkdirSync(logDir, { recursive: true }) } catch {}
    const logFile = path.join(logDir, `adcsr-${new Date().toISOString().slice(0, 10)}.log`)
    let logStream
    try { logStream = fs.createWriteStream(logFile, { flags: 'a' }) } catch {}
    try {
      adcsrChild = spawn(ADCSR_PYTHON, [ADCSR_ENTRY], {
        cwd: ADCSR_DIR, stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ADCSR_PORT: String(port), PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      })
      adcsrChild.stdout.on('data', (d) => {
        process.stdout.write(`[adcsr] ${d}`)
        if (logStream) logStream.write(d)
      })
      adcsrChild.stderr.on('data', (d) => {
        process.stderr.write(`[adcsr] ${d}`)
        if (logStream) logStream.write(d)
      })
      adcsrChild.on('error', (err) => {
        console.error('[adcsr] 子进程启动失败:', err.message)
        if (logStream) { logStream.write(`[adcsr] 子进程启动失败: ${err.message}\n`); logStream.end() }
      })
      adcsrChild.on('exit', (code) => {
        console.log(`[adcsr] 子进程已退出 (code=${code})`)
        if (logStream) { logStream.write(`[adcsr] 子进程已退出 (code=${code})\n`); logStream.end() }
        adcsrChild = null
      })
      console.log(`[adcsr] 已自动拉起 AdcSR 服务（127.0.0.1:${port}），首次加载 ~7s…`)
      if (logStream) logStream.write(`[adcsr] ${new Date().toISOString()} 启动，端口 ${port}\n`)
    } catch (err) {
      if (logStream) logStream.end()
      throw new Error(`拉起 AdcSR 服务失败：${err.message}`)
    }
    const deadline = Date.now() + ADCSR_START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await probeAdcsrService()) { touchAdcsrActivity(); return { started: true, alreadyRunning: false } }
      await new Promise((resolve) => setTimeout(resolve, 700))
    }
    throw new Error(`AdcSR 服务启动超时（${Math.round(ADCSR_START_TIMEOUT_MS / 1000)}s）。请查看 [adcsr] 日志。`)
  })()
  try { return await adcsrStarting } finally { adcsrStarting = null }
}

/** 收掉 AdcSR 子进程。 */
function shutdownAdcsr() {
  if (adcsrIdleTimer) { clearTimeout(adcsrIdleTimer); adcsrIdleTimer = null }
  const child = adcsrChild; adcsrChild = null
  if (!child || child.killed || !child.pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
    } else { child.kill() }
  } catch { /* ignore */ }
}

function touchAdcsrActivity() {
  if (adcsrIdleTimer) { clearTimeout(adcsrIdleTimer); adcsrIdleTimer = null }
  if (!(ADCSR_IDLE_TIMEOUT_MS > 0) || !adcsrChild) return
  // 有任务在飞时不排关闭计时器（否则长任务会被自己半路掐死）
  if (adcsrActiveRuns > 0) return
  adcsrIdleTimer = setTimeout(() => {
    adcsrIdleTimer = null
    if (!adcsrChild) return
    if (adcsrActiveRuns > 0) { touchAdcsrActivity(); return }
    console.log(`[adcsr] 闲置 ${Math.round(ADCSR_IDLE_TIMEOUT_MS / 1000)}s，自动关闭超分服务`)
    shutdownAdcsr()
  }, ADCSR_IDLE_TIMEOUT_MS)
  if (typeof adcsrIdleTimer.unref === 'function') adcsrIdleTimer.unref()
}

/** 调用本机 AdcSR 常驻服务。 */
async function callAdcsrService(modelKey, image, target) {
  // 标记「有任务在飞」：期间 touchAdcsrActivity 不排闲置关闭计时器
  adcsrActiveRuns += 1
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ADCSR_TIMEOUT_MS)
  try {
    const resp = await fetch(`${ADCSR_SERVICE_URL}/upscale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, model: ADCSR_MODEL_MAP[modelKey], targetLongEdge: target }),
      signal: controller.signal,
    })
    const payload = await resp.json().catch(() => null)
    if (!resp.ok || !payload) {
      throw new Error((payload && payload.error && payload.error.message) || `AdcSR 服务返回 HTTP ${resp.status}`)
    }
    const b64 = payload.data && payload.data[0] && payload.data[0].b64_json
    if (!b64) throw new Error('AdcSR 服务没有返回图片数据')
    return { output: Buffer.from(b64, 'base64'), width: payload.width, height: payload.height }
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error(`AdcSR 服务超时（超过 ${Math.round(ADCSR_TIMEOUT_MS / 60000)} 分钟）`)
    const text = String((error && error.message) || error)
    if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(text)) {
      throw new Error(
        `连不上 AdcSR 超分服务（${ADCSR_SERVICE_URL}）。请查看 [adcsr] 日志。`
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
    // 无论成败，任务结束后才开始算「闲置」
    adcsrActiveRuns -= 1
    touchAdcsrActivity()
  }
}

// ── OSEDiff 子进程管理（与 HAT 完全同构：按需拉起 + 闲置自动关闭）──
let osediffChild = null
let osediffStarting = null
let osediffIdleTimer = null
/** 正在飞的 OSEDiff 任务数（含义同 hatActiveRuns）。 */
let osediffActiveRuns = 0

/** 确保 OSEDiff 服务在跑。幂等，并发只拉起一个进程。 */
async function ensureOSEDiffService() {
  if (process.env.DISABLE_OSEDIFF_AUTOSTART === '1') {
    throw new Error('OSEDiff 自动启动已用 DISABLE_OSEDIFF_AUTOSTART=1 关闭。请把超分模型换回 HAT 或 Real-ESRGAN。')
  }
  if (await probeOSEDiffService()) {
    touchOSEDiffActivity()
    return { started: false, alreadyRunning: true }
  }
  if (osediffStarting) return osediffStarting

  osediffStarting = (async () => {
    if (!fs.existsSync(OSEDIFF_ENTRY)) {
      throw new Error(`未找到 OSEDiff 服务脚本：${OSEDIFF_ENTRY}。它是可选组件，不装不影响 HAT / Real-ESRGAN。`)
    }
    if (!fs.existsSync(OSEDIFF_PYTHON)) {
      throw new Error(`未找到 OSEDiff 的 Python 环境：${OSEDIFF_PYTHON}。请参考 超分方案调研-2026-09.md 安装。`)
    }
    const port = Number(new URL(OSEDIFF_SERVICE_URL).port || 80)
    if (await portInUse(port)) {
      if (!osediffChild) {
        await killPortHolder(port)
        if (await portInUse(port)) {
          throw new Error(`端口 ${port} 仍被占用且 OSEDiff 服务没有响应，请手动结束该进程后重试。`)
        }
      } else {
        throw new Error(`端口 ${port} 被占用但 OSEDiff 服务没有响应，可能有残留进程。请结束它后重试，或重启画布服务。`)
      }
    }
    try {
      osediffChild = spawn(OSEDIFF_PYTHON, [OSEDIFF_ENTRY], {
        cwd: OSEDIFF_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, OSEDIFF_PORT: String(port), PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      })
      osediffChild.stdout.on('data', (d) => process.stdout.write(`[osediff] ${d}`))
      osediffChild.stderr.on('data', (d) => process.stderr.write(`[osediff] ${d}`))
      osediffChild.on('error', (err) => console.error('[osediff] 子进程启动失败:', err.message))
      osediffChild.on('exit', (code) => {
        console.log(`[osediff] 子进程已退出 (code=${code})`)
        osediffChild = null
      })
      console.log(`[osediff] 已自动拉起 OSEDiff 服务（127.0.0.1:${port}），首次加载 SD2.1 约需 30–60s…`)
    } catch (err) {
      throw new Error(`拉起 OSEDiff 服务失败：${err.message}`)
    }

    const deadline = Date.now() + OSEDIFF_START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await probeOSEDiffService()) {
        touchOSEDiffActivity()
        return { started: true, alreadyRunning: false }
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    throw new Error(`OSEDiff 服务启动超时（${Math.round(OSEDIFF_START_TIMEOUT_MS / 1000)}s）。请查看 [osediff] 日志。`)
  })()

  try {
    return await osediffStarting
  } finally {
    osediffStarting = null
  }
}

/** 服务退出 / 闲置时收掉 OSEDiff 子进程。 */
function shutdownOSEDiff() {
  if (osediffIdleTimer) { clearTimeout(osediffIdleTimer); osediffIdleTimer = null }
  const child = osediffChild
  osediffChild = null
  if (!child || child.killed || !child.pid) return
  try {
    if (process.platform === 'win32') {
      // 同 HAT：venv 的 python.exe 是重定向器，必须整棵树杀
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
    } else {
      child.kill()
    }
  } catch { /* ignore */ }
}

/** 记一次使用并重置闲置倒计时（只对我们自己拉起的实例生效）。 */
function touchOSEDiffActivity() {
  if (osediffIdleTimer) { clearTimeout(osediffIdleTimer); osediffIdleTimer = null }
  if (!(OSEDIFF_IDLE_TIMEOUT_MS > 0) || !osediffChild) return
  // 有任务在飞时不排关闭计时器（否则长任务会被自己半路掐死）
  if (osediffActiveRuns > 0) return
  osediffIdleTimer = setTimeout(() => {
    osediffIdleTimer = null
    if (!osediffChild) return
    if (osediffActiveRuns > 0) { touchOSEDiffActivity(); return }
    console.log(`[osediff] 闲置 ${Math.round(OSEDIFF_IDLE_TIMEOUT_MS / 1000)}s，自动关闭超分服务（下次使用会自动拉起）`)
    shutdownOSEDiff()
  }, OSEDIFF_IDLE_TIMEOUT_MS)
  if (typeof osediffIdleTimer.unref === 'function') osediffIdleTimer.unref()
}

/** 调用本机 OSEDiff 常驻服务。 */
async function callOSEDiffService(modelKey, image, target) {
  // 标记「有任务在飞」：期间 touchOSEDiffActivity 不排闲置关闭计时器
  osediffActiveRuns += 1
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), OSEDIFF_TIMEOUT_MS)
  try {
    const resp = await fetch(`${OSEDIFF_SERVICE_URL}/upscale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, model: OSEDIFF_MODEL_MAP[modelKey], targetLongEdge: target }),
      signal: controller.signal,
    })
    const payload = await resp.json().catch(() => null)
    if (!resp.ok || !payload) {
      throw new Error((payload && payload.error && payload.error.message) || `OSEDiff 服务返回 HTTP ${resp.status}`)
    }
    const b64 = payload.data && payload.data[0] && payload.data[0].b64_json
    if (!b64) throw new Error('OSEDiff 服务没有返回图片数据')
    return { output: Buffer.from(b64, 'base64'), width: payload.width, height: payload.height }
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`OSEDiff 服务超时（超过 ${Math.round(OSEDIFF_TIMEOUT_MS / 60000)} 分钟）`)
    }
    const text = String((error && error.message) || error)
    if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(text)) {
      throw new Error(
        `连不上 OSEDiff 超分服务（${OSEDIFF_SERVICE_URL}），自动拉起也没成功。`
        + '请查看 [osediff] 开头的日志。不想用就把超分模型换回 HAT（保真型，不改动文字）。',
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
    // 无论成败，任务结束后才开始算「闲置」
    osediffActiveRuns -= 1
    touchOSEDiffActivity()
  }
}

router.get('/api/v1/images/upscale/models', async (_req, res) => {
  const [hat, osediff, adcsr, comfyInfo] = await Promise.all([probeHatService(), probeOSEDiffService(), probeAdcsrService(), comfy.probeComfyService()])
  res.json({
    object: 'list',
    data: [
      ...Object.entries(MODEL_MAP).map(([id, model]) => ({ id, model, backend: 'ncnn', max_long_edge: MAX_LONG_EDGE })),
      ...Object.entries(HAT_MODEL_MAP).map(([id, model]) => ({ id, model, backend: 'hat', max_long_edge: MAX_LONG_EDGE })),
      ...Object.entries(OSEDIFF_MODEL_MAP).map(([id, model]) => ({ id, model, backend: 'osediff', max_long_edge: MAX_LONG_EDGE })),
      ...Object.entries(ADCSR_MODEL_MAP).map(([id, model]) => ({ id, model, backend: 'adcsr', max_long_edge: MAX_LONG_EDGE })),
      ...Object.entries(comfy.COMFY_MODEL_MAP).map(([id, model]) => ({ id, model, backend: 'comfy', max_long_edge: comfy.COMFY_MAX_LONG_EDGE })),
    ],
    available: fs.existsSync(EXE),
    tool_dir: TOOL_DIR,
    hat: {
      available: Boolean(hat),
      service_url: HAT_SERVICE_URL,
      gpu: hat ? hat.gpu : null,
      tile: hat ? hat.tile : null,
      // 自动托管状态：装了 + 没被关掉 → 前端可以放心让用户直接选 HAT
      installed: fs.existsSync(HAT_PYTHON) && fs.existsSync(HAT_ENTRY),
      autostart: process.env.DISABLE_HAT_AUTOSTART !== '1',
      // 闲置多久自动关闭（0 = 常驻不关）
      idle_timeout_ms: HAT_IDLE_TIMEOUT_MS,
    },
    osediff: {
      available: Boolean(osediff),
      service_url: OSEDIFF_SERVICE_URL,
      gpu: osediff ? osediff.gpu : null,
      installed: fs.existsSync(OSEDIFF_PYTHON) && fs.existsSync(OSEDIFF_ENTRY),
      autostart: process.env.DISABLE_OSEDIFF_AUTOSTART !== '1',
      idle_timeout_ms: OSEDIFF_IDLE_TIMEOUT_MS,
      // 前端用来提示用户：生成式会改坏文字/logo
      note: '生成式超分：皮肤/发丝质感更好，但会把文字与 logo 改坏',
    },
    adcsr: {
      available: Boolean(adcsr),
      service_url: ADCSR_SERVICE_URL,
      gpu: adcsr ? adcsr.gpu : null,
      installed: fs.existsSync(ADCSR_PYTHON) && fs.existsSync(ADCSR_ENTRY),
      autostart: process.env.DISABLE_ADCSR_AUTOSTART !== '1',
      idle_timeout_ms: ADCSR_IDLE_TIMEOUT_MS,
      note: 'OSEDiff 蒸馏：皮肤质感好+文字干净兼得',
    },
    comfy: {
      available: Boolean(comfyInfo),
      service_url: comfy.SERVER_URL,
      version: comfyInfo ? comfyInfo.version : null,
      // ComfyUI 是外部应用：installed 指"能自动拉起"（核心目录 + venv 都找得到）
      installed: comfy.comfyInstalled(),
      autostart: process.env.DISABLE_COMFY_AUTOSTART !== '1',
      idle_timeout_ms: Number(process.env.COMFY_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0,
      note: '两段式重建：SeedVR2 保真还原 + Flux2-Klein 扩散精修，细节最多但会改文字/logo；冷启动约 25~30 秒',
    },
  })
})

// 供前端在用户「选中 HAT / OSEDiff 模型」时预热：幂等，已就绪会立刻返回。
// body.model 不传（或 'hat'）走 HAT；传 'osediff' 走 OSEDiff。
router.post('/api/v1/images/upscale/ensure', async (req, res) => {
  const wantedModel = String(((req.body || {}).model) || '').trim().toLowerCase()
  const wantOSEDiff = wantedModel === 'osediff'
  try {
    // 超分 V3：ComfyUI 冷启动 25~30 秒，比 HAT 慢一个量级，「选中即预热」对它尤其重要
    if (comfy.isComfyModelKey(wantedModel)) {
      const info = await comfy.ensureComfyService()
      const svc = await comfy.probeComfyService()
      console.log(`[upscale] 超分 V3（ComfyUI）就绪（${info.alreadyRunning ? '已在运行' : '本次拉起'}）`)
      return res.json({ ok: true, ...info, comfy: svc ? { version: svc.version } : null })
    }
    if (wantOSEDiff) {
      const info = await ensureOSEDiffService()
      const svc = await probeOSEDiffService()
      console.log(`[upscale] OSEDiff 就绪（${info.alreadyRunning ? '已在运行' : '本次拉起'}）`)
      return res.json({ ok: true, ...info, osediff: svc ? { gpu: svc.gpu } : null })
    }
    if (String(((req.body || {}).model) || '').trim().toLowerCase() === 'adcsr') {
      const info = await ensureAdcsrService()
      const svc = await probeAdcsrService()
      console.log(`[upscale] AdcSR 就绪（${info.alreadyRunning ? '已在运行' : '本次拉起'}）`)
      return res.json({ ok: true, ...info, adcsr: svc ? { gpu: svc.gpu } : null })
    }
    const info = await ensureHatService()
    const hat = await probeHatService()
    console.log(`[upscale] HAT 就绪（${info.alreadyRunning ? '已在运行' : '本次拉起'}）`)
    return res.json({ ok: true, ...info, hat: hat ? { gpu: hat.gpu, tile: hat.tile } : null })
  } catch (error) {
    console.error(`[upscale] ${wantOSEDiff ? 'OSEDiff' : 'HAT'} 拉起失败：${error && error.message ? error.message : error}`)
    sendError(res, error)
  }
})


// 超分权限闸（2026-12-25 解耦 localEngine）：对外版可关 localEngine（禁本地生图/视频）而单独开放超分。
function guardLocalEngineUpscale(req, res) {
  const user = req.auth && req.auth.user
  if (!user || !require('./credits.js').allows(user, 'upscale')) {
    res.status(403).json({ error: { message: '当前账号无图片超分权限' } })
    return false
  }
  return true
}
function prechargeUpscale(user) {
  const credits = require('./credits')
  const priceRules = require('./priceRules')
  if (user && !credits.allows(user, 'upscale')) {
    const err = new Error('当前账号无图片超分权限')
    err.status = 403
    throw err
  }
  const userId = user && user.id
  if (!credits.enabled() || !userId) return null
  const price = priceRules.resolveToolPrice('upscale')
  if (!price || price.points <= 0) return null
  return credits.chargeOrReject(userId, price.points, { reason: 'upscale', model: '图片超分' })
}

router.post('/api/v1/images/upscale', async (req, res) => {
  if (!guardLocalEngineUpscale(req, res)) return
  // 同步入口。经隧道时它现在能靠心跳活下来（20 秒后每 15 秒一个空格续命），
  // 但超过 100s 的同步 HTTP 依然会占住浏览器一条请求 —— 前端改用下面的 /async + 轮询
  // 才能同时解决「刷新页面丢任务」，那是下一步的事。
  const body = req.body || {}
  const user = req.auth && req.auth.user
  const userId = user && user.id
  let charge = null
  try {
    charge = prechargeUpscale(user)
  } catch (err) {
    return sendError(res, err, err.status || 402)
  }
  const stopHeartbeat = startHeartbeat(res)
  // 使用统计（2026-11-14）：本地 GPU 工具也记（用户拍板），成败都记。
  const statStartedAt = Date.now()
  try {
    const result = await runUpscale(body, user)
    if (charge) { try { require('./credits').settleCharge(charge.ledgerId) } catch { /* 结算异常不影响交付 */ } }
    usageStats.record({
      userId, kind: 'upscale',
      model: String(body.model || ''), channel: 'local', outcome: 'done',
      quantity: 1, durationMs: Date.now() - statStartedAt,
    })
    sendJson(res, stopHeartbeat, result)
  } catch (error) {
    if (charge) { try { require('./credits').refundCharge(charge.ledgerId) } catch { /* 退款兜底 */ } }
    usageStats.record({
      userId, kind: 'upscale',
      model: String(body.model || ''), channel: 'local', outcome: 'error',
      quantity: 1, durationMs: Date.now() - statStartedAt,
    })
    sendError(res, error, error && error.status ? error.status : 502)
  }
})

// ── 异步任务：解决「走 Cloudflare 隧道时长任务被 524」──────────────────────────
// POST /async 毫秒级返回 taskId（GPU 活在后台跑），前端轮询 GET /jobs/:id 取结果。
// 任务表在内存里，服务重启即失效 —— 与视频任务的既有取舍一致。
const upscaleJobs = new Map()
const UPSCALE_JOB_TTL_MS = 10 * 60 * 1000

function startUpscaleJob(body, user, charge) {
  const id = `srjob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const statStartedAt = Date.now()
  upscaleJobs.set(id, { status: 'running', ownerId: user && user.id || null, createdAt: Date.now() })
  // 顺手清掉已取走/过期的任务，防 Map 无限增长（结果含大 base64，不能常驻内存）
  for (const [key, job] of upscaleJobs) {
    if (job.status !== 'running' && Date.now() - job.createdAt > UPSCALE_JOB_TTL_MS) upscaleJobs.delete(key)
  }
  void runUpscale(body, user)
    .then(async (result) => {
      if (charge) { try { require('./credits').settleCharge(charge.ledgerId) } catch { /* 结算异常不影响交付 */ } }
      // 画布页请求（带 persistCanvasId）由服务端直接落盘，任务表里只留引用、不留大 base64。
      // 一张 6K 超分的 base64 有 25MB+，挂着不放会在连跑几张时把内存顶起来。
      const stored = user && body.persistCanvasId ? await persistUpscaleResult(result, body, user) : result
      upscaleJobs.set(id, { status: 'done', ownerId: user && user.id || null, createdAt: Date.now(), result: stored })
      usageStats.record({
        userId: user && user.id, kind: 'upscale', model: String(body.model || ''), channel: 'local',
        outcome: 'done', quantity: 1, durationMs: Date.now() - statStartedAt,
      })
      console.log(`[upscale] 异步任务 ${id} 完成 ${result.width}x${result.height}，${stored === result ? '等前端来取字节' : '已由服务端代存'}`)
    })
    .catch((error) => {
      if (charge) { try { require('./credits').refundCharge(charge.ledgerId) } catch { /* 退款兜底 */ } }
      const message = error && error.message ? error.message : String(error)
      console.error(`[upscale] 异步任务 ${id} 失败：${message}`)
      const statusCode = error && error.status ? error.status : 500
      upscaleJobs.set(id, { status: 'error', ownerId: user && user.id || null, createdAt: Date.now(), error: message, statusCode })
      usageStats.record({
        userId: user && user.id, kind: 'upscale', model: String(body.model || ''), channel: 'local',
        outcome: 'error', quantity: 1, durationMs: Date.now() - statStartedAt,
      })
    })
  return id
}

/**
 * 把超分产物直接落到本机服务端（fs_nodes + data/blobs），响应里只回引用。
 *
 * 为什么必须做：超分产物过去要浏览器 PUT 回传，而隧道上行实测只有 25–37KB/s —— 一张
 * 10–20MB 的 6K 图传不上就只能怪运气，代码还把那个失败**静默 catch** 退回本机地址，
 * 于是画布上留下「卡片在、图空白」的空引用（2026-09 全站 21 处，服务端从未收到过那些字节）。
 * 落盘失败不阻断交付：原样退回 b64_json，前端走老的回传路径。
 */
async function persistUpscaleResult(result, body, user) {
  const b64 = result && result.data && result.data[0] && result.data[0].b64_json
  if (!b64) return result
  const persisted = await persistGeneratedImage({
    user,
    buffer: Buffer.from(b64, 'base64'),
    mime: 'image/png',
    prompt: body.prompt,
    canvasProjectId: body.persistCanvasId,
  })
  if (!persisted) return result
  return {
    ...result,
    data: [{ serverPersisted: true, nodeId: persisted.nodeId, url: persisted.url, width: persisted.width, height: persisted.height, bytes: persisted.bytes, mime: persisted.mime }],
  }
}

router.post('/api/v1/images/upscale/async', (req, res) => {
  if (!guardLocalEngineUpscale(req, res)) return
  const body = req.body || {}
  if (!body.image) return sendError(res, '缺少待处理的图片', 400)
  const user = req.auth && req.auth.user
  let charge = null
  try {
    charge = prechargeUpscale(user)
  } catch (err) {
    return sendError(res, err, err.status || 402)
  }
  const taskId = startUpscaleJob(body, user, charge)
  // 这一步毫秒级完成，隧道场景不会再有 524；后续由前端轮询取结果
  res.json({ created: Math.floor(Date.now() / 1000), taskId, pollIntervalMs: 3000 })
})

router.get('/api/v1/images/upscale/jobs/:id', (req, res) => {
  const id = String(req.params.id || '')
  const job = upscaleJobs.get(id)
  const userId = req.auth && req.auth.user && req.auth.user.id
  if (!job || (job.ownerId && (!userId || job.ownerId !== userId))) return sendError(res, '任务不存在或已过期（服务可能重启过，请重新提交）', 404)
  if (job.status === 'running') return res.json({ created: Math.floor(Date.now() / 1000), status: 'running' })
  upscaleJobs.delete(id) // 取完即弃
  if (job.status === 'error') return sendError(res, job.error, job.statusCode || 500)
  res.json({ status: 'done', ...job.result })
})

/**
 * 超分主流程（纯函数）：校验参数 → 分发到对应后端 → 返回结果对象；失败抛错，**不做 HTTP 回包**。
 * 同步路由与上面的异步任务共用本函数（拆出来就是为了支撑隧道场景的「提交 → 轮询」）。
 */
async function runUpscale(body, user) {
  const modelKey = String(body.model || 'x4plus').trim().toLowerCase()
  const isHat = Object.prototype.hasOwnProperty.call(HAT_MODEL_MAP, modelKey)
  const isOSEDiff = Object.prototype.hasOwnProperty.call(OSEDIFF_MODEL_MAP, modelKey)
  const isAdcsr = Object.prototype.hasOwnProperty.call(ADCSR_MODEL_MAP, modelKey)
  const isComfy = comfy.isComfyModelKey(modelKey)
  const isService = isHat || isOSEDiff || isAdcsr || isComfy
  const model = MODEL_MAP[modelKey]
  if (!isService && !model) {
    throw new Error(
      `不支持的超分模型「${modelKey}」，可选：${[...Object.keys(MODEL_MAP), ...Object.keys(HAT_MODEL_MAP), ...Object.keys(OSEDIFF_MODEL_MAP), ...Object.keys(ADCSR_MODEL_MAP), ...Object.keys(comfy.COMFY_MODEL_MAP)].join(' / ')}`,
    )
  }
  if (!body.image) throw new Error('缺少待处理的图片')
  // HAT / OSEDiff 走 Python 服务，不依赖本机 exe 与 sharp；只有 ncnn 分支才校验这两个。
  if (!isService) {
    if (!fs.existsSync(EXE)) {
      throw new Error(`未找到超分程序：${EXE}。请把 realesrgan-ncnn-vulkan 放到该目录，或用 REALESRGAN_DIR 指定路径`)
    }
    if (!sharp) throw new Error('服务端缺少图像处理依赖 sharp，无法完成收尾缩放')
  }

  // 上限按后端而异：「超分 V3」走 ComfyUI 分块管线，可以突破 4K（前端可给到 8K）；其余后端维持 4096 不变。
  const maxLongEdge = isComfy ? comfy.COMFY_MAX_LONG_EDGE : MAX_LONG_EDGE
  const target = Math.min(maxLongEdge, Math.max(MIN_LONG_EDGE, Math.round(Number(body.targetLongEdge) || maxLongEdge)))
  // 记下「实际生效的目标长边」与前端原始请求值：排查"自定义尺寸没生效"时，第一眼就能看出是
  // 前端没传对、还是被上限夹掉了。（实测踩过：前端输入框每敲一键就夹取，导致传上来的值跟输入对不上）
  console.log(`[upscale] 请求 model=${modelKey} 生效目标长边=${target}（前端传 ${body.targetLongEdge}，本档上限 ${maxLongEdge}）`)

  if (isHat) {
    try {
      const imageValue = await toServiceImageValue(body.image, user)
      const result = await withGpuSlot('upscale:hat', async () => {
        try {
          // 没起就自动拉起（幂等），再转发
          await ensureHatService()
          return await callHatService(modelKey, imageValue, target)
        } finally {
          // 每次用完都把「闲置关闭」的倒计时重置（成功失败都算一次使用）
          touchHatActivity()
        }
      })
      console.log(`[upscale] HAT ${modelKey} ${result.width}x${result.height}`)
      return { created: Math.floor(Date.now() / 1000), data: [{ b64_json: result.output.toString('base64') }], model: modelKey, width: result.width, height: result.height }
    } catch (error) {
      console.error(`[upscale] HAT 失败：${error && error.message ? error.message : error}`)
      throw error
    }
  }

  if (isAdcsr) {
    try {
      const imageValue = await toServiceImageValue(body.image, user)
      const result = await withGpuSlot('upscale:adcsr', async () => {
        try {
          await ensureAdcsrService()
          return await callAdcsrService(modelKey, imageValue, target)
        } finally {
          touchAdcsrActivity()
        }
      })
      console.log(`[upscale] AdcSR ${modelKey} ${result.width}x${result.height}`)
      return { created: Math.floor(Date.now() / 1000), data: [{ b64_json: result.output.toString('base64') }], model: modelKey, width: result.width, height: result.height }
    } catch (error) {
      console.error(`[upscale] AdcSR 失败：${error && error.message ? error.message : error}`)
      throw error
    }
  }

  if (isOSEDiff) {
    try {
      const imageValue = await toServiceImageValue(body.image, user)
      const result = await withGpuSlot('upscale:osediff', async () => {
        try {
          // 没起就自动拉起（幂等），再转发
          await ensureOSEDiffService()
          return await callOSEDiffService(modelKey, imageValue, target)
        } finally {
          // 每次用完都把「闲置关闭」的倒计时重置（成功失败都算一次使用）
          touchOSEDiffActivity()
        }
      })
      console.log(`[upscale] OSEDiff ${modelKey} ${result.width}x${result.height}`)
      return { created: Math.floor(Date.now() / 1000), data: [{ b64_json: result.output.toString('base64') }], model: modelKey, width: result.width, height: result.height }
    } catch (error) {
      console.error(`[upscale] OSEDiff 失败：${error && error.message ? error.message : error}`)
      throw error
    }
  }

  if (isComfy) {
    // 超分 V3：走本地 ComfyUI。参数注入、上传、轮询、取图全在 server/comfy.js 里。
    // body.params 是前端参数区的可选覆盖（提示词/精修强度/输入归一米数/种子），缺省用模块内默认值。
    try {
      const result = await withGpuSlot('upscale:comfy', () => comfy.callComfyService(body.image, target, body.params))
      console.log(`[upscale] 超分V3 ${modelKey} ${result.width}x${result.height}`)
      return { created: Math.floor(Date.now() / 1000), data: [{ b64_json: result.output.toString('base64') }], model: modelKey, width: result.width, height: result.height }
    } catch (error) {
      console.error(`[upscale] 超分V3 失败：${error && error.message ? error.message : error}`)
      throw error
    }
  }

  const source = await decodeImage(body.image, user)
  const result = await withGpuSlot('upscale:ncnn', async () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-'))
      try {
        const inputPath = path.join(workDir, 'in.png')
        // 统一转成 PNG：保证 alpha 不丢，且给 exe 一个确定格式的输入。
        await sharp(source).png().toFile(inputPath)

        let current = inputPath
        let meta = await sharp(current).metadata()
        let longEdge = Math.max(meta.width || 0, meta.height || 0)
        const steps = []

        for (let round = 0; round < MAX_ROUNDS && longEdge < target; round += 1) {
          const outPath = path.join(workDir, `r${round}.png`)
          await runExe(current, outPath, model, 4)
          current = outPath
          meta = await sharp(current).metadata()
          longEdge = Math.max(meta.width || 0, meta.height || 0)
          steps.push(`${meta.width}x${meta.height}`)
        }

        // 收尾：把长边精确收到 target（模型只出 4 的整数倍，尺寸通常不刚好）。
        const scale = target / longEdge
        const width = Math.max(1, Math.round((meta.width || 1) * scale))
        const height = Math.max(1, Math.round((meta.height || 1) * scale))
        const output = await sharp(current)
          .resize({ width, height, fit: 'fill', kernel: 'lanczos3' })
          .png({ compressionLevel: 9 })
          .toBuffer()

        return { output, model, width, height, steps }
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* 临时目录残留不影响功能 */ }
      }
    })

  console.log(`[upscale] ${modelKey} ${result.width}x${result.height} 步进=${result.steps.join(' → ') || '无需放大'}`)
  return {
    created: Math.floor(Date.now() / 1000),
    data: [{ b64_json: result.output.toString('base64') }],
    model: modelKey,
    width: result.width,
    height: result.height,
  }
}

module.exports = {
  router,
  ensureHatService,
  shutdownHat,
  ensureOSEDiffService,
  shutdownOSEDiff,
  ensureAdcsrService,
  shutdownAdcsr,
  // ComfyUI 的生命周期由 server/comfy.js 自己管，这里只做转发，保持 index.js 的调用点统一
  ensureComfyService: comfy.ensureComfyService,
  shutdownComfy: comfy.shutdownComfy,
}
