'use strict'
// ComfyUI 接入层 —— **实例工厂**（不是单例）。
//
// 为什么必须是工厂
// --------------
// 本机同时跑着两个 ComfyUI 实例，用途、版本、venv、数据目录全不同：
//   1) 超分 V3    端口 8000，ComfyUI 0.34.0，用户自己那套 Desktop 安装（带 30+ 自定义节点、本地补丁）
//   2) 本地生图   端口 8001，ComfyUI 0.37.1，为 Qwen-Image 2.1 单独装的干净实例
// 两者共用的只有「探活 → 拉起无窗口实例 → 传图 → 提交 → 轮询 → 取图 → 闲置回收」这条链路；
// 但 `child` / `idleTimer` / `activeRuns` 这些**状态必须各自独立** —— 否则超分跑完 5 分钟后，
// 闲置回收会把正在出图的生图实例一起 taskkill 掉（这个坑原单例版已经踩过一次，见 activeRuns 注释）。
//
// 与原单例版的兼容性（重要）
// ------------------------
// `module.exports` 上**仍然直接挂着「超分实例」的全部成员**（SERVER_URL / PORT / TEMPLATE_PATH /
// COMFY_MODEL_MAP / COMFY_DEFAULTS / COMFY_MAX_LONG_EDGE / isComfyModelKey / comfyInstalled /
// probeComfyService / ensureComfyService / shutdownComfy / callComfyService / resolveComfyPaths），
// 所以 upscale.js 不需要任何改动。
//
// 原设计要点（保留）
// ----------------
// ComfyUI 是**用户自己的外部应用**，我们只是通过它的 HTTP API 驱动它：
//   1) 探活 GET /system_stats；没起 → 用 ComfyUI 自己的 venv 起一个**无窗口实例**
//      （`main.py --base-directory <数据目录> --port <端口> --disable-auto-launch`，
//        实测冷启动 25~30 秒，不弹 GUI、不开浏览器）；
//   2) 传图 POST /upload/image（multipart）；
//   3) 执行 注入参数后的「API 格式」工作流 POST /prompt；
//   4) 轮询 GET /history/{prompt_id}；
//   5) 取图 GET /view?filename=...&type=output；
//   6) 闲置 N 分钟 kill 掉释放显存（实测峰值占用 ~10GB，比 HAT 还狠，必须做）。
//
// ⚠️ 三个必须记住的坑（都是实测踩出来的）
// -------------------------------------
// 1. **本地探测必须绕开系统代理**。本机 Clash 会拦 localhost，curl 会拿到
//    502「upstream connect failed」，让人误判成「服务已就绪」。Node 的 fetch 默认不读
//    *_proxy 环境变量（这也是这里坚持用原生 fetch 而不是 axios 的原因），别改成带代理的客户端。
// 2. **绝不能杀「端口占用者」**。HAT 那条路径在「端口被占 + 探活失败」时会直接 taskkill
//    端口占用者——因为那必然是上一轮 Node 留下的孤儿。但 8000/8001 上待着的**可能是用户
//    自己开着的 ComfyUI**，杀错就等于毁掉用户正在跑的任务。这里只给宽限期重试，不主动杀。
// 3. **Windows 上 venv 的 python.exe 是个「重定向器」**，直接 kill 只杀得到它，真正的解释器
//    会变成孤儿继续占着端口 —— 必须 `taskkill /T /F` 整棵树。
//
// 环境变量（两个实例各自一套前缀）
// ------------------------------
//   超分实例：COMFY_SERVICE_URL / COMFY_PORT / COMFY_BASE_DIR / COMFY_DIR / COMFY_PYTHON
//   生图实例：COMFY_GEN_SERVICE_URL / COMFY_GEN_PORT / COMFY_GEN_BASE_DIR / COMFY_GEN_DIR / COMFY_GEN_PYTHON
//   通用：DISABLE_COMFY_AUTOSTART=1（关自动拉起）、COMFY_*_IDLE_TIMEOUT_MS（0=不自动关）

const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

/**
 * 所有实例拉起的子进程。
 * 进程退出时统一兜底回收 —— 不这么做的话，父进程先退出时子进程会变成孤儿：它的 stdout
 * 管道已经断了，之后再写日志会失败并可能直接死掉（实测踩到：留给下一个进程一个
 * 「探活通、跑一半就消失」的实例）。用 spawnSync 而不是 spawn：exit 阶段异步操作不保证能跑完。
 */
const spawnedChildren = new Set()

process.on('exit', () => {
  for (const child of spawnedChildren) {
    if (!child || child.killed || !child.pid) continue
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      } else {
        child.kill()
      }
    } catch { /* ignore */ }
  }
})

function firstExistingDir(candidates) {
  for (const dir of candidates) {
    if (dir && fs.existsSync(dir)) return dir
  }
  return null
}

/**
 * 创建一个 ComfyUI 实例句柄。
 * @param {object} cfg
 * @param {string} cfg.id                  实例标识（日志用，如 'upscale' / 'gen'）
 * @param {string} cfg.label               人类可读名（错误信息用，如 '超分 V3'）
 * @param {string} cfg.serviceUrl          服务地址（含端口），如 http://127.0.0.1:8000
 * @param {string} cfg.templatePath        API 格式工作流模板路径
 * @param {object} cfg.modelMap            模型 key 映射表
 * @param {object} cfg.defaults            参数默认值（必须与模板里的原始取值一致）
 * @param {number} cfg.maxLongEdge         该实例能接受的最大长边
 * @param {object} cfg.paths               { baseDirCandidates, coreDirCandidates, pythonCandidates }
 * @param {number} [cfg.timeoutMs]         单次任务超时
 * @param {number} [cfg.startTimeoutMs]    冷启动等待上限
 * @param {number} [cfg.idleTimeoutMs]     闲置自动关闭（0 = 不关）
 * @param {number} [cfg.portGraceMs]       「端口被占但探活失败」时的宽限期
 */
function createComfyInstance(cfg) {
  const {
    id = 'comfy',
    label = 'ComfyUI 任务',
    serviceUrl,
    templatePath,
    modelMap = {},
    defaults = {},
    maxLongEdge = 4096,
    paths = {},
    timeoutMs = 20 * 60 * 1000,
    startTimeoutMs = 180 * 1000,
    idleTimeoutMs = 5 * 60 * 1000,
    portGraceMs = 20 * 1000,
    extraModelPaths = null,
  } = cfg

  const SERVER_URL = String(serviceUrl || '').replace(/\/+$/, '')
  if (!SERVER_URL) throw new Error(`[comfy:${id}] 缺少 serviceUrl`)
  const PORT = Number(new URL(SERVER_URL).port || 80)
  const TEMPLATE_PATH = templatePath
  const COMFY_MODEL_MAP = modelMap
  const COMFY_DEFAULTS = defaults
  const COMFY_MAX_LONG_EDGE = maxLongEdge
  const COMFY_TIMEOUT_MS = timeoutMs
  const COMFY_START_TIMEOUT_MS = startTimeoutMs
  const COMFY_IDLE_TIMEOUT_MS = Math.max(0, idleTimeoutMs || 0)
  const COMFY_PORT_GRACE_MS = portGraceMs

  const isComfyModelKey = (key) => Object.prototype.hasOwnProperty.call(COMFY_MODEL_MAP, key)

  // ── 实例私有状态（这正是必须做成工厂的原因）──────────────────────
  let comfyChild = null
  let comfyStarting = null
  let comfyIdleTimer = null
  /**
   * 正在飞的任务数。
   * ⚠️ 存在的唯一理由是防止「闲置回收半路掐死长任务」：
   * 一次 8K 要十几分钟，而闲置超时是 5 分钟 —— 若不加这个计数，
   * 任务跑到第 5 分钟就会被自己的回收逻辑 taskkill 掉（实测踩到过，症状是进程凭空消失、端口没了）。
   */
  let comfyActiveRuns = 0

  // ── 定位这套 ComfyUI 安装 ───────────────────────────────────────
  // 不把用户机器的绝对路径写死进仓库：先看环境变量，再按常见位置嗅探。
  function resolveComfyPaths() {
    const home = process.env.USERPROFILE || os.homedir()
    const baseDir = firstExistingDir(paths.baseDirCandidates || [])
    const coreDir = firstExistingDir(paths.coreDirCandidates || [])
    const python = firstExistingDir(paths.pythonCandidates || [])
      || (baseDir
        ? (process.platform === 'win32'
          ? path.join(baseDir, '.venv', 'Scripts', 'python.exe')
          : path.join(baseDir, '.venv', 'bin', 'python'))
        : null)
    return { baseDir, coreDir, python, entry: coreDir ? path.join(coreDir, 'main.py') : null }
  }

  function comfyInstalled() {
    const { baseDir, coreDir, python, entry } = resolveComfyPaths()
    return Boolean(baseDir && coreDir && python && entry
      && fs.existsSync(entry) && fs.existsSync(python)
      && fs.existsSync(path.join(coreDir, 'comfy', 'cli_args.py')))
  }

  // ── 探活 ─────────────────────────────────────────────────────────

  /** 探测 ComfyUI 是否在线且**确实可服务**（超时 2.5s，不阻塞主流程）。 */
  async function probeComfyService() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2500)
    try {
      const resp = await fetch(`${SERVER_URL}/system_stats`, { signal: controller.signal })
      if (!resp.ok) return null
      const info = await resp.json()
      // 判定"真的起来了"：能报出版本号。启动中的实例这个字段还拿不到。
      if (!info || !info.system || !info.system.comfyui_version) return null
      return {
        version: info.system.comfyui_version,
        python: info.system.python_version,
        argv: info.system.argv,
      }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /** 裸 TCP 探测端口是否被占用（用于区分"没开"和"有东西在但没服务"）。 */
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

  // ── 生命周期 ─────────────────────────────────────────────────────

  /**
   * 确保这套 ComfyUI 在跑：已健康直接返回；否则拉起一个**无窗口实例**并等它就绪。
   * 幂等：并发调用只会拉起一个进程。
   */
  async function ensureComfyService() {
    if (await probeComfyService()) {
      touchComfyActivity()
      return { started: false, alreadyRunning: true }
    }
    if (process.env.DISABLE_COMFY_AUTOSTART === '1') {
      throw new Error('ComfyUI 自动启动已用 DISABLE_COMFY_AUTOSTART=1 关闭，请先手动启动 ComfyUI。')
    }
    if (comfyStarting) return comfyStarting

    comfyStarting = (async () => {
      const { baseDir, coreDir, python, entry } = resolveComfyPaths()
      if (!entry || !fs.existsSync(entry)) {
        throw new Error(
          `没找到 ComfyUI 核心目录（找的是 main.py）。`
          + `可用 ${paths.envHint || 'COMFY_DIR'} 指定核心目录、${paths.envHintBase || 'COMFY_BASE_DIR'} 指定数据目录（含 models/custom_nodes）。`,
        )
      }
      if (!baseDir || !fs.existsSync(baseDir)) {
        throw new Error(`没找到 ComfyUI 数据目录（含 models / custom_nodes / user）。可用 ${paths.envHintBase || 'COMFY_BASE_DIR'} 指定。`)
      }
      if (!python || !fs.existsSync(python)) {
        throw new Error(`没找到 ComfyUI 的 Python 环境：${python || '(未解析出路径)'}。可用 ${paths.envHintPython || 'COMFY_PYTHON'} 指定。`)
      }

      // 端口被占但探活失败：给宽限期，不主动杀（可能是用户的 Desktop 正在启动）
      if (await portInUse(PORT)) {
        const deadline = Date.now() + COMFY_PORT_GRACE_MS
        while (Date.now() < deadline) {
          if (await probeComfyService()) {
            touchComfyActivity()
            return { started: false, alreadyRunning: true }
          }
          await new Promise((resolve) => setTimeout(resolve, 800))
        }
        throw new Error(
          `端口 ${PORT} 被占用但 ComfyUI 没有响应。`
          + '如果你正开着 ComfyUI，请等它启动完成再试；'
          + '如果是从画布里启动过的残留进程，请手动结束它（画布不会替你杀，以免误关你正在用的 ComfyUI）。',
        )
      }

      try {
        // ⚠️ extraModelPaths 必须透传：本地实例的模型往往靠 --extra-model-paths-config 共享
        //（如 Qwen 实例共享生产的 models 目录）。漏掉的话实例能起来、但**模型列表为空**，
        // 提交工作流会报 "Value not in list: unet_name: ... not in []"（踩过：手动起的实例带参数
        // 一直正常，服务端接管拉起后没带 → 生图全挂）。
        const spawnArgs = [entry, '--base-directory', baseDir, '--port', String(PORT), '--disable-auto-launch']
        if (extraModelPaths && fs.existsSync(extraModelPaths)) {
          spawnArgs.push('--extra-model-paths-config', extraModelPaths)
        }
        comfyChild = spawn(python, spawnArgs, {
          cwd: coreDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
        })
        spawnedChildren.add(comfyChild)
        comfyChild.stdout.on('data', (d) => process.stdout.write(`[comfy:${id}] ${d}`))
        comfyChild.stderr.on('data', (d) => process.stderr.write(`[comfy:${id}] ${d}`))
        comfyChild.on('error', (err) => console.error(`[comfy:${id}] 子进程启动失败:`, err.message))
        comfyChild.on('exit', (code) => {
          console.log(`[comfy:${id}] 子进程已退出 (code=${code})`)
          spawnedChildren.delete(comfyChild)
          comfyChild = null
        })
        console.log(`[comfy:${id}] 已自动拉起无窗口 ComfyUI（${SERVER_URL}），冷启动约 25~30 秒…`)
      } catch (err) {
        throw new Error(`拉起 ComfyUI 失败：${err.message}`)
      }

      const deadline = Date.now() + COMFY_START_TIMEOUT_MS
      while (Date.now() < deadline) {
        if (await probeComfyService()) {
          touchComfyActivity()
          return { started: true, alreadyRunning: false }
        }
        if (!comfyChild) throw new Error(`ComfyUI 进程启动后立刻退出了，请查看服务端 [comfy:${id}] 开头的日志。`)
        await new Promise((resolve) => setTimeout(resolve, 900))
      }
      throw new Error(`ComfyUI 启动超时（${Math.round(COMFY_START_TIMEOUT_MS / 1000)}s）。请查看服务端 [comfy:${id}] 开头的日志。`)
    })()

    try {
      return await comfyStarting
    } finally {
      comfyStarting = null
    }
  }

  /** 收掉我们自己拉起的 ComfyUI 子进程（用户手动开着的不会被碰）。 */
  function shutdownComfy() {
    if (comfyIdleTimer) { clearTimeout(comfyIdleTimer); comfyIdleTimer = null }
    const child = comfyChild
    comfyChild = null
    if (!child || child.killed || !child.pid) return
    try {
      if (process.platform === 'win32') {
        // venv 的 python.exe 在 Windows 上是个「重定向器」，直接 kill 只会杀掉它，
        // 真正的解释器会变成孤儿继续占着端口 —— 必须整棵树杀。
        spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      } else {
        child.kill()
      }
    } catch { /* ignore */ }
  }

  /**
   * 记一次「ComfyUI 被使用」，重置闲置关闭倒计时。
   * 只对**我们自己拉起的**实例生效（判据 comfyChild 非空）；用户手动开的永不自动关。
   *
   * ⚠️ 有任务正在跑时**不排关闭计时器** —— 否则长任务会被自己掐死。
   * 任务结束时会再调一次本函数（见 callComfyService / runWorkflow 的 finally），那时才开始算闲置。
   */
  function touchComfyActivity() {
    if (comfyIdleTimer) { clearTimeout(comfyIdleTimer); comfyIdleTimer = null }
    if (!(COMFY_IDLE_TIMEOUT_MS > 0) || !comfyChild) return
    if (comfyActiveRuns > 0) return
    comfyIdleTimer = setTimeout(() => {
      comfyIdleTimer = null
      if (!comfyChild) return
      // 双保险：计时器排队期间又来了新任务
      if (comfyActiveRuns > 0) { touchComfyActivity(); return }
      console.log(`[comfy:${id}] 闲置 ${Math.round(COMFY_IDLE_TIMEOUT_MS / 1000)}s，自动关闭 ComfyUI 释放显存（下次使用会自动拉起）`)
      shutdownComfy()
    }, COMFY_IDLE_TIMEOUT_MS)
    if (typeof comfyIdleTimer.unref === 'function') comfyIdleTimer.unref()
  }

  // ── 图像尺寸（不依赖 sharp：sharp 可能没装）──────────────────────

  function imageSize(buffer) {
    if (!buffer || buffer.length < 24) return { width: 0, height: 0 }
    // PNG: \x89PNG\r\n\x1a\n + IHDR
    if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
    }
    // JPEG: 扫描 SOFn 段
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) { offset += 1; continue }
        const marker = buffer[offset + 1]
        const length = buffer.readUInt16BE(offset + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
        }
        offset += 2 + length
      }
    }
    return { width: 0, height: 0 }
  }

  // ── 工作流驱动 ───────────────────────────────────────────────────

  /**
   * 读 API 格式工作流模板。
   * @param {string} [overridePath] 借用同一个实例句柄跑别的工作流时用（本地视频引擎就跑在
   *   生图实例上，但模板是另一张图）。缺省仍用本实例自己的 TEMPLATE_PATH，生图行为不变。
   */
  function loadTemplate(overridePath) {
    const file = overridePath || TEMPLATE_PATH
    if (!fs.existsSync(file)) {
      throw new Error(`找不到 ${label} 工作流模板：${file}`)
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }

  /** 把前端传来的 data URL / http(s) 地址 / 画布文件地址解成 Buffer。 */
  async function decodeImage(value) {
    const text = String(value || '')
    const dataUrl = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(text)
    if (dataUrl) {
      return dataUrl[2] ? Buffer.from(dataUrl[3], 'base64') : Buffer.from(decodeURIComponent(dataUrl[3]), 'utf8')
    }
    if (/^https?:\/\//i.test(text)) {
      const resp = await fetch(text)
      if (!resp.ok) throw new Error(`下载待处理图片失败（HTTP ${resp.status}）`)
      return Buffer.from(await resp.arrayBuffer())
    }
    if (/^\/api\/fs\/raw\//.test(text)) {
      const { readBlob } = require('./fsStore')
      const buffer = readBlob(text.split('/').pop())
      if (buffer) return buffer
      throw new Error('找不到该图片文件')
    }
    throw new Error('图片仅支持 data URL 或 http(s) 地址')
  }

  /** 上传图片到 ComfyUI 的 input 目录，返回可在 LoadImage / 参考图槽里引用的文件名。 */
  async function uploadImage(buffer, filename) {
    return uploadMedia(buffer, filename, 'image/png')
  }

  /**
   * 通用上传（参考视频/音频走这条）：/upload/image 端点名带 image 是历史遗留，实际就是把
   * multipart 里的字节原样写进 input 目录（server.py 的 image_upload 不看内容类型），
   * LoadVideo / LoadAudio 读的也是同一个目录 —— 不需要第二个端点。
   */
  async function uploadMedia(buffer, filename, mime) {
    const form = new FormData()
    form.append('image', new Blob([buffer], { type: mime || 'application/octet-stream' }), filename)
    form.append('overwrite', 'true')
    const resp = await fetch(`${SERVER_URL}/upload/image`, { method: 'POST', body: form })
    if (!resp.ok) throw new Error(`上传文件到 ComfyUI 失败（HTTP ${resp.status}）`)
    const payload = await resp.json()
    if (!payload || !payload.name) throw new Error('ComfyUI 上传接口没有返回文件名')
    return payload.subfolder ? `${payload.subfolder}/${payload.name}` : payload.name
  }

  /** 把参数写进 API 格式工作流（超分 V3 专用）；节点/字段缺失时安静跳过，避免模板微调就整条挂掉。 */
  function injectParams(workflow, { image, targetLongEdge, extra }) {
    const patch = (nodeId, field, value) => {
      if (value === undefined || value === null) return
      if (workflow[nodeId] && workflow[nodeId].inputs) workflow[nodeId].inputs[field] = value
    }
    patch('6', 'image', image)
    patch('51', 'value', targetLongEdge)
    patch('61', 'megapixels', extra.megapixels)
    patch('56', 'text', extra.prompt)
    patch('23', 'strength_model', extra.loraStrength)
    patch('21', 'filename_prefix', 'sr-v3')
    // 两个采样器共用同一个种子参数；-1 表示每次随机（与原工作流"固定种子"不同，故显式随机化）
    const seed = extra.seed === -1 ? Math.floor(Math.random() * 2 ** 31) : extra.seed
    patch('34', 'seed', seed)
    patch('40', 'seed', seed)
    return workflow
  }

  async function submitPrompt(workflow, clientId) {
    const resp = await fetch(`${SERVER_URL}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: clientId || `rasgo-${Date.now().toString(36)}` }),
    })
    const payload = await resp.json().catch(() => null)
    if (!resp.ok || !payload) {
      // ⚠️ 校验失败时 ComfyUI 会把 node_errors 一并返回（哪个节点、什么原因）。
      // 这里必须带出来 —— 只抛 error.type 的话用户只能看到笼统的
      // "Prompt outputs failed validation"，根本没法定位是哪个节点、缺了什么（排查时干瞪眼过）。
      const detail = payload && payload.error ? JSON.stringify(payload.error).slice(0, 200) : `HTTP ${resp.status}`
      const nodeErrors = (payload && payload.node_errors) || {}
      const nodeDetail = Object.entries(nodeErrors)
        .map(([nodeId, err]) => {
          const e = err && typeof err === 'object' ? err : {}
          const reasons = Array.isArray(e.errors) ? e.errors.map((x) => x && x.message).filter(Boolean).join('; ') : ''
          return `#${nodeId} ${e.type || '未知错误'}${e.details ? ` (${String(e.details).slice(0, 80)})` : ''}${reasons ? ` ${String(reasons).slice(0, 120)}` : ''}`
        })
        .slice(0, 6)
        .join(' | ')
      throw new Error(`ComfyUI 拒绝了这次工作流：${detail}${nodeDetail ? ` → ${nodeDetail}` : ''}`)
    }
    const nodeErrors = payload.node_errors || {}
    if (payload.prompt_id && Object.keys(nodeErrors).length) {
      const first = Object.values(nodeErrors)[0]
      throw new Error(`工作流校验失败：${JSON.stringify(first).slice(0, 300)}`)
    }
    if (!payload.prompt_id) throw new Error('ComfyUI 没有返回 prompt_id')
    return payload.prompt_id
  }

  /**
   * 定点取消一次**已经提交**的执行（画布上点「停止」）。
   *
   * ⚠️ 绝不能用裸 `POST /interrupt`：那一条的语义是「掐掉**当前正在执行的那个**」，而 8001 上可以
   * 同时排着好几条 prompt（生图没有并发闸 —— 2026-10-11 的 D2 乙就是「服务端不设并发闸」），
   * 于是点 A 节点的停止会把 B 节点的活儿掐了，B 的用户莫名其妙看到失败。
   * 本机这套 0.37.1 有按 id 取消的路由（`ComfyUI/server.py:974` + `comfy_execution/jobs.py:505`）：
   *   在跑 → `interrupt_if_running`（**原子**：只有它确实还是当前那条才掐）；
   *   还在排队 → 出队；已结束 / id 不认得 → no-op。整条幂等，重复点停止也伤不到别的任务。
   * 老构建没有这条路由（404），才降级成手工两步：带 prompt_id 的 /interrupt（内核自己判是不是在跑的那条）
   * + /queue 的 delete（出队）。两步都带 id，仍然不会误伤邻居。
   * @returns {Promise<boolean>} 内核是否真的动过活儿（false = 这活儿本来就已经不在了）
   */
  async function cancelRun(promptId) {
    const id = String(promptId || '')
    if (!id) return false
    const post = (path, body) => fetch(`${SERVER_URL}${path}`, {
      method: 'POST',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
    try {
      const resp = await post(`/api/jobs/${encodeURIComponent(id)}/cancel`)
      if (resp.ok) {
        const payload = await resp.json().catch(() => null)
        return Boolean(payload && payload.cancelled)
      }
      if (resp.status !== 404) return false
    } catch {
      /* 连不上就交给下面的降级；再连不上就如实回 false */
    }
    try {
      await post('/interrupt', { prompt_id: id })
      await post('/queue', { delete: [id] })
      return true
    } catch {
      return false
    }
  }

  /** 取消造成的失败要能被调用方认出来（区别于真失败：节点该显示「已取消」而不是错误文案）。 */
  function canceledError(text) {
    return Object.assign(new Error(text), { canceled: true })
  }

  async function waitForResult(promptId, deadline, signal, runLabel = label) {
    // 取消是**事件驱动**：abort 一到就置位，这一拍结束立刻去 8001 定点掐。
    // 只在循环顶部查 signal 的话，最坏要多等一个轮询间隔（1.5s）才把 /cancel 发出去 —— 对采样几分钟
    // 的任务无所谓，但别再往里加「等 ws 事件算完成」那类竞态（同 openEventCollector 的注释）。
    let canceled = signal ? signal.aborted : false
    const onAbort = () => { canceled = true }
    if (signal && !canceled) signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (true) {
        if (canceled) {
          const fired = await cancelRun(promptId)
          console.log(`[comfy:${id}] ${runLabel} 已取消 prompt ${promptId}${fired ? '' : '（内核说它已经不在跑，无需掐）'}`)
          throw canceledError(`${runLabel} 已取消`)
        }
        if (Date.now() >= deadline) {
          throw new Error(`${runLabel} 执行超时（超过 ${Math.round(COMFY_TIMEOUT_MS / 60000)} 分钟）`)
        }
        await new Promise((resolve) => setTimeout(resolve, 1500))
        let history
        try {
          const resp = await fetch(`${SERVER_URL}/history/${promptId}`)
          if (!resp.ok) continue
          history = await resp.json()
        } catch {
          continue
        }
        const entry = history && history[promptId]
        if (!entry) continue
        const status = entry.status || {}
        if (status.status_str === 'error' || status.completed === false) {
          const messages = status.messages || []
          const failure = messages.find((item) => item[0] === 'execution_error')
          const detail = failure ? (failure[1] || {}) : {}
          throw new Error(
            `ComfyUI 执行失败：${detail.exception_type || '未知错误'} `
            + `${String(detail.exception_message || '').trim().slice(0, 200)}`,
          )
        }
        if (entry.outputs && Object.keys(entry.outputs).length) return entry.outputs
      }
    } finally {
      if (signal && !signal.aborted) signal.removeEventListener('abort', onAbort)
    }
  }

  async function fetchImage(info) {
    const query = new URLSearchParams({
      filename: info.filename,
      subfolder: info.subfolder || '',
      type: info.type || 'output',
    })
    const resp = await fetch(`${SERVER_URL}/view?${query.toString()}`)
    if (!resp.ok) throw new Error(`取回结果图片失败（HTTP ${resp.status}）`)
    return Buffer.from(await resp.arrayBuffer())
  }

  /**
   * 收 ComfyUI 通过 websocket 推的**节点自报文本**（诊断行）。
   *
   * 为什么非 ws 不可：Veda 那几行（`Attention computed: 12.8% …`、`Tile plan: …`、`Veda off …`）
   * 走的是 ComfyUI 的 status 通道，**只发 ws 事件、不进 /history** —— 靠轮询永远拿不到。
   *
   * 二进制帧格式照 Veda 插件作者实测过的 `tools/e2e_minimax_h3.py`：前 4 字节是消息类型
   * （3 = TEXT），再 4 字节是节点名长度，然后节点名、然后 utf-8 正文。
   *
   * ⚠️ 这里**只收集、不做完成判定** —— 什么时候算跑完仍由 `waitForResult` 说了算。多搞一套
   *    "ws 断了/收到 executing:null 就算完成"的竞态不值得；诊断丢了顶多少一行字，不影响出片。
   * ⚠️ ws 连不上或中途断都静默处理：不能因为一条辅助通道把生成判成失败。
   */
  function openEventCollector() {
    const clientId = `rasgo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const texts = []
    let socket = null
    let stopped = false
    let settle = null
    const ready = new Promise((resolve) => { settle = resolve })
    try {
      // 必须用 ws 包而不是 Node 全局的 WebSocket：全局那个是浏览器语义，onmessage 拿到的是
      // MessageEvent{data: Blob}，**没有 (buffer, isBinary) 这组参数**，二进制帧会静默解析不出来。
      // ws 是 package.json 里的直接依赖，不是别家的传递依赖。
      const WebSocket = require('ws')
      socket = new WebSocket(`${SERVER_URL.replace(/^http/, 'ws')}/ws?clientId=${encodeURIComponent(clientId)}`)
      socket.on('open', () => settle())
      socket.on('close', () => settle())
      socket.on('error', () => settle())
      socket.on('message', (raw, isBinary) => {
        if (stopped || !isBinary || !Buffer.isBuffer(raw) || raw.length < 8) return
        if (raw.readUInt32BE(0) !== 3) return
        const size = raw.readUInt32BE(4)
        const node = raw.slice(8, 8 + size).toString('utf8')
        const text = raw.slice(8 + size).toString('utf8')
        if (node && text) texts.push({ node, text })
      })
    } catch {
      settle()
    }
    return {
      clientId,
      texts,
      // 提交前先等握手（最多 given 毫秒）：不等会漏掉开头几行（Veda 的 ready/backend 行就在最前面）
      async waitOpen(ms) { await Promise.race([ready, new Promise((r) => setTimeout(r, ms))]) },
      stop() { stopped = true; try { if (socket) socket.close() } catch { /* ignore */ } },
    }
  }

  /**
   * 跑任意 API 格式工作流（提交 → 轮询 → 取回全部产物）。
   * 生图引擎用它；返回值已经 decode 成 Buffer 数组，调用方不必再关心 ComfyUI 的取图协议。
   *
   * ⚠️ 整段执行期间标记「有任务在飞」，否则闲置回收会在第 5 分钟把长任务 taskkill 掉。
   *
   * @param {string[]} [artifactKeys] history 里产物挂在哪个键。图片节点挂在 `images`，
   *   而 0.37.1 的 SaveVideo 走 `ui.PreviewVideo([ui.SavedResult(...)])`，键名与图片不一定相同
   *   —— 所以视频侧要能把候选键都给上（按 `images,videos,gifs` 顺序取，命中即用）。
   *   **默认只有 `images`**：不改生图的既有行为。
   * @param {boolean} [infoOnly] true 时**不拉字节**，只回产物坐标（filename/subfolder/type）。
   *   视频用这条：单条 mp4 1–5 MB，留在 node 进程里按任务数累积不划算，改由调用方现取现转。
   *   生图仍走默认（拿 Buffer 数组），行为一字不变。
   * @param {boolean} [captureEvents] true 时额外回 `events`（节点自报的 ws 诊断行）。
   *   生图不传 → 完全不建那条 ws 连接。
   * @param {AbortSignal} [signal] 取消信号。abort 之后**按 prompt_id 定点掐**（见 `cancelRun`），
   *   然后抛一个带 `canceled: true` 的错 —— 调用方要把它和真失败分开，节点该显示「已取消」而不是错误。
   *   不传就是改造前的行为：提交之后没人能停它。
   */
  async function runWorkflow(workflow, { timeoutMs: overrideTimeout, artifactKeys, infoOnly, captureEvents, signal, label: runLabel } = {}) {
    const keys = Array.isArray(artifactKeys) && artifactKeys.length ? artifactKeys : ['images']
    await ensureComfyService()
    // 冷启动最长能占几十秒，这期间用户点了停止就**不该再提交**（提交了就是白占 GPU）。
    if (signal && signal.aborted) throw canceledError(`${label} 已取消`)
    const collector = captureEvents ? openEventCollector() : null
    comfyActiveRuns += 1
    try {
      if (collector) await collector.waitOpen(2000)
      const promptId = await submitPrompt(workflow, collector && collector.clientId)
      // 提交这一跳也可能被取消（/prompt 排队慢）。此刻 id 已经有了，能定点掐干净再退出。
      if (signal && signal.aborted) {
        await cancelRun(promptId)
        throw canceledError(`${label} 已取消`)
      }
      const deadline = Date.now() + (overrideTimeout || COMFY_TIMEOUT_MS)
      const outputs = await waitForResult(promptId, deadline, signal, runLabel)
      const infos = Object.values(outputs).flatMap((payload) => keys.flatMap((key) => payload[key] || []))
      const usable = infos.filter((item) => item.type !== 'temp')
      const picked = usable.length ? usable : infos
      if (!picked.length) throw new Error(`ComfyUI 执行完成但没有产出结果（在 history 里找过这些键：${keys.join('、')}）`)
      const base = collector ? { promptId, events: collector.texts } : { promptId }
      if (infoOnly) return Object.assign(base, { artifacts: picked })
      const images = []
      for (const info of picked) {
        const buffer = await fetchImage(info)
        const size = imageSize(buffer)
        images.push({ buffer, width: size.width, height: size.height, filename: info.filename })
      }
      return Object.assign(base, { images })
    } finally {
      // 无论成败，都从这里开始重新算「闲置」——成功/失败都算一次使用
      comfyActiveRuns -= 1
      touchComfyActivity()
      // ws 是辅助通道：一定要关，否则每跑一次视频就漏一条连接，8001 的 socket 数会一直涨
      if (collector) collector.stop()
    }
  }

  /**
   * 跑一次超分 V3。返回与 ncnn / HAT 分支一致的 { output, width, height }。
   * @param {string} image  data URL 或 http(s) 地址
   * @param {number} target 目标长边（注入 #51 INTConstant）
   * @param {object} rawExtra 前端传来的额外参数（可缺省，缺省用 COMFY_DEFAULTS）
   */
  async function callComfyService(image, target, rawExtra) {
    const extra = { ...COMFY_DEFAULTS, ...(rawExtra || {}) }
    if (extra.seed === undefined || extra.seed === null) extra.seed = COMFY_DEFAULTS.seed
    await ensureComfyService()

    comfyActiveRuns += 1
    try {
      const source = await decodeImage(image)
      const sourceSize = imageSize(source)
      const filename = `sr-v3-in-${Date.now().toString(36)}.png`

      const workflow = injectParams(loadTemplate(), {
        image: await uploadImage(source, filename),
        targetLongEdge: target,
        extra,
      })
      const promptId = await submitPrompt(workflow)

      const deadline = Date.now() + COMFY_TIMEOUT_MS
      const outputs = await waitForResult(promptId, deadline)

      const images = Object.values(outputs).flatMap((payload) => payload.images || [])
      const first = images.find((item) => item.type !== 'temp') || images[0]
      if (!first) throw new Error('ComfyUI 执行完成但没有产出图片')

      const output = await fetchImage(first)
      const size = imageSize(output)
      console.log(`[comfy:${id}] ${label} 完成 ${sourceSize.width}x${sourceSize.height} → ${size.width}x${size.height}`)
      return { output, width: size.width, height: size.height }
    } finally {
      comfyActiveRuns -= 1
      touchComfyActivity()
    }
  }

  return {
    id,
    label,
    SERVER_URL,
    PORT,
    TEMPLATE_PATH,
    COMFY_MODEL_MAP,
    COMFY_DEFAULTS,
    COMFY_MAX_LONG_EDGE,
    COMFY_TIMEOUT_MS,
    COMFY_IDLE_TIMEOUT_MS,
    extraModelPaths,
    isComfyModelKey,
    comfyInstalled,
    probeComfyService,
    ensureComfyService,
    shutdownComfy,
    touchComfyActivity,
    callComfyService,
    runWorkflow,
    resolveComfyPaths,
    loadTemplate,
    decodeImage,
    uploadImage,
    uploadMedia,
    submitPrompt,
    waitForResult,
    cancelRun,
    fetchImage,
    imageSize,
    activeRunCount: () => comfyActiveRuns,
  }
}

// ── 超分 V3 实例（保持与原单例版**完全一致**的环境变量与默认值）────────

const homeDir = process.env.USERPROFILE || os.homedir()
const localAppData = process.env.LOCALAPPDATA || ''

const upscaleInstance = createComfyInstance({
  id: 'upscale',
  label: '超分 V3',
  serviceUrl: process.env.COMFY_SERVICE_URL || `http://127.0.0.1:${process.env.COMFY_PORT || 8000}`,
  templatePath: path.join(__dirname, '..', 'tools', 'comfy', 'sr-v3.api.json'),
  modelMap: { 'sr-v3': 'sr-v3' },
  // 参数默认值。**必须与工作流里的原始取值一致**，改这里等于改默认行为。
  // megapixels=4 是刻意偏离原工作流（原本 0.3）的：原值会把输入先压到 0.3MP 再重建，
  // 导致 4K 输出被轻微压扁（4096×2312 而非 2304）；实测改成 4 后尺寸精确且耗时不变。
  defaults: {
    prompt: 'High definition, Add realistic details to the corrupted image, Restore high frequence details from the corrupted image, do not change the colour, clean illustration, smooth shading, soft lighting, controlled details, minimal texture, high clarity, refined edges, smooth gradients --no noise, grain, artifacts, high frequency detail, dirty texture, oversharpen, blotchy, chaotic details.',
    loraStrength: 0.7,
    megapixels: 4,
    seed: -1, // -1 = 每次随机
  },
  /**
   * 「超分 V3」能接受的最大长边（约 6K）。工作尺寸由模板里的 `#51 INTConstant` 直接决定，
   * 分块 VAE + TTP 分块让它能超过 4K；但显存靠动态换出硬扛，耗时随像素数近线性增长，
   * 所以刻意不放到 8K（8K 一次要十几分钟）。
   * ⚠️ 前端 `canvas-app/src/services/api/upscale.ts` 的 `UPSCALE_V3_MAX_LONG_EDGE` 必须与这里一致。
   */
  maxLongEdge: 6000,
  timeoutMs: Number(process.env.COMFY_TIMEOUT_MS || 20 * 60 * 1000),
  startTimeoutMs: Number(process.env.COMFY_START_TIMEOUT_MS || 180 * 1000),
  idleTimeoutMs: Number(process.env.COMFY_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0,
  portGraceMs: Number(process.env.COMFY_PORT_GRACE_MS || 20 * 1000),
  paths: {
    baseDirCandidates: [process.env.COMFY_BASE_DIR, path.join(homeDir, 'Documents', 'ComfyUI'), path.join(homeDir, 'ComfyUI')],
    coreDirCandidates: [
      process.env.COMFY_DIR,
      path.join(homeDir, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'),
      path.join(localAppData, 'Programs', '@comfyorgcomfyui-electron', 'resources', 'ComfyUI'),
      path.join(homeDir, 'ComfyUI'),
      'C:/ComfyUI',
    ],
    pythonCandidates: [process.env.COMFY_PYTHON],
    envHint: 'COMFY_DIR',
    envHintBase: 'COMFY_BASE_DIR',
    envHintPython: 'COMFY_PYTHON',
  },
})

// ── 本地生图实例（Qwen-Image 2.1，独立端口/核心/venv/数据目录）────────
// 注意：路径嗅探只是「常见位置」兜底，正式部署请用 COMFY_GEN_* 环境变量显式指定。

const genDirName = 'ComfyUI-Qwen21'
const genDrives = ['D:', 'C:', 'E:', 'F:']
const genRootCandidates = [
  ...genDrives.map((d) => `${d}\\${genDirName}`),
  path.join(homeDir, genDirName),
]

const genInstance = createComfyInstance({
  id: 'gen',
  label: 'Qwen-Image 2.1 生图',
  serviceUrl: process.env.COMFY_GEN_SERVICE_URL || `http://127.0.0.1:${process.env.COMFY_GEN_PORT || 8001}`,
  templatePath: path.join(__dirname, '..', 'tools', 'comfy', 'qwen21-turbo-t2i.api.json'),
  modelMap: { 'qwen-image-2.1': 'qwen-image-2.1' },
  defaults: {
    steps: 8,       // Turbo 蒸馏模型固定 8 步 + 模板内自定义 sigmas（改步数需同步改 sigmas，故不暴露调节）
    cfg: 1.0,       // ⚠️ Qwen-Image 2.1 是 guidance 内置模型，cfg 必须锁死 1.0，不可暴露给用户
    sampler: 'euler',
    scheduler: 'simple',
    negativePrompt: '',
    seed: -1,       // -1 = 每次随机（与超分 V3 同一约定）
  },
  // Qwen-Image 2.1 原生长边上限 ≈2752（16:9）；再往上不属于模型原生档位
  maxLongEdge: 2752,
  timeoutMs: Number(process.env.COMFY_GEN_TIMEOUT_MS || 15 * 60 * 1000),
  startTimeoutMs: Number(process.env.COMFY_GEN_START_TIMEOUT_MS || 180 * 1000),
  idleTimeoutMs: Number(process.env.COMFY_GEN_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0,
  portGraceMs: Number(process.env.COMFY_GEN_PORT_GRACE_MS || 20 * 1000),
  // ⚠️ 模型共享配置必须透传：这个实例的模型全靠 extra_model_paths.yaml 指向生产的 models 目录。
  // 服务端自动拉起时若漏掉它，实例能起但模型列表为空，生图会报 "Value not in list ... not in []"。
  extraModelPaths:
    process.env.COMFY_GEN_EXTRA_MODEL_PATHS
    || firstExistingDir(genRootCandidates.map((r) => path.join(r, 'extra_model_paths.yaml'))),
  paths: {
    baseDirCandidates: [process.env.COMFY_GEN_BASE_DIR, ...genRootCandidates.map((r) => path.join(r, 'data'))],
    coreDirCandidates: [process.env.COMFY_GEN_DIR, ...genRootCandidates.map((r) => path.join(r, 'ComfyUI'))],
    pythonCandidates: [
      process.env.COMFY_GEN_PYTHON,
      ...genRootCandidates.map((r) => path.join(r, 'venv', 'Scripts', 'python.exe')),
    ],
    envHint: 'COMFY_GEN_DIR',
    envHintBase: 'COMFY_GEN_BASE_DIR',
    envHintPython: 'COMFY_GEN_PYTHON',
  },
})

// ── 本地 TTS 实例（IndexTTS-2.5 配音/克隆 + VibeVoice 对话，独立端口/核心/venv/数据目录）────
// 与 8001 **不同机不同进程**：这两个是自定义节点（依赖 transformers/bitsandbytes 等，会与
// 钉死 0.37.1 的生图/视频实例打架），所以整套独立（ComfyUI 最新版 + 自己的 venv），照超分四实例先例。
// 模型就放在实例数据目录里（D:\ComfyUI-TTS\ComfyUI\models\{TTS,vibevoice}），不与 8001 共享。
const ttsRootCandidates = ['D:/ComfyUI-TTS', path.join(homeDir, 'ComfyUI-TTS')]

const ttsInstance = createComfyInstance({
  id: 'tts',
  label: 'IndexTTS/VibeVoice 配音',
  serviceUrl: process.env.COMFY_TTS_SERVICE_URL || `http://127.0.0.1:${process.env.COMFY_TTS_PORT || 8002}`,
  templatePath: path.join(__dirname, '..', 'tools', 'comfy', 'indextts-dub.api.json'),
  modelMap: {},
  defaults: {},
  timeoutMs: Number(process.env.COMFY_TTS_TIMEOUT_MS || 15 * 60 * 1000),
  startTimeoutMs: Number(process.env.COMFY_TTS_START_TIMEOUT_MS || 180 * 1000),
  idleTimeoutMs: Number(process.env.COMFY_TTS_IDLE_TIMEOUT_MS ?? 5 * 60 * 1000) || 0,
  portGraceMs: Number(process.env.COMFY_TTS_PORT_GRACE_MS || 20 * 1000),
  paths: {
    baseDirCandidates: [process.env.COMFY_TTS_BASE_DIR, ...ttsRootCandidates.map((r) => path.join(r, 'data'))],
    coreDirCandidates: [process.env.COMFY_TTS_DIR, ...ttsRootCandidates.map((r) => path.join(r, 'ComfyUI'))],
    pythonCandidates: [
      process.env.COMFY_TTS_PYTHON,
      ...ttsRootCandidates.map((r) => path.join(r, 'venv', 'Scripts', 'python.exe')),
    ],
    envHint: 'COMFY_TTS_DIR',
    envHintBase: 'COMFY_TTS_BASE_DIR',
    envHintPython: 'COMFY_TTS_PYTHON',
  },
})

module.exports = {
  // 兼容层：超分实例的全部成员直接挂在顶层（upscale.js 无需改动）
  ...upscaleInstance,
  // 多实例支持
  createComfyInstance,
  upscaleInstance,
  genInstance,
  ttsInstance,
}
