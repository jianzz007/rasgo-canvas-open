const fs = require('fs')
const path = require('path')
const { randomUUID } = require('crypto')
// 使用统计（2026-11-14）：同步生图/文本链路的埋点走本模块的 record，永不抛错。
const usageStats = require('./usageStats.js')
// nano3/Flow 全局限额（2026-12-11）：画布节点直连轨的额度闸/冷却兜底。
const flowQuota = require('./flowQuota.js')
// 参考图压缩用（toapis 上传接口单张 ≤10MB）。可选依赖：装不上时降级为「超限直接报错」，
// 不影响其它链路。
let sharp = null
try { sharp = require('sharp') } catch { sharp = null }
const { revealProvider, firstUsableProvider, allProviders } = require('./engineCatalog')
const { describeUpstreamFailure } = require('./upstreamFailure')
const { explicitSize } = require('./sizeArg')
// 小浣熊（SenseNova U1 Pro）适配层。只要它的协议名和两个生图函数 —— 它不是 openai-compat，
// 端点形状完全不同（一次出图 = 一个 agent 任务），所以在下面按 protocol 分派。
const { PROTOCOL: XH_PROTOCOL, xhImageGenerate, xhImageEdit } = require('./xhGen')
const { PROTOCOL: GEMINI_PROTOCOL, geminiImageGenerate, geminiImageEdit, geminiTextGenerate } = require('./geminiGen')
// 长请求心跳：本地 ComfyUI 生图是同步接口，经 Cloudflare 隧道静默超 100~120 秒会被边缘掐断。
const { startHeartbeat, sendJson } = require('./httpHeartbeat')
const { canEditCanvas, canViewCanvasMedia, getCanvas } = require('./canvasModel')
const {
  getNode, createNode, saveBlob, readBlob, blobPath,
  ensureCanvasRoot, ensureFolder,
} = require('./fsStore')
// 本机 ffmpeg/ffprobe 进程工具层（2026-10-25 起）：视频/音频产物落盘后用它探测真实宽高与时长。
// 二进制缺失时 probeMediaFile 返回 null，persist 仍按旧口径给 0 —— 不把「没装 ffmpeg」变成生成失败。
const mediaFfmpeg = require('./mediaFfmpeg')
const thumbnails = require('./thumbnails')
// 蒙版合成（2026-10-25，参考 Toonflow imageInpaint）：edits 结果在服务端做「蒙版区内=生成、
// 区域外=原图」的本地合成 —— 上游执行 mask 有随机性（openaiCompat 实测），合成保证区域外像素
// 逐位等于原图；上游不认 mask 的渠道也能用（配合前端引导图）。
const maskComposite = require('./maskComposite')

// ── 积分扣费（2026-11-22 商业化审计 P0-2/P0-3/P0-4）：同步直连轨（/api/canvas/generate、
//    /api/canvas/generate-text、/api/ai-tasks/generate）此前完全免扣费——云端分支用服务端 key
//    调上游、本地分支烧本机 GPU，全零收入。credits/priceRules 惰性 require（模块加载不碰库）。
function prechargeSyncGeneration(user, { kind, model, resolution, n, reason, channelRefs }) {
  const credits = require('./credits.js')
  const priceRules = require('./priceRules.js')
  if (!user || !user.id || user.id === 'svc-mcp-gateway') return null
  if (!credits.enabled()) return null
  const price = kind === 'text' ? priceRules.resolveTextPrice(model, channelRefs) : priceRules.resolvePrice(model, resolution, channelRefs)
  if (!price) return null
  // 批量按张数乘价（P1-5）：n 张图扣 n 倍单价（上游成本就是 n 倍）
  const count = kind === 'image' ? Math.max(1, Math.round(Number(n) || 1)) : 1
  return credits.chargeOrReject(user.id, price.points * count, { reason, model: String(model || '') })
}
function settleSyncCharge(charge) {
  if (!charge || !charge.ledgerId) return
  try { require('./credits.js').settleCharge(charge.ledgerId) } catch (e) { console.error(`[credits] 同步轨结算失败 ${charge.ledgerId}: ${String((e && e.message) || e)}`) }
}
function refundSyncCharge(charge) {
  if (!charge || !charge.ledgerId) return
  try { require('./credits.js').refundCharge(charge.ledgerId) } catch (e) { console.error(`[credits] 同步轨退款失败 ${charge.ledgerId}: ${String((e && e.message) || e)}`) }
}

function ok(res, data) {
  res.json({ ok: true, ...data })
}
function fail(res, error, code = 400) {
  // 心跳一旦发过字节，状态行与头就已经出去了，之后不能再设状态码（见 httpHeartbeat 的边界 2）。
  // 此时只能用 JSON 体表达错误；前端 image.ts 按 `results` 为空 + `error` 字段判定失败，形态一致。
  if (res.headersSent) {
    res.end(JSON.stringify({ ok: false, error: str(error) }))
    return
  }
  res.status(code).json({ ok: false, error })
}

function str(value) {
  return typeof value === 'string' ? value : String(value || '')
}

function ensureCanvasOutputFolder(user, canvasId) {
  // 画布 id 不认识（canvas_app_docs 的画布不在 canvases 表，或调用方没传）时退回
  // 「无限画布/生成结果」——这个兜底让 aiGateway 的 persist 也能安全使用本函数。
  let canvas = null
  try { canvas = getCanvas(canvasId, user) } catch { canvas = null }
  if (canvas && canvas.projectId && getNode(canvas.projectId)?.type === 'folder') {
    return ensureFolder('生成结果', canvas.projectId, user.id)
  }
  const root = ensureCanvasRoot(user.id)
  const appRoot = ensureFolder('无限画布', root.id, user.id)
  return ensureFolder('生成结果', appRoot, user.id)
}

function saveResultNode({ user, folder, name, mime, buffer, kind, prompt }) {
  const node = createNode({ name, type: 'file', parentId: folder, mime, size: buffer.length, ownerId: user.id, prompt: String(prompt || '').trim() || null })
  saveBlob(node.id, buffer)
  if (String(mime || '').startsWith('image/')) thumbnails.prewarmThumbnails(node.id, buffer, buffer.length)
  return { nodeId: node.id, name: node.name, url: `/api/fs/raw/${node.id}`, role: 'result', kind, prompt }
}

/**
 * 服务端代存生成图（persist 路径）。返回 null 表示存盘失败，调用方退回 b64_json 下发。
 *
 * 背景：生成图本来就要落到本机服务端（data/blobs），过去却是「服务端拿字节 → base64 下发 →
 * 浏览器 → 原样 PUT 回来」，走隧道时白白多挤 2.33 倍图片体积。带 persistCanvasId 的请求
 * 直接在这里落盘，响应里给 nodeId/url，浏览器跳过回传。
 *
 * 存到「画布资产」目录（与浏览器 apiPutRaw 同目录），而不是 handleCanvasGenerate 的
 * 「生成结果」目录 —— 用户对生成图的既有认知是资产面板里能找到。
 *
 * **必须一并返回元数据（width/height/bytes/mime）**：字节不再经过浏览器，前端就没法再用
 * `readImageMeta` 读尺寸了。尺寸与 mime 是落盘那一刻就确定的事实，服务端给出的才是权威值；
 * 让前端猜会出事 —— 曾经因为前端拿到的是「当前页面 HTML」而把节点写成 1024x1024 / text/html。
 */
async function persistGeneratedImage({ user, buffer, mime, prompt, canvasProjectId }) {
  try {
    const folderId = ensureCanvasAssetsFolder(user, canvasProjectId)
    const resolvedMime = sniffImageMime(buffer, mime)
    // 有提示词就带进文件名（便于在资产面板里认出来），没有就只留随机后缀 ——
    // 否则会拼出 `gen-gen-xxxxxx` 这种重复前缀。
    const slug = promptSlug(prompt)
    const node = createNode({ name: slug ? `gen-${slug}-${randomUUID().slice(0, 6)}` : `gen-${randomUUID().slice(0, 6)}`, type: 'file', parentId: folderId, mime: resolvedMime, size: buffer.length, ownerId: user.id, prompt: String(prompt || '').trim() || null })
    saveBlob(node.id, buffer)
    // 落盘后后台异步预热 640px + 128px 缩略图，刚生成完落画布直接命中磁盘缓存，不阻断响应。
    thumbnails.prewarmThumbnails(node.id, buffer, buffer.length)
    const size = await readImageSize(buffer)
    return {
      nodeId: node.id,
      url: `/api/fs/raw/${node.id}`,
      width: size.width,
      height: size.height,
      bytes: buffer.length,
      mime: resolvedMime,
    }
  } catch (error) {
    console.error(`[persist] 生成图代存失败，退回 b64 下发：${error && error.message ? error.message : error}`)
    return null
  }
}

/**
 * 画布产物的落点：「无限画布/画布资产」——与浏览器 `PUT /api/fs/raw/:id` 同目录。
 * 不要改到 `ensureCanvasOutputFolder` 的「生成结果」，用户对生成物在资产面板里的位置有既有认知。
 * 传进来的 canvasProjectId 是**画布文档 id**，它在 fs_nodes 里没有对应节点，
 * 于是走下面的兜底路径 —— 这是现状，不是漏判。
 */
function ensureCanvasAssetsFolder(user, canvasProjectId) {
  if (canvasProjectId && getNode(canvasProjectId)?.type === 'folder') {
    return ensureFolder('画布资产', canvasProjectId, user.id)
  }
  const root = ensureCanvasRoot(user.id)
  const appRoot = ensureFolder('无限画布', root.id, user.id)
  return ensureFolder('画布资产', appRoot, user.id)
}

function promptSlug(prompt) {
  return String(prompt || '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
}

/**
 * 认视频/音频的文件头。`sniffImageMime` 对 mp4 会兜成 `image/png`（它只认图片魔数），
 * 落错 mime 会让下载扩展名与 `<video>` 的 type 都不对，所以非图片产物单独嗅。
 */
function sniffMediaMime(buffer, hint) {
  const declared = String(hint || '')
  if (/^(video|audio)\//i.test(declared)) return declared
  const head = Buffer.isBuffer(buffer) ? buffer.subarray(0, 16) : Buffer.alloc(0)
  if (head.length >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4'
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'video/webm'
  return declared || 'video/mp4'
}

/**
 * 落盘一个**非图片**产物（视频/音频）。目录、提示词留痕与 `persistGeneratedImage` 同一套。
 * 不复用那个函数是因为它要嗅图片魔数、还要用 sharp 读尺寸，对 mp4 只会给出错的 mime 和 0x0。
 * 尺寸：ffprobe 可用时探测真实宽高/时长（2026-10-25 补 —— 过去恒给 0，前端只能拿节点框大小兜底，
 * 信息面板的分辨率行整行错数）；探测失败仍如实给 0，不编值。
 */
async function persistGeneratedMedia({ user, buffer, mime, prompt, canvasProjectId, prefix = 'media' }) {
  try {
    const folderId = ensureCanvasAssetsFolder(user, canvasProjectId)
    const resolvedMime = sniffMediaMime(buffer, mime)
    const slug = promptSlug(prompt)
    const node = createNode({ name: slug ? `${prefix}-${slug}-${randomUUID().slice(0, 6)}` : `${prefix}-${randomUUID().slice(0, 6)}`, type: 'file', parentId: folderId, mime: resolvedMime, size: buffer.length, ownerId: user.id, prompt: String(prompt || '').trim() || null })
    saveBlob(node.id, buffer)
    let width = 0
    let height = 0
    let durationMs = 0
    if (/^(video|audio)\//i.test(resolvedMime)) {
      const probed = await mediaFfmpeg.probeMediaFile(blobPath(node.id))
      if (probed) {
        width = probed.width
        height = probed.height
        durationMs = probed.durationMs
      }
      if (resolvedMime.startsWith('video/')) {
        thumbnails.prewarmVideoPoster(node.id, blobPath(node.id))
      }
    }
    return { nodeId: node.id, url: `/api/fs/raw/${node.id}`, width, height, durationMs, bytes: buffer.length, mime: resolvedMime }
  } catch (error) {
    console.error(`[persist] ${prefix} 代存失败，退回由前端回传：${error && error.message ? error.message : error}`)
    return null
  }
}

/**
 * 服务端自己把视频字节取回来并落盘（两条视频轨共用）。
 *
 * 为什么要它：视频产物过去只有「浏览器下载 → 再原样 PUT 回来」这一条路，多绕一趟隧道上行
 * （实测 25–37KB/s，一条 2MB 的片子一分多钟），失败还被静默吞掉。本地 MiniMax-H3 那条更糟：
 * 字节留在 8001 那个实例上，**闲置被关掉就永远取不到**（见 server/comfyVideo.js 顶部自述）。
 * 取不到或落盘失败一律返回 null，调用方退回原来的下发路径，绝不因为代存挂了就不交付。
 */
async function persistVideoFromUrl({ user, url, headers, prompt, canvasProjectId }) {
  try {
    if (!user || !canvasProjectId || !url) return null
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(120 * 1000) })
    if (!res.ok) throw new Error(`取视频字节失败(${res.status})`)
    const buffer = Buffer.from(await res.arrayBuffer())
    if (!buffer.length) throw new Error('视频内容为空')
    return await persistGeneratedMedia({ user, buffer, mime: res.headers.get('content-type') || 'video/mp4', prompt, canvasProjectId, prefix: 'vid' })
  } catch (error) {
    console.error(`[persist] 视频代存失败，退回原路径：${error && error.message ? error.message : error}`)
    return null
  }
}

async function fetchToBuffer(value) {
  if (/^data:/i.test(value)) {
    const comma = value.indexOf(',')
    return Buffer.from(value.slice(comma + 1), 'base64')
  }
  const res = await fetch(value)
  if (!res.ok) throw new Error(`下载远程资源失败: ${res.status} ${res.statusText}`)
  const arr = await res.arrayBuffer()
  return Buffer.from(arr)
}

/**
 * 按文件头嗅探图片 MIME。上游条目常不带 mime（normalizeImageItems 只给 {type,value}），
 * 靠扩展名猜更不可靠 —— 开头几个字节是唯一可信依据。认不出时按 PNG 兜底：
 * mime 错了只影响下载扩展名，字节无损。
 *
 * SVG（2026-11-12 补）：它是 **XML 文本**不是二进制魔数，所以单独判 —— 剥掉 BOM 与前导空白后
 * 以 `<?xml` 或 `<svg` 开头、且正文里确实出现 `<svg` 才算。这条必须放在二进制魔数判定**之前**：
 * 文本 `<svg` 的首字节 0x3C 不匹配任何图片魔数，过去会一路兜底成 image/png，导致 SVG 产物
 * 存成 png 的 mime（浏览器拿 `<img>` 加载会失败，下载扩展名也错）。
 * 只认前 2KB：SVG 声明区可能带注释/DOCTYPE，但 `<svg` 一定在很前面；扫全文对超大文本是浪费。
 */
function sniffImageMime(buffer, hint) {
  const declared = String(hint || '')
  if (/^image\//i.test(declared)) return declared
  const head = Buffer.isBuffer(buffer) ? buffer.subarray(0, 12) : Buffer.alloc(0)
  if (isSvgBuffer(buffer)) return 'image/svg+xml'
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg'
  if (head.length >= 2 && head[0] === 0x47 && head[1] === 0x49) return 'image/gif'
  if (head.length >= 2 && head[0] === 0x89 && head[1] === 0x50) return 'image/png'
  if (head.length >= 12 && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (head.length >= 12 && head.subarray(4, 12).toString('ascii').startsWith('ftyp')) return 'image/avif'
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp'
  return 'image/png'
}

/** 是不是 SVG 文本（剥 BOM/前导空白后以 `<?xml` 或 `<svg` 起头，且正文含 `<svg`）。 */
function isSvgBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false
  // 只看前 2KB：`<svg` 必然出现在声明区之内，扫全文对超大文本是浪费。
  const text = buffer.subarray(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trimStart()
  if (!text.startsWith('<?xml') && !text.startsWith('<svg')) return false
  // 防误判：`<?xml` 也可能是别的 XML（如 plist），必须有 `<svg` 才算。
  return /<svg[\s>]/i.test(buffer.subarray(0, 4096).toString('utf8'))
}

/**
 * 读像素尺寸（sharp 只解析文件头、不解码全图）。sharp 缺失或格式不支持时返回 0/0，前端退回节点自身尺寸。
 *
 * SVG 走独立分支（2026-11-12）：sharp 默认不带 librsvg，读 SVG 会直接抛错；
 * 而 SVG 本身就是文本，正则解析 `width`/`height` 属性或 `viewBox` 即可 —— 不引入任何依赖。
 */
async function readImageSize(buffer) {
  if (isSvgBuffer(buffer)) return readSvgSize(buffer)
  if (!sharp) return { width: 0, height: 0 }
  try {
    const meta = await sharp(buffer).metadata()
    return { width: Number(meta.width) || 0, height: Number(meta.height) || 0 }
  } catch {
    return { width: 0, height: 0 }
  }
}

/**
 * 从 SVG 文本里读宽高：优先 `<svg>` 的 width/height 属性，缺了用 viewBox 的第三、四位。
 * 属性值可能带单位（`100px` / `10cm`），只取数值部分；`%` 这类相对值不可解析 → 视作缺失。
 * 两者都拿不到返回 0/0（调用方按节点自身尺寸兜底，绝不编一个假尺寸）。
 */
function readSvgSize(buffer) {
  const text = buffer.subarray(0, 4096).toString('utf8')
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0] || ''
  const parseAttr = (name) => {
    const m = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag)
    if (!m) return 0
    const raw = m[1].trim()
    // 百分比/em 等相对单位无法还原成像素，视作缺失。
    if (/%|em\b|rem\b|ex\b/i.test(raw)) return 0
    const value = Number.parseFloat(raw)
    return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  }
  let width = parseAttr('width')
  let height = parseAttr('height')
  if ((!width || !height)) {
    const box = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(tag)
    if (box) {
      const parts = box[1].trim().split(/[\s,]+/).map(Number)
      if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3])) {
        if (!width && parts[2] > 0) width = Math.round(parts[2])
        if (!height && parts[3] > 0) height = Math.round(parts[3])
      }
    }
  }
  return { width, height }
}

function resolveGenerationTarget(body, user, canvasId, cap) {
  if (!canvasId || !canEditCanvas(canvasId, user)) {
    const error = new Error('没有该项目的编辑权限')
    error.status = 403
    throw error
  }
  const capLabel = cap === 'audio' ? '音频' : cap === 'video' ? '视频' : '图像'
  const stored = body.providerId ? revealProvider(String(body.providerId)) : firstUsableProvider(cap)
  if (!stored) {
    const error = new Error(`还没有可用的${capLabel}模型站点，请在项目根目录的 data/providers.json（或 .env）中配置 AI_API_KEY 等凭据后重试。`)
    error.status = 400
    throw error
  }
  if (stored.enabled === false) {
    const error = new Error('该站点已禁用')
    error.status = 400
    throw error
  }
  const model = String(body.model || '').trim() || (stored.models || []).find((m) => (m.caps || []).includes(cap))?.model || ''
  if (!model) {
    const error = new Error(`该站点没有配置${capLabel}模型`)
    error.status = 400
    throw error
  }
  return { stored, model }
}

// providers.json 里各渠道的 base_url 口径不一致：openaiCompat / vendorD 只写到域名，
// 而 agnes 直接写到了 `.../v1`。本文件所有调用点都按 `${base}/v1/xxx` 拼接，
// 若 base_url 已含 /v1 就会拼成 `/v1/v1/xxx`，上游返回
// 「Invalid URL (POST /v1/v1/responses)」——表现为该渠道文本链路整体不可用。
// 这里统一剥掉尾部 /v1（与前端 buildApiUrl 的口径对齐）。
function openaiCompatBase(provider) {
  return String(provider.base_url || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '')
}

// 上游返回 Cloudflare/Nginx 类 HTML 错误页时，透传原文只会让前端显示一坨标签。
// 归不了类的也**不再把渠道名与原始话术拼给用户**（商业化口径：内部词与上游原文不进结果卡），
// 只给中性文案；渠道名与原文进服务端日志供排查。
// CF 判定源站的那一族英文原句（520/522/524…）同样在这里归类，见 server/upstreamFailure.js ——
// 代理路由（浏览器直连渠道收口到本机出站）走的是同一份判据，两边口径不会各写一套。
function upstreamErrorMessage(label, status, text) {
  const raw = String(text || '')
  const described = describeUpstreamFailure(label, status, raw)
  if (described) return described
  console.warn(`[generate] 上游失败 label=${String(label || '').trim()} status=${status} detail=${raw.slice(0, 300)}`)
  return '服务暂时不可用，请稍后重试或换个模型'
}

// 生图是长任务（实测 25–75s），但上游偶发「连接被掐后既不返回也不断开」，
// 表现为请求永久挂起。这里给一个宽裕上限，超时即失败 → 交给上层故障转移换渠道。
const IMAGE_FETCH_TIMEOUT_MS = 12 * 60 * 1000

/**
 * 把「调用方给的取消信号」与「本请求自带的超时」合成一个：任一触发就 abort。
 *
 * 为什么必须有：任务化之后用户点「停止」要真的掐掉上游 —— 这些中转站是**预扣额度、出图成功才结算**，
 * 不掐就等于「点了停止还照样扣钱」。而下面这些函数原本只带自己的 `AbortSignal.timeout(...)`，
 * 接不到外部取消，所以统一走这个合成器（超时行为一字不变，只是多挂一条可取消的支路）。
 */
function withCancelSignal(externalSignal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs)
  return externalSignal ? AbortSignal.any([timer, externalSignal]) : timer
}
// 异步生图渠道（如 toapis）提交后只返回任务 ID，需要轮询任务状态取图。
const IMAGE_TASK_POLL_MS = 3000
const IMAGE_TASK_TIMEOUT_MS = 12 * 60 * 1000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 把各种「图片条目」统一成 { type: 'b64' | 'url', value }；无法识别的丢弃。 */
function normalizeImageItems(data) {
  return (Array.isArray(data) ? data : [])
    .map((item) => {
      if (typeof item === 'string') return item ? { type: 'url', value: item } : null
      if (!item || typeof item !== 'object') return null
      if (item.b64_json) return { type: 'b64', value: item.b64_json }
      const url = typeof item.url === 'string' ? item.url : typeof item.image_url === 'string' ? item.image_url : item.image_url && item.image_url.url
      return url ? { type: 'url', value: url } : null
    })
    .filter(Boolean)
}

// toapis 这类渠道的 size 是「画面比例」（1:1 / 16:9 …），分辨率档位由 resolution（1K/2K/4K）单独指定；
// 而我们的画布尺寸选择器会先把比例算成像素（如 16:9 → 1536x864），这里需要还原成比例。
const RATIO_SIZE_CANDIDATES = ['1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '21:9']

function gcd(a, b) {
  return b ? gcd(b, a % b) : a
}

/** 像素尺寸 → 上游支持的最接近的「宽:高」比例；输入已不是像素时原样返回。 */
function toRatioSize(size) {
  const value = String(size || '').trim()
  const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(value)
  if (!m) return value
  const w = Number(m[1])
  const h = Number(m[2])
  if (!w || !h) return value
  const g = gcd(w, h) || 1
  const ratio = `${w / g}:${h / g}`
  if (RATIO_SIZE_CANDIDATES.includes(ratio)) return ratio
  // 像素被对齐到 16 的倍数后可能得不到整齐比例（如 1536×864 之外的组合），
  // 这时按「长边/短边」取最接近的支持比例，避免上游因比例不合法直接报错。
  const target = w / h
  return RATIO_SIZE_CANDIDATES.map((item) => {
    const [rw, rh] = item.split(':').map(Number)
    return { item, diff: Math.abs(rw / rh - target) }
  }).sort((a, b) => a.diff - b.diff)[0].item
}

/**
 * 异步生图渠道：提交返回 { id, status: 'pending' }，需轮询 /v1/images/generations/:id
 * 直到 completed，再从 result.data 读图片 URL。
 */
async function pollImageTask(provider, taskId, label, signal) {
  const url = `${openaiCompatBase(provider)}/v1/images/generations/${encodeURIComponent(taskId)}`
  const deadline = Date.now() + IMAGE_TASK_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { name: 'AbortError' })
    await sleep(IMAGE_TASK_POLL_MS)
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${provider.api_key}` },
      signal: withCancelSignal(signal, 60 * 1000),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(upstreamErrorMessage(label, res.status, text))
    }
    const payload = await res.json()
    const status = String(payload.status || '').toLowerCase()
    if (['completed', 'succeeded', 'success'].includes(status)) {
      const images = normalizeImageItems(payload.result && payload.result.data ? payload.result.data : payload.data)
      if (images.length) return images
      throw new Error(`${label} 生图任务已完成但没有返回图片`)
    }
    if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
      const detail = payload.error && (payload.error.message || payload.error)
      throw new Error(`${label} 生图任务失败：${detail ? String(detail).slice(0, 300) : '未知错误'}`)
    }
  }
  throw new Error(`${label} 生图任务超时（超过 ${Math.round(IMAGE_TASK_TIMEOUT_MS / 1000)}s 未完成）`)
}

// openaiCompat 系渠道（openaiCompat.ai / orbitlink.me 等分发域名）的 gemini 图像模型：**必须发像素 size**。
//
// 2026-10-27 本机实测（ai.orbitlink.me，gemini-nano-banana-2.1 / -2.1-4k，`/v1/images/generations`）：
// - 像素 size 稳定按比例出图：1152x2048 → 1536x2752(9:16)、1360x2048 → 1696x2528(2:3)、
//   2880x2880 → 4096x4096、2160x3840 → 3072x5504，比例一次都没走样；
// - 比例串 size **不可靠**：传 "9:16" 出 2752x1536（横图）、传 "16:9" 出 1792x2400（竖图）、
//   传 "1:1" 也出 2752x1536 —— 同一模型多次复测结果还在变（该站是「智能路由」，同一模型名背后
//   挂着多个上游，各上游对比例串的解释互不一致）。
// 商家自己的口径也一致：自定义尺寸用 OpenAI 生图格式在 size 里写像素（如 "1024x1024"）。
//
// 所以这里**不再**把 gemini 图像模型整渠道切成比例串（2026-09-21 那版之所以那么写，是因为当时
// 样本里有「像素被砍半」的记录；现在按模型名区分反而制造了最大的一类错图）。
// 保留 `imageSizeFormat: "ratio"` 这条显式开关——它服务的是 toapis 那种「异步任务 + 只认比例」
// 的协议，与「模型名里带 gemini」无关，别混为一谈。
function needsRatioSize(provider, model) {
  if (String(provider.imageSizeFormat || '').toLowerCase() === 'ratio') return true
  return false
}

async function openaiImageGenerate(provider, model, { prompt, size, n, quality, resolution, background, outputFormat, signal }) {
  const url = `${openaiCompatBase(provider)}/v1/images/generations`
  const label = provider.name || provider.id || '上游'
  // 只有渠道本身标了 imageSizeFormat:"ratio"（toapis 那类异步协议）才转比例串；
  // 其余（含 openaiCompat 的 gemini 图像模型）一律原样发像素 size。
  const ratioMode = needsRatioSize(provider, model)
  // auto / 空 = 用户没定比例 ⇒ **不发 size 字段**，由模型按提示词自己决定（历史上这里兜 1:1，
  // 把「auto」这个选项变成了一个假的，见 server/sizeArg.js）。
  const givenSize = explicitSize(size)
  const requestSize = ratioMode ? toRatioSize(givenSize) : givenSize
  if (!requestSize) console.log(`[generate] ${label} ${model} size=auto → 不发 size，比例交由模型按提示词决定`)
  else if (ratioMode && requestSize !== givenSize) console.log(`[generate] ${label} ${model} size 像素→比例：${givenSize} → ${requestSize}`)
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.api_key}` },
    body: JSON.stringify({
      model,
      prompt,
      ...(requestSize ? { size: requestSize } : {}),
      n: n || 1,
      ...(quality ? { quality } : {}),
      ...(resolution ? { resolution } : {}),
      ...(background ? { background } : {}),
      ...(outputFormat ? { output_format: outputFormat } : {}),
    }),
    signal: withCancelSignal(signal, IMAGE_FETCH_TIMEOUT_MS),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(upstreamErrorMessage(label, res.status, text))
  }
  const payload = await res.json()
  const direct = normalizeImageItems(payload.data)
  if (direct.length) return direct
  // 异步任务形态：本轮只有任务 id（object 含 task 或带 status 字段）→ 轮询取图。
  // 标准同步渠道不会命中这里，行为不变。
  const taskId = payload && (payload.id || payload.task_id || payload.taskId)
  const looksLikeTask = payload && taskId && (String(payload.object || '').toLowerCase().includes('task') || payload.status)
  if (looksLikeTask) return pollImageTask(provider, taskId, label, signal)
  return []
}

// 参考图最大 10MB：toapis 上传接口的硬限制，超了上游会 400，这里提前给出可读提示。
const REFERENCE_IMAGE_MAX_BYTES = 10 * 1024 * 1024
// JPEG 画质下限：宁可尺寸小一点，也不把参考图压糊（再低就会明显影响生图质量）。
const REFERENCE_JPEG_MIN_QUALITY = 80

/**
 * 该类渠道（imageSizeFormat: "ratio"，目前是 toapis）没有 multipart /images/edits：
 * 参考图必须先用上传接口换成公开 URL，再走同一个生成接口的 reference_images。
 * 生成接口已不支持 base64，所以这一步绕不过去。
 */
function isReferenceImageProvider(provider) {
  return String(provider.imageSizeFormat || '').toLowerCase() === 'ratio'
}

/**
 * 按上游 base_url 找出「异步任务 + 比例 size」的渠道（imageSizeFormat: "ratio"）。
 * 代理层（/api/proxy）用它判断直连生图要不要补「像素转比例 + 轮询取图」。
 */
function findAsyncImageProviderByBaseUrl(baseUrl) {
  const normalize = (value) => String(value || '').trim().replace(/\/+$/, '').toLowerCase()
  const target = normalize(baseUrl)
  if (!target) return null
  // 注意：这里用 engineCatalog 的 allProviders()（本文件已导入），
  // 不能像 aiGateway 那样用它的内部 openaiCompatProviders()——那会 ReferenceError。
  const provider = allProviders().find((p) => p.enabled !== false && p.api_key
    && String(p.protocol || 'openai-compat').toLowerCase() === 'openai-compat'
    && normalize(p.base_url) === target)
  return provider && isReferenceImageProvider(provider) ? provider : null
}

/**
 * 把参考图压到 10MB 以内（toapis 上传接口硬限制）。
 * 策略：无透明通道 → 只转 JPEG（画质优先，不动尺寸）；仍超限 → 逐级降分辨率再降画质。
 * 有透明通道 → 先保 PNG 降分辨率（避免转 JPEG 丢透明）；实在压不进才退化成 JPEG。
 */
/**
 * webp 转 PNG 的体积阈值：超过就改用高质量 JPEG（gflow 同样认）。
 * 1.5MB 是经验值——参考图经隧道上行，PNG 无压缩优势时不必死守无损。
 */
const WEBP_TRANSCODE_PNG_LIMIT = 1.5 * 1024 * 1024

/**
 * 参考图 webp → PNG 兜底（2026-12-11 实测定位）。
 *
 * 为什么必须真转码而不是只改 multipart 的 mime/扩展名：本机 Flow（gflow）图生图把参考图交给
 * Flow 页面自己的上传框，页面按**文件字节**判格式 —— 给 webp 字节它就不发上传请求，60 秒后
 * gflow 返回 media-upload-rejected（upload="image0-xxx.webp"）。同一张图转 jpg 立刻 200。
 *
 * 判定：文件头 RIFF....WEBP，或调用方给的 mime 是 image/webp。
 * 失败（sharp 缺失 / 解析不了）一律返回 null 由调用方降级为原字节 —— 兜底不能变成新失败点。
 * @returns {Promise<{data: Buffer, mime: string} | null>} 命中并转换成功才返回
 */
async function transcodeWebpToPng(buffer, label) {
  if (!buffer || buffer.length < 12) return null
  const isRiff = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'
  if (!isRiff) return null
  if (!sharp) {
    console.warn(`[generate] 参考图是 webp 但服务端缺 sharp，无法转码，按原字节发送（${label}）`)
    return null
  }
  try {
    // 带 alpha 的一律 PNG；不带 alpha 也用 PNG（无损、上游最认），不冒险转 JPEG。
    // 但 PNG 体积可能是 webp 的 ~10 倍（实测 193KB→1.85MB），所以不带 alpha 且超过阈值时
    // 退一步用高质量 JPEG：gflow 的 magic 判定 JPEG 同样认（FF D8 FF），体积能小一个量级。
    const meta = await sharp(buffer).metadata()
    const hasAlpha = Boolean(meta.hasAlpha)
    let out
    let mime = 'image/png'
    if (hasAlpha) {
      out = await sharp(buffer).png({ compressionLevel: 9 }).toBuffer()
    } else {
      const asPng = await sharp(buffer).png({ compressionLevel: 9 }).toBuffer()
      if (asPng.length <= WEBP_TRANSCODE_PNG_LIMIT) {
        out = asPng
      } else {
        out = await sharp(buffer).jpeg({ quality: 95, mozjpeg: true }).toBuffer()
        mime = 'image/jpeg'
      }
    }
    console.warn(`[generate] webp→${mime === 'image/png' ? 'png' : 'jpeg'} 转换 原=${buffer.length}B 新=${out.length}B（${label}）`)
    return { data: out, mime }
  } catch (e) {
    console.warn(`[generate] webp→png 转换失败，按原字节发送（${label}）：${e && e.message ? e.message : e}`)
    return null
  }
}

async function fitReferenceImage(buffer, label) {
  const mb = (n) => (n / 1024 / 1024).toFixed(1) + 'MB'
  if (!buffer || !buffer.length) throw new Error(`${label} 参考图为空`)
  // webp 兜底（2026-12-11）：部分上游（本机 Flow gflow）把参考图交给页面自己的上传框，
  // 对 webp 根本不发上传请求 → 60s 后 media-upload-rejected。这类渠道按字节判格式，
  // 只改 multipart 的 mime/文件名没用，必须真转码。转换失败降级原字节（不能让请求挂在这）。
  const transcoded = await transcodeWebpToPng(buffer, label)
  if (transcoded) return transcoded
  if (buffer.length <= REFERENCE_IMAGE_MAX_BYTES) return { data: buffer, mime: 'image/png' }
  if (!sharp) {
    throw new Error(`${label} 参考图 ${mb(buffer.length)} 超过 10MB 上限，且服务端缺少图像处理依赖（sharp），无法自动压缩`)
  }
  let meta
  try { meta = await sharp(buffer).metadata() } catch { throw new Error(`${label} 参考图无法解析，请换一张图片`) }
  const width = Number(meta.width) || 1024
  const hasAlpha = Boolean(meta.hasAlpha)

  // 压缩原则：① ≤10MB 的原图一律不动（保持原始画质，见函数开头）；
  // ② 超限后优先「只转格式、不动尺寸」，画质从高往低试；
  // ③ 画质降到下限仍超限才肯缩小尺寸（宁可尺寸小一点，也不要糊）；
  // ④ 画质不低于 REFERENCE_JPEG_MIN_QUALITY，避免压得太狠。
  const plans = []
  if (!hasAlpha) {
    for (const quality of [95, 92, 88, 85, 82, REFERENCE_JPEG_MIN_QUALITY]) plans.push({ format: 'jpeg', quality, scale: 1 })
    for (const scale of [0.9, 0.8, 0.7, 0.5]) for (const quality of [88, 82]) plans.push({ format: 'jpeg', quality, scale })
  } else {
    for (const scale of [1, 0.9, 0.8, 0.7, 0.5]) plans.push({ format: 'png', scale })
    // 兜底：实在压不进 10MB 才牺牲透明通道转 JPEG
    for (const scale of [0.7, 0.5]) plans.push({ format: 'jpeg', quality: 88, scale })
  }

  for (const plan of plans) {
    const image = sharp(buffer)
    if (plan.scale < 1) {
      const target = Math.max(1, Math.round((width * plan.scale) / 2) * 2)
      image.resize({ width: target })
    }
    const out = plan.format === 'jpeg'
      ? await image.jpeg({ quality: plan.quality, mozjpeg: true }).toBuffer()
      : await image.png({ compressionLevel: 9, palette: true }).toBuffer()
    if (out.length <= REFERENCE_IMAGE_MAX_BYTES) {
      console.warn(`[generate] 参考图 ${mb(buffer.length)} → ${mb(out.length)}（${plan.format}${plan.scale < 1 ? ' 缩放 ' + plan.scale : ''}${plan.quality ? ' 质量 ' + plan.quality : ''}）`)
      return { data: out, mime: plan.format === 'jpeg' ? 'image/jpeg' : 'image/png' }
    }
  }
  throw new Error(`${label} 参考图 ${mb(buffer.length)} 压缩后仍超过 10MB，请换一张更小的图片`)
}

async function uploadReferenceImage(provider, buffer, mime, label, signal) {
  const fitted = await fitReferenceImage(buffer, label)
  const bufferOut = fitted.data
  const type = fitted.mime || (String(mime || '').toLowerCase().includes('jpeg') ? 'image/jpeg' : 'image/png')
  const form = new FormData()
  form.append('file', new Blob([bufferOut], { type }), type === 'image/jpeg' ? 'reference.jpg' : 'reference.png')
  const res = await fetch(`${openaiCompatBase(provider)}/v1/uploads/images`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.api_key}` },
    body: form,
    signal: withCancelSignal(signal, 120 * 1000),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(upstreamErrorMessage(label, res.status, text))
  }
  const payload = await res.json()
  const url = payload && payload.data && payload.data.url
  if (!url) throw new Error(`${label} 上传参考图成功但未返回 URL`)
  return url
}

/** 图生图（参考图走 URL）：上传 → 生成接口带 reference_images → 异步则轮询取图。 */
async function openaiReferenceImageGenerate(provider, model, { prompt, size, n, quality, resolution, background, inputs, signal }) {
  const label = provider.name || provider.id || '上游'
  const urls = []
  for (const input of inputs || []) {
    urls.push(await uploadReferenceImage(provider, input.buffer, input.mime, label, signal))
  }
  // 与 openaiImageGenerate 同一口径：auto / 空 ⇒ 不发 size（这条是给带 reference_images 的
  // 异步渠道用的，它们普遍认比例串，所以只做像素→比例换算，不再兜 1:1）。
  const requestSize = toRatioSize(explicitSize(size))
  const res = await fetch(`${openaiCompatBase(provider)}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.api_key}` },
    body: JSON.stringify({
      model,
      prompt,
      ...(requestSize ? { size: requestSize } : {}),
      n: n || 1,
      reference_images: urls,
      ...(quality ? { quality } : {}),
      ...(resolution ? { resolution } : {}),
      ...(background ? { background } : {}),
    }),
    signal: withCancelSignal(signal, IMAGE_FETCH_TIMEOUT_MS),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(upstreamErrorMessage(label, res.status, text))
  }
  const payload = await res.json()
  const direct = normalizeImageItems(payload.data)
  if (direct.length) return direct
  const taskId = payload && (payload.id || payload.task_id || payload.taskId)
  const looksLikeTask = payload && taskId && (String(payload.object || '').toLowerCase().includes('task') || payload.status)
  if (looksLikeTask) return pollImageTask(provider, taskId, label, signal)
  return []
}

/**
 * edits multipart 用的参考图兜底：webp → PNG（2026-12-11）。
 *
 * `openaiImageEdit` 这条分支**不走** fitReferenceImage（它只在 uploadReferenceImage 那条
 * ratio 渠道用），所以 webp 会原样进 multipart。上游按字节判格式时（本机 Flow gflow）就会拒收。
 * 这里只做格式兜底、不做体积压缩（体积那条仍归 fitReferenceImage 管）。
 * @returns {Promise<{buffer: Buffer, mime: string}>}
 */
async function ensurePngEditInput(input, label) {
  if (!input || !input.buffer) return input || { buffer: Buffer.alloc(0), mime: 'image/png' }
  // 注意：transcodeWebpToPng 返回的是 { data, mime }（fitReferenceImage 的口径），
  // 这里必须换成 { buffer, mime }，否则 new Blob([undefined]) 会把字面量 "undefined" 塞进 multipart。
  const converted = await transcodeWebpToPng(input.buffer, label || 'edits')
  if (converted && converted.data) return { buffer: converted.data, mime: converted.mime || 'image/png' }
  return { buffer: input.buffer, mime: input.mime || 'image/png' }
}

async function openaiImageEdit(provider, model, { prompt, size, n, quality, resolution, background, outputFormat, signal }, inputs, mask) {
  const url = `${openaiCompatBase(provider)}/v1/images/edits`
  const label = provider.name || provider.id || '上游'
  const form = new FormData()
  // webp 兜底（2026-12-11）：这条分支过去把原字节直接塞进 multipart —— 上游按字节判格式时
  // （本机 Flow gflow 就是），webp 会被页面拒收、60s 后报 media-upload-rejected。
  // 只改 mime/文件名没用，必须真转码；失败降级原字节（不让兜底变成新失败点）。
  const first = await ensurePngEditInput(inputs[0], label)
  form.append('image', new Blob([first.buffer], { type: first.mime || 'image/png' }), first.mime === 'image/jpeg' ? 'image.jpg' : 'image.png')
  form.append('prompt', prompt)
  if (model) form.append('model', model)
  if (n) form.append('n', String(n))
  if (size) form.append('size', size)
  // 画质档位（low/medium/high）：网关轨过去在这里丢过 —— 前端选了「高」，服务端没往下传，
  // 上游永远按自己的默认档出图（2026-11-05 查实：runGatewayImageGeneration 只传 prompt/size/n/resolution）。
  if (quality) form.append('quality', quality)
  if (resolution) form.append('resolution', resolution)
  if (background) form.append('background', background)
  if (outputFormat) form.append('output_format', outputFormat)
  // 蒙版（局部修改）：OpenAI 约定透明区域=要重绘的区域。mask 与 image 同尺寸由前端保证。
  // 上游不认 mask 时一般忽略该字段（不报错），表现为退化为普通整图编辑 —— 与不带蒙版等价。
  if (mask && mask.buffer) form.append('mask', new Blob([mask.buffer], { type: mask.mime || 'image/png' }), 'mask.png')
  for (let i = 1; i < inputs.length; i++) {
    const ref = await ensurePngEditInput(inputs[i], label)
    form.append('image', new Blob([ref.buffer], { type: ref.mime || 'image/png' }), `ref-${i}.png`)
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.api_key}` },
    body: form,
    // 这条以前**完全没有超时也没有取消**（其他几条都有 240s）；补上取消的同时把超时对齐，
    // 否则图生图可以无限挂着。行为差异只有一处：超过 240s 的 edits 现在会明确报错而不是永远不返回。
    signal: withCancelSignal(signal, IMAGE_FETCH_TIMEOUT_MS),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(upstreamErrorMessage(label, res.status, text))
  }
  const payload = await res.json()
  // 蒙版结果的就地合成统一在 runGatewayImageEdits 的结果层做（网关三个上游分支共用一处，
  // 避免 openaiImageEdit 内部合一遍、ratio/小浣熊分支又漏一遍的双轨不一致）。
  return (payload.data || []).map((item) => (item.b64_json ? { type: 'b64', value: item.b64_json } : { type: 'url', value: item.url }))
}

async function openaiTextGenerate(provider, model, messages, { temperature } = {}) {
  const url = `${openaiCompatBase(provider)}/v1/chat/completions`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.api_key}` },
    body: JSON.stringify({ model, messages, temperature: Number.isFinite(temperature) ? temperature : 0.7 }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`文本生成接口错误(${res.status}): ${text.slice(0, 300)}`)
  }
  const payload = await res.json()
  return payload.choices?.[0]?.message?.content || ''
}

/** 带 HTTP 状态码的错误（`fail()` 与任务表都按 `error.status` 取码）。 */
function httpError(message, status) {
  return Object.assign(new Error(message), { status })
}

/**
 * 本地引擎在「还没开始干活」就能判掉的错：提示词空、模式不支持、8001 正被视频占着。
 *
 * 单独成函数是为了让 `/api/canvas/generate/async` 能在**提交任务之前**跑一遍 ——
 * 否则这些参数错会变成一个必然失败的任务，等到前端第一次轮询才报出来，
 * 既倒退反馈时机又在任务表里留一条垃圾记录到 TTL。
 */
function comfyGeneratePreflight(body) {
  const mode = String(body.mode || 't2i')
  if (!String(body.prompt || '').trim()) throw httpError('请先填写提示词', 400)
  if (mode !== 't2i' && mode !== 'i2i') {
    throw httpError(`本地引擎暂不支持模式「${mode}」，目前只支持文生图 / 图生图。`, 400)
  }
  // 本地视频引擎（server/comfyVideo.js）与本地生图**共用 8001 那一个 ComfyUI 进程**，而 ComfyUI
  // 是单队列顺序执行：视频在飞时生图请求不会被拒，而是默默排在后面（一条 10 s 档实测 276 秒）。
  // 与其让用户对着转圈猜，不如在这里如实挡住 —— 视频最长 30 分钟，心跳也续不了那么久的空等。
  // 音频引擎（comfyAudio）加入后同一把闸三个方向都要拦（函数内惰性 require 防循环依赖）。
  if (require('./comfyVideo').isVideoBusy()) {
    throw httpError('本地引擎正在出视频（8001 同一时刻只跑一个重型任务），请等这条视频结束后再生图。', 409)
  }
  if (require('./comfyAudio').isAudioBusy()) {
    throw httpError('本地引擎正在生成音频（8001 同一时刻只跑一个重型任务），请等这条音频结束后再生图。', 409)
  }
  if (require('./comfyTTS').isTtsBusy()) {
    throw httpError('本地引擎正在生成配音/对话（8002），请等这条 TTS 结束后再生图。', 409)
  }
  return mode
}

/**
 * 本地 ComfyUI 生图的「干活部分」（`body.platform === 'comfy'`）：校验 → 驱动 8001 工作流 →
 * 落盘 → 回 `{ results, meta }`。**不做 HTTP 回包** —— 同步 handler 与
 * `/api/canvas/generate/async` 任务共用这一份，两条路的校验与落盘口径不会漂移。
 *
 * 取消（2026-10-11 用户点名「停止也要把本地生成停掉」）：`opts.signal` 一路透到 comfy.js 的等待循环，
 * abort 时**按 prompt_id 定点掐**（`comfy.js` 的 `cancelRun` → ComfyUI `POST /api/jobs/<id>/cancel`）。
 * 刻意不用全局 `/interrupt`：8001 上可以同时排着好几条 prompt（生图没有并发闸，D2 乙），全局掐会把
 * 别的节点正在跑的那条误伤掉。掐的只是 ComfyUI 队列里的一个作业，**不碰实例进程生命周期**，
 * 所以 AGENTS §1.3 关于 `comfyActiveRuns` / 闲置回收的那条警告在这里不构成阻碍。
 *
 * 与云端渠道的区别：**不经 providers.json、不走 resolveGenerationTarget**；落盘刻意复用与云端
 * 完全一致的目录与命名（ensureCanvasOutputFolder + saveResultNode），前端拿到的 results 结构
 * 与云端路径一字不差，画布侧不需要为本地引擎写第二套处理。
 */
async function runComfyGenerate(body, user, canvasId, opts = {}) {
  const comfyGen = require('./comfyGen')
  const mode = comfyGeneratePreflight(body)
  const prompt = String(body.prompt || '').trim()

  // 参考图两种来源：① inputNodeIds → 画布节点字节（服务端本就能读到）；② references → data URL 直传。
  // 本地链路允许直传 data URL，是因为浏览器够不到 ComfyUI，但也不需要先上传到任何中转站。
  const inputBuffers = []
  const inputNodeIds = Array.isArray(body.inputNodeIds) ? body.inputNodeIds.map(String) : []
  for (const id of inputNodeIds) {
    const node = getNode(id)
    const buffer = readBlob(id)
    const ownFile = !!node && (!node.ownerId || node.ownerId === user.id)
    if (!node || !buffer) continue
    if (!ownFile && !canViewCanvasMedia(id, user, canvasId)) continue
    inputBuffers.push({ buffer, mime: node.mime || 'application/octet-stream' })
  }
  for (const item of (Array.isArray(body.references) ? body.references : [])) {
    const value = typeof item === 'string' ? item : (item && item.dataUrl) || ''
    if (!value) continue
    try {
      inputBuffers.push({ buffer: await comfyGen.instance.decodeImage(value), mime: 'image/png' })
    } catch { /* 单张解不开就跳过；全失效时下面的校验会兜住 */ }
  }
  if (mode === 'i2i' && !inputBuffers.length) {
    throw httpError('图生图模式需要先上传一张参考图片', 400)
  }

  const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {}
  const { images, meta } = await comfyGen.generate({
    prompt,
    // 不传 size 时由 comfyGen 按 resolution 档位折算尺寸，再兜底 2K 方图
    size: params.size || body.size,
    // 档位透传：size 缺失（size=auto）时 comfyGen 用它选尺寸，避免一律出 2048 导致档位失效
    resolution: params.resolution || body.resolution,
    count: Math.max(1, Math.min(4, Number(params.n || body.n || 1))),
    seed: params.seed === undefined ? body.seed : params.seed,
    steps: params.steps === undefined ? body.steps : params.steps,
    // 项目侧 background 只透传 transparent；Qwen 原生 RGBA，这里翻成提示词约束
    transparent: String(params.background || body.background || '').toLowerCase() === 'transparent',
    // 全局避让条款（界面上叫「负面提示词」）。不叫 negativePrompt：那个形参喂的是工作流的
    // negative 条件口，而 cfg 锁死 1.0 时内核压根不求解负面条件，填了等于没填。
    avoidPrompt: params.avoidPrompt === undefined ? body.avoidPrompt : params.avoidPrompt,
    references: inputBuffers,
    // 任务化那条 run 闭包会把 generationJobs 的 signal 传进来；同步路径没有它（没人掐，行为同改造前）
    signal: opts.signal,
  })

  // 局部修改（蒙版）合成：本地引擎没有 mask 载体，前端把「原图 + 红色标注引导图」作为两张
  // 参考图发来（Toonflow imageInpaint 的同款做法），body.mask 是涂抹蒙版。生成后在服务端合成，
  // 区域外像素强制等于原图 —— 不依赖 Qwen 是否理解引导图。
  let maskBuffer = null
  if (body.mask) {
    maskBuffer = maskComposite.maskDataUrlToBuffer(body.mask)
    if (maskBuffer && inputBuffers.length && images.length) {
      for (let index = 0; index < images.length; index++) {
        try {
          const out = await maskComposite.applyMaskComposite(images[index], inputBuffers[0].buffer, maskBuffer)
          images[index] = out.buffer
        } catch (error) {
          console.error(`[comfyGen] 蒙版合成失败（第 ${index + 1} 张），退回未合成产物：${error && error.message ? error.message : error}`)
        }
      }
    }
  }

  // MCP 本地轨「统一不落盘」（2026-10-15 用户拍板）：opts.persist === false 时跳过本站资产落盘，
  // 把 comfyGen 的内存 buffer 原样回给调用方（b64 由上层组装）。注意这只关**本站**：
  // 模板末节点是 SaveImage，ComfyUI 永远把 PNG 写进它自己的 output 目录——那是 8001 的存储语义，
  // 画布 web 轨今天也一样，一期不换模板、不改 8001。
  // 刻意不复用 results 形状：persist 分支的字段（nodeId/url…）在非落盘语境下全是空的，
  // 同形反而诱使调用方去读不存在的 url——显式两形更安全。
  if (opts.persist === false) {
    return { images, meta, persisted: false }
  }
  const folder = ensureCanvasOutputFolder(user, canvasId)
  const safe = prompt.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'gen'
  const results = images.map((image, index) => ({
    ...saveResultNode({
      user,
      folder,
      name: `qwen21-${safe}-${index}.png`,
      mime: 'image/png',
      buffer: image.buffer,
      kind: 'image',
      prompt,
    }),
    // ⚠️ 尺寸与字节必须由服务端一并给出：落盘后字节不再经过浏览器，前端就没法再用
    // readImageMeta 读尺寸了（云端路径的 persistGeneratedImage 出于同一原因也这么做）。
    width: image.width,
    height: image.height,
    bytes: image.buffer.length,
    mime: 'image/png',
  }))
  return { results, meta }
}

/**
 * 本地引擎本次生成**实际会出**的档位（'1k' | '2k'），用于计价。
 *
 * 为什么要单独算：本地引擎会把请求尺寸吸附到 Qwen 原生档（comfyGen.snapToQwenNative），
 * 4K 请求实际只出长边 2752 的 2k 图、1K 请求出 1024 的 1k 图。计价若直接读请求里的档位字符串，
 * 就会出现「预估 ⚡2 实扣 3」这类不一致。这里复用同一个吸附函数预判，使预扣与实际出图同档。
 * 4K 落到 2k 是既定策略（模型原生上限 2752），所以 4K 也按 2k 计 —— 不多收。
 */
function resolveLocalChargeTier(body) {
  const comfyGen = require('./comfyGen')
  const params = body.params && typeof body.params === 'object' ? body.params : {}
  const size = params.size || body.size
  const resolution = params.resolution || body.resolution
  let dims = comfyGen.parseSize(size)
  if (!dims && resolution) {
    const value = String(resolution).trim().toUpperCase()
    if (value === '1K') dims = { width: 1024, height: 1024 }
    else if (value === '2K') dims = { width: 2048, height: 2048 }
    else if (value === '4K') dims = { width: 3840, height: 3840 }
  }
  if (!dims) return '2k' // 无尺寸也无档位：与 comfyGen 兜底 2048 一致
  try {
    const snapped = comfyGen.snapToQwenNative(dims.width, dims.height)
    return snapped.tier
  } catch {
    return '2k'
  }
}

/**
 * 同步入口：只负责心跳与回包。
 *
 * 本地引擎是「同步等 GPU 算完再一次性返回 JSON」的形态：4K 请求会被吸到 2K 原生档
 * （1792x2400，430 万像素），叠加默认 40 步与实例冷启动加载权重，整体远超 Cloudflare
 * 的 100~120 秒静默上限 —— 不续命就必被边缘掐成 524（实测见 httpHeartbeat 文件头）。
 */
async function handleComfyGenerate(res, { body, user, canvasId }) {
  const stopHeartbeat = startHeartbeat(res)
  const statStartedAt = Date.now()
  let charge = null
  try {
    // 积分预扣（2026-11-22 P0-2：同步 comfy 分支此前零扣费；P1-5：批量按张数乘价）。
    // ⚠️ 档位必须按「实际会出的图」算，不能直接信请求里的档位字符串：本地引擎会把请求尺寸
    //    吸附到 Qwen 原生档（4K → 长边 2752 的 2k 档；1K → 1024 的 1k 档），若按请求档位扣费，
    //    4K 会按 4k 收而实际出 2k 图（多扣），1K 在 size 缺失时会按 2k 收（也错）。
    //    这里用 comfyGen 同一个吸附函数预判，保证「预估 = 实际出图 = 实扣」三者同档。
    charge = prechargeSyncGeneration(user, {
      kind: 'image',
      model: String(body.model || 'local-comfyui::qwen-image-2.1'),
      resolution: resolveLocalChargeTier(body),
      n: body.n,
      reason: 'local-image',
    })
    const { results, meta } = await runComfyGenerate(body, user, canvasId)
    // 使用统计（2026-11-14）：本地同步生图，成功一笔。
    usageStats.record({
      userId: user && user.id, kind: 'image', detail: String(body.mode || 't2i') === 'i2i' ? 'i2i' : 'generate',
      model: String((meta && meta.model) || ''), channel: 'local-comfy',
      outcome: 'done', quantity: Math.max(1, results && results.length ? results.length : 1),
      durationMs: Date.now() - statStartedAt,
    })
    // 上游（本机 ComfyUI）已产出 = 成本已发生：结算
    settleSyncCharge(charge)
    // 心跳发过首字节后不能再走 ok()：res.json() 要设 Content-Type，那时会抛 ERR_HTTP_HEADERS_SENT。
    // 没发过（绝大多数情况）就照旧用 ok()，保住原有的 Content-Type / ETag / Content-Length 行为
    // —— sendJson 是裸 res.end(string)，台架实测会让快路径的响应丢掉 Content-Type。
    const payload = { results, model: meta.model, provider: 'local-comfyui', meta }
    if (res.headersSent) return sendJson(res, stopHeartbeat, { ok: true, ...payload })
    stopHeartbeat()
    return ok(res, payload)
  } catch (error) {
    stopHeartbeat()
    // 积分退款（P0-2）：本地生成失败 → 退冻结款（已结算则幂等跳过）
    refundSyncCharge(charge)
    // 使用统计：本地同步生图失败一笔（用户 2026-11-14 拍板：成败都记）。
    usageStats.record({
      userId: user && user.id, kind: 'image', channel: 'local-comfy', outcome: 'error',
      // 2026-12-09：失败也记模型名（此前留空，本地失败归不到任何模型，成功率只见成功不见失败）
      model: String(body.model || 'local-comfyui::qwen-image-2.1'),
      quantity: 1, durationMs: Date.now() - statStartedAt,
      error,
    })
    return fail(res, str(error.message || error), error.status || 502)
  }
}

async function handleCanvasGenerate(req, res) {
  const body = req.body || {}
  const user = req.auth.user
  const canvasId = String(body.canvasId || '')
  // 使用统计（2026-11-14）：同步直连渠道生图。model 落定（resolveGenerationTarget 之后）才开始记
  // —— 参数校验类的 400 不算「使用」；成功/失败各记一笔，duration 从请求进来起算。
  const stat = { startedAt: Date.now(), model: '', detail: String(body.mode || 't2i') === 'i2i' ? 'edit' : 'generate', quantity: 0 }
  let charge = null
  let releaseQuota = null
  try {
    // 本地 ComfyUI 生图（Qwen-Image 2.1）：直接驱动本机独立实例，不走 providers.json。
    // 实现在 handleComfyGenerate，生命周期与超分 V3 同一套（自动拉起 + 闲置回收）。
    if (String(body.platform || '').toLowerCase() === 'comfy') {
      // 本地引擎权限闸（P0-3）：/api/ai-tasks/generate 等入口不经路由层 guardLocalEngine，闸必须在函数内层
      if (!require('./credits.js').allows(user, 'localEngine')) return fail(res, '当前账号无本地引擎权限', 403)
      if (!require('./modelAccess.js').canUserUseModel(user, 'local-comfyui', 'qwen-image-2.1')) return fail(res, '当前账号无权使用该模型', 403)
      return await handleComfyGenerate(res, { body, user, canvasId })
    }
    const mode = String(body.mode || 't2i')
    const isAudio = body.outputKind === 'audio'
    const isVideo = !isAudio && ['t2v', 'i2v', 'v2v', 'ia2v'].includes(mode)
    const needsInput = !isAudio && ['i2i', 'i2v', 'v2v', 'ia2v'].includes(mode)
    const prompt = String(body.prompt || '').trim()
    if (!prompt && (!needsInput || isAudio)) {
      return fail(res, isAudio ? '请先填写要朗读的文字或音乐描述' : '请先填写提示词', 400)
    }
    const cap = isAudio ? 'audio' : isVideo ? 'video' : 'image'
    const { stored, model } = resolveGenerationTarget(body, user, canvasId, cap)
    stat.model = stored && stored.name && !/[（(][^（）()]+[）)]\s*$/.test(model) ? `${model}（${stored.name}）` : model
    // 云端引擎权限闸（P0-3）：同上，闸在函数内层
    if (!require('./credits.js').allows(user, 'cloudEngine')) return fail(res, '当前账号无云端生图权限', 403)
    if (stored && !stored.personal && !require('./modelAccess.js').canUserUseModel(user, stored.id, model)) {
      return fail(res, '当前账号无权使用该模型', 403)
    }
    const protocol = String(stored.protocol || '').toLowerCase()
    // 放行小浣熊：它是这条链路里唯一"非 OpenAI 形态但已实现"的上游，实现见 server/xhGen.js。
    // 文本生成（handleCanvasGenerateText）**不放行**它 —— 那边只有 openai-compat 的实现。
    if (protocol !== 'openai-compat' && protocol !== XH_PROTOCOL && protocol !== GEMINI_PROTOCOL) {
      return fail(res, `独立版暂不支持协议「${stored.protocol}」的在线调用；可改用 openai-compat 协议，或仅在 data/providers.json 中登记引擎以完成画布功能验证。`, 400)
    }
    if (isVideo) return fail(res, '独立版暂未内置视频生成引擎，请配置支持视频能力的 openai-compat 站点后重试。', 400)
    if (isAudio) return fail(res, '独立版暂未内置音频生成引擎，请配置支持音频能力的 openai-compat 站点后重试。', 400)

    const inputBuffers = []
    const inputNodeIds = Array.isArray(body.inputNodeIds) ? body.inputNodeIds.map(String) : []
    for (const id of inputNodeIds) {
      const node = getNode(id)
      const buffer = readBlob(id)
      const ownFile = !!node && (!node.ownerId || node.ownerId === user.id)
      if (!node || !buffer) continue
      if (!ownFile && !canViewCanvasMedia(id, user, canvasId)) continue
      inputBuffers.push({ buffer, mime: node.mime || 'application/octet-stream' })
    }

    if (mode === 'i2i' && inputBuffers.length === 0) {
      return fail(res, '图生图模式需要先上传一张参考图片', 400)
    }

    const folder = ensureCanvasOutputFolder(user, canvasId)
    const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {}
    // auto / 空 ⇒ 空串，下游三条链路（小浣熊 xhGen、openai 生成、openai 编辑）都按「不发 size」处理。
    // 历史上这里兜 1024x1024，等于在这条画布主路上把 auto 又按回方图。
    const size = explicitSize(params.size || body.size)
    const n = Math.max(1, Math.min(4, Number(params.n || body.n || 1)))
    // 画质档位：前端已归一成 low/medium/high；auto 在前端就不发，这里再兜一次空值 ⇒ 不传。
    const quality = String(params.quality || body.quality || '').trim().toLowerCase() || undefined
    const results = []
    const promptForName = prompt.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'gen'

    // nano3/Flow 全局限额闸（2026-12-11）：预扣之前 —— 已成功 + 在飞预占 + 本次 n > 上限 直接 429，
    // 不预扣、不烧上游。只按归一模型名 nano3 拦+计（口径一致），其它模型零影响；release 在 finally 撤销预占。
    releaseQuota = flowQuota.assertFlowQuota(model, n)

    // 积分预扣（P0-2）：批量按张数乘价（P1-5）。上游成功即结算；上游失败/落盘异常在 catch 退款。
    charge = prechargeSyncGeneration(user, { kind: 'image', model, resolution: params.size || body.size, n, reason: 'image', channelRefs: [stored.id, stored.name].filter(Boolean) })

    const resolution = String(params.resolution || body.resolution || '').trim() || undefined
    const background = String(params.background || body.background || '').trim() || undefined
    let images
    if (protocol === XH_PROTOCOL) {
      // 小浣熊两条差异：① 尺寸走它自己的 aspect-ratio / 正文像素两套体系（映射见 xhGen.buildSizeArgs，
      // 只支持 5 种比例）；② 图生图是「把参考图绑进本轮会话」，不是 multipart 编辑接口。
      images = mode === 'i2i' && inputBuffers.length
        ? await xhImageEdit(stored, model, { prompt, size, n }, inputBuffers)
        : await xhImageGenerate(stored, model, { prompt, size, n })
    } else if (protocol === GEMINI_PROTOCOL) {
      images = mode === 'i2i' && inputBuffers.length
        ? await geminiImageEdit(stored, model, { prompt, size, n, quality, resolution, background }, inputBuffers)
        : await geminiImageGenerate(stored, model, { prompt, size, n, quality, resolution, background })
    } else {
      images = mode === 'i2i' && inputBuffers.length
        ? await openaiImageEdit(stored, model, { prompt, size, n, quality }, inputBuffers)
        : await openaiImageGenerate(stored, model, { prompt, size, n, quality })
    }
    // 上游已出图 = 成本已发生：结算（此后落盘失败不再退款，幂等跳过）
    settleSyncCharge(charge)
    let i = 0
    for (const img of images) {
      const buffer = img.type === 'b64' ? Buffer.from(img.value, 'base64') : await fetchToBuffer(img.value)
      const node = saveResultNode({ user, folder, name: `gen-${promptForName}-${i++}.png`, mime: 'image/png', buffer, kind: 'image', prompt })
      results.push(node)
    }
    usageStats.record({
      userId: user && user.id, kind: 'image', detail: stat.detail, model: stat.model, channel: 'proxy',
      outcome: 'done', quantity: Math.max(1, images.length), durationMs: Date.now() - stat.startedAt,
    })
    return ok(res, { results, model, provider: stored.name })
  } catch (e) {
    const isQuotaReject = !!(e && e.code === 'flow_quota')
    // model 已落定才算一次真实使用（参数校验类 400 不记）；quantity=1 表示这次请求，不是张数。
    // 额度拒绝是我方业务 429，不算模型失败，也不记（否则污染成功率/健康度）。
    if (stat.model && !isQuotaReject) {
      usageStats.record({
        userId: user && user.id, kind: 'image', detail: stat.detail, model: stat.model, channel: 'proxy',
        outcome: 'error', quantity: 1, durationMs: Date.now() - stat.startedAt,
        error: e, // 失败归因（2026-12-09）
      })
    }
    // 上游额度/限流耗尽（非我方 assert）→ 记冷却（明确额度长冷却 / 瞬时报错短冷却），后续直接拒、不重试。
    if (!isQuotaReject) flowQuota.noteFailure(e, stat.model)
    // 积分退款（P0-2）：上游失败/异常 → 退冻结款（已结算则幂等跳过）
    refundSyncCharge(charge)
    return fail(res, str(e.message || e), e.status || 502)
  } finally {
    // 撤销本次在飞预占（成功/失败/早退都执行）。
    if (releaseQuota) releaseQuota()
  }
}

async function handleCanvasGenerateText(req, res) {
  const body = req.body || {}
  const user = req.auth.user
  const canvasId = String(body.canvasId || '')
  const prompt = String(body.prompt || '').trim()
  // 使用统计（2026-11-14）：文本生成记次数（token 不进指标 —— 用户拍板）。
  const stat = { startedAt: Date.now(), model: '' }
  let charge = null
  try {
    if (!canvasId || !canEditCanvas(canvasId, user)) return fail(res, '没有该项目的编辑权限', 403)
    if (!prompt) return fail(res, '请先填写提示词', 400)
    const { stored, model } = resolveGenerationTarget({ ...body, providerId: body.providerId }, user, canvasId, 'llm')
    stat.model = stored && stored.name && !/[（(][^（）()]+[）)]\s*$/.test(model) ? `${model}（${stored.name}）` : model
    const protocol = String(stored.protocol || '').toLowerCase()
    if (protocol !== 'openai-compat' && protocol !== GEMINI_PROTOCOL) {
      return fail(res, `独立版暂不支持协议「${stored.protocol}」的文本生成。`, 400)
    }
    // 云端引擎权限闸（P0-4）+ 积分预扣（按次计费，P0-2）
    if (!require('./credits.js').allows(user, 'cloudEngine')) return fail(res, '当前账号无云端对话权限', 403)
    if (stored && !stored.personal && !require('./modelAccess.js').canUserUseModel(user, stored.id, model)) {
      return fail(res, '当前账号无权使用该模型', 403)
    }
    charge = prechargeSyncGeneration(user, { kind: 'text', model, reason: 'text', channelRefs: [stored.id, stored.name].filter(Boolean) })
    const messages = [
      { role: 'system', content: String(body.systemPrompt || '你是专业的设计助手，回答简洁准确。') },
      { role: 'user', content: prompt },
    ]
    const text = protocol === GEMINI_PROTOCOL
      ? await geminiTextGenerate(stored, model, messages, { temperature: body.temperature })
      : await openaiTextGenerate(stored, model, messages, { temperature: body.temperature })
    settleSyncCharge(charge)
    usageStats.record({ userId: user && user.id, kind: 'text', model: stat.model, channel: 'proxy', outcome: 'done', quantity: 1, durationMs: Date.now() - stat.startedAt })
    const artifactId = randomUUID()
    return ok(res, { textResults: [{ artifactId, text, role: 'result', prompt }], model, provider: stored.name })
  } catch (e) {
    if (stat.model) {
      usageStats.record({ userId: user && user.id, kind: 'text', model: stat.model, channel: 'proxy', outcome: 'error', quantity: 1, durationMs: Date.now() - stat.startedAt, error: e })
    }
    refundSyncCharge(charge)
    return fail(res, str(e.message || e), e.status || 502)
  }
}

module.exports = {
  handleCanvasGenerate,
  handleCanvasGenerateText,
  runComfyGenerate,
  comfyGeneratePreflight,
  openaiCompatBase,
  openaiTextGenerate,
  openaiImageGenerate,
  openaiImageEdit,
  isReferenceImageProvider,
  findAsyncImageProviderByBaseUrl,
  openaiReferenceImageGenerate,
  // 代理层复用：直连路径也要能处理「比例 size + 异步任务」
  toRatioSize,
  pollImageTask,
  normalizeImageItems,
  fetchToBuffer,
  persistGeneratedImage,
  persistGeneratedMedia,
  persistVideoFromUrl,
  sniffMediaMime,
  // SVG 识别（2026-11-12）：嗅探与尺寸解析拆开导出，供用例钉住「文本格式不误判成 png」。
  sniffImageMime,
  readImageSize,
  isSvgBuffer,
  // 参考图预处理（webp→png 兜底 + 超限压缩）：导出供台架验证，不改调用行为。
  fitReferenceImage,
}
