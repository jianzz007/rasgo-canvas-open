// 通用上游转发代理：前端渠道（自定义轨）请求外部 API 时浏览器会被 CORS 拦截，
// 统一改走本服务端 /api/proxy?url=<encoded 上游完整 URL>，由 Node 转发（服务端无 CORS 概念）。
// 安全：挂在 requireAuth 之后（cookie 会话），仅本机/可信访问者可用；协议白名单 http/https。
// 说明：单机自托管应用，允许转发到任意 host（含本地其他端口的服务，如 ComfyUI）。
const express = require('express')
const dns = require('node:dns').promises
const net = require('node:net')
const { Readable } = require('node:stream')

const auth = require('./auth')
const { findAsyncImageProviderByBaseUrl, toRatioSize, pollImageTask, normalizeImageItems, fetchToBuffer, persistGeneratedImage } = require('./generate')
const router = express.Router()

function str(value) {
  return typeof value === 'string' ? value : String(value || '')
}

// ── 出站 fetch 自动重试 ─────────────────────────────────────────────
// Clash 代理链路存在间歇性故障（连接被重置/超时，表现为 fetch failed）。
// 严格区分建连前失败与请求发出后的断流：
//   · 建连前错误（ECONNREFUSED / ENOTFOUND / EAI_AGAIN / UND_ERR_CONNECT_TIMEOUT）：请求尚未发出，任意方法安全重试一次；
//   · 建连后断流（ECONNRESET / UND_ERR_SOCKET / socket hang up / terminated 等）：仅对幂等方法（GET/HEAD/OPTIONS）重试，
//     避免生图/生视频等长耗时非幂等 POST 请求在已送达上游后自动重发导致重复扣费。
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const PRE_SEND_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])
const IN_FLIGHT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_FETCH_FAILED'])

function isRetriableFetchError(method, error, aborted) {
    if (aborted || error?.name === 'AbortError') return false
    const code = String(error?.cause?.code || error?.code || '')
    if (PRE_SEND_CODES.has(code)) return true
    if (!IDEMPOTENT_METHODS.has(String(method || 'GET').toUpperCase())) return false
    const message = String(error?.message || '')
    return IN_FLIGHT_CODES.has(code) || /\bterminated\b|socket hang up|other side closed/i.test(message)
}

function installFetchRetry() {
    if (globalThis.__fetchRetryInstalled) return
    globalThis.__fetchRetryInstalled = true
    const realFetch = globalThis.fetch
    globalThis.fetch = async (input, init = {}) => {
        try {
            return await realFetch(input, init)
        } catch (error) {
            const method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET'
            const aborted = Boolean(init?.signal?.aborted)
            if (!isRetriableFetchError(method, error, aborted)) throw error
            await new Promise((resolve) => setTimeout(resolve, 900))
            return realFetch(input, init)
        }
    }
}

// 必须在全局 express.json 之前挂载（见 index.js）：用 raw 保留原始字节流，
// multipart（图生图 /images/edits）与 JSON 均零语义损失转发。
const RAW_PARSER = express.raw({ type: '*/*', limit: '200mb' })

// 逐跳头 / 由 fetch 重算的头，不透传。
const SKIPPED_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'origin', 'referer', 'cookie', // 不把本站会话 cookie 带给上游
  'content-length', 'accept-encoding',
])
const SKIPPED_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive'])

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.aliyun.com',
  'metadata.tencentyun.com',
])

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a >= 224) return true // multicast & reserved
  return false
}

function isPrivateOrReservedIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!ip) return true
  if (net.isIPv4(ip)) return isPrivateOrReservedIpv4(ip)
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true // fc00::/7 ULA
    if (/^fe[89ab]/.test(ip)) return true // fe80::/10 link-local
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateOrReservedIpv4(mapped[1])
    return false
  }
  return true
}

function isBlockedHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '')
  if (!host) return true
  if (BLOCKED_HOSTNAMES.has(host)) return true
  if (host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.internal')) return true
  return false
}

async function assertSafeProxyTarget(parsed) {
  if (process.env.PROXY_ALLOW_PRIVATE === '1') return
  const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '')
  if (isBlockedHostname(host)) {
    const err = new Error('proxy: private or internal host is not allowed')
    err.status = 403
    throw err
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      const err = new Error('proxy: private or internal IP is not allowed')
      err.status = 403
      throw err
    }
    return
  }
  let addresses
  try {
    addresses = await dns.lookup(host, { all: true })
  } catch {
    return // DNS 解析失败交给后续 fetch 报 502
  }
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      const err = new Error('proxy: target resolves to a private or internal IP')
      err.status = 403
      throw err
    }
  }
}

router.all('/api/proxy', auth.requireAuth, RAW_PARSER, async (req, res) => {
  const target = strQuery(req)
  if (!target) return res.status(400).json({ ok: false, error: 'proxy: missing url' })
  let parsed
  try {
    parsed = new URL(target)
  } catch {
    return res.status(400).json({ ok: false, error: 'proxy: invalid url' })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return res.status(400).json({ ok: false, error: 'proxy: only http/https allowed' })
  }
  try {
    await assertSafeProxyTarget(parsed)
  } catch (error) {
    return res.status(error.status || 403).json({ ok: false, error: error.message })
  }

  const headers = {}
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase()
    if (SKIPPED_REQUEST_HEADERS.has(lower)) continue
    if (value == null) continue
    headers[lower] = Array.isArray(value) ? value.join(',') : String(value)
  }

  // 直连生图遇到「异步任务 + 比例 size」渠道（如 toapis）时的兼容处理。
  // 这类渠道提交只返回任务 id，浏览器侧不认识这套协议（会当成"没有图片"直接失败），
  // 所以在这里补上「像素转比例 + 轮询取图」，把结果整理成同步 OpenAI 形态，
  // 使直连路径与内置网关行为一致。
  // 包一层兜底：兼容层里任何意外异常都不能把整个服务打挂（曾因 ReferenceError 崩过一次），
  // 出错就记日志并降级为普通转发。
  try {
    if (await handleAsyncImageProxy(req, parsed, res, headers)) return
  } catch (error) {
    console.error(`[proxy] 异步生图兼容层异常，降级为普通转发：${error && error.message ? error.message : error}`)
    if (res.headersSent) return res.end()
  }

  const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase())
  const controller = new AbortController()
  // 上游超时上限 10 分钟（视频任务提交/查询一般几秒，生图长任务也足够）。
  const timer = setTimeout(() => controller.abort(), 600_000)
  res.on('close', () => controller.abort())
  try {
    let currentUrl = parsed
    let currentMethod = req.method
    let currentBody = hasBody && req.body?.length ? req.body : undefined
    let upstream = null
    for (let hops = 0; hops <= 5; hops++) {
      if (hops > 0) await assertSafeProxyTarget(currentUrl)
      upstream = await fetch(currentUrl.toString(), {
        method: currentMethod,
        headers,
        body: currentBody,
        redirect: 'manual',
        signal: controller.signal,
      })
      const isRedirect = upstream.status >= 300 && upstream.status < 400
      const location = isRedirect ? upstream.headers.get('location') : null
      if (!isRedirect || !location || hops === 5) break
      const nextUrl = new URL(location, currentUrl)
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        return res.status(403).json({ ok: false, error: 'proxy: redirect protocol not allowed' })
      }
      currentUrl = nextUrl
      if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && currentMethod.toUpperCase() === 'POST')) {
        currentMethod = 'GET'
        currentBody = undefined
        delete headers['content-type']
      }
    }
    res.status(upstream.status)
    upstream.headers.forEach((value, key) => {
      if (!SKIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) res.setHeader(key, value)
    })
    if (!upstream.body) return res.end()
    const reader = Readable.fromWeb(upstream.body)
    reader.on('error', () => res.end())
    reader.pipe(res)
  } catch (error) {
    if (res.headersSent) return res.end()
    if (error?.status === 403) return res.status(403).json({ ok: false, error: error.message })
    const message = error?.name === 'AbortError' ? '上游请求超时或连接中断' : `上游请求失败：${error?.message || error}`
    res.status(502).json({ ok: false, error: message })
  } finally {
    clearTimeout(timer)
  }
})

function strQuery(req) {
  const value = req.query.url
  return typeof value === 'string' ? value : Array.isArray(value) ? String(value[0] || '') : ''
}

/**
 * 直连生图的异步渠道兼容层（只拦 /v1/images/generations，其余请求照常透传）。
 * 返回 true 表示已自行响应，调用方直接 return。
 */
async function handleAsyncImageProxy(req, parsed, res, headers) {
  if (req.method.toUpperCase() !== 'POST') return false
  const matched = /^(.*)\/v1\/images\/generations\/?$/i.exec(parsed.pathname)
  if (!matched) return false
  const provider = findAsyncImageProviderByBaseUrl(`${parsed.origin}${matched[1]}/v1`)
  if (!provider) return false

  let body = {}
  try {
    body = JSON.parse(req.body && req.body.length ? req.body.toString('utf8') : '{}')
  } catch {
    return false // 不是 JSON（例如 multipart 图生图），交给通用代理
  }
  const apiKey = String(headers.authorization || '').replace(/^Bearer\s+/i, '').trim() || provider.api_key
  const label = provider.name || provider.id || '上游'
  const outbound = { ...body, size: toRatioSize(body.size || '1:1') }
  console.log(`[proxy] 异步生图直连 ${label}：size=${outbound.size}（原始 ${body.size || '-'}）resolution=${outbound.resolution || '-'}`)
  try {
    const upstream = await fetch(parsed.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(outbound),
      signal: AbortSignal.timeout(120 * 1000),
    })
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '')
      res.status(upstream.status).json({ error: { message: text.slice(0, 400) || `上游接口错误(${upstream.status})` } })
      return true
    }
    const payload = await upstream.json()
    let images = normalizeImageItems(payload.data)
    if (!images.length) {
      const taskId = payload && (payload.id || payload.task_id || payload.taskId)
      if (taskId) images = await pollImageTask({ ...provider, api_key: apiKey }, taskId, label)
    }
    if (!images.length) {
      res.status(502).json({ error: { message: `${label} 没有返回图像` } })
      return true
    }
    const data = []
    const user = req.auth && req.auth.user
    const wantPersist = Boolean(body.persistCanvasId && user)
    for (const img of images) {
      const buffer = img.type === 'b64' ? Buffer.from(img.value, 'base64') : await fetchToBuffer(img.value)
      if (wantPersist) {
        const persisted = persistGeneratedImage({
          user,
          buffer,
          mime: 'image/png',
          prompt: str(body.prompt),
          canvasProjectId: str(body.persistCanvasId),
        })
        if (persisted) { data.push({ serverPersisted: true, nodeId: persisted.nodeId, url: persisted.url }); continue }
      }
      data.push({ b64_json: buffer.toString('base64') })
    }
    res.json({ created: Math.floor(Date.now() / 1000), data })
  } catch (error) {
    if (res.headersSent) return true
    res.status(502).json({ error: { message: `${label} 直连生图失败：${error?.message || error}` } })
  }
  return true
}

module.exports = { router, installFetchRetry, isRetriableFetchError, isPrivateOrReservedIp, assertSafeProxyTarget }
