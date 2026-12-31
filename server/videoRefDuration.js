'use strict'
// 参考视频时长服务端核验（2026-12-25 商业化防伪造加固）：
// 前端传来的 req.query.refVideoSeconds 只作探测失败时的保底参考，
// 对配了「参考视频 积分/秒」加价的模型，服务端按实际请求体里的参考视频 URL 用 ffprobe 实测总时长：
//   - 无参考视频：直接返回 0（零开销）；
//   - 本地自建图源/资产（/api/public/asset/:id 或 /api/fs/raw/:id）：直读磁盘 blob 路径实测（毫秒级，带 LRU 缓存）；
//   - 外网 HTTP(S) URL：SSRF 校验后交 ffprobe 探测（10s 超时，带 15 分钟缓存）；
//   - 全部探测成功：100% 以实测总秒数为准（完全忽略前端参数，杜绝改 query 逃单）；
//   - 任一探测失败：若前端传了 >0 的保底值则取 max(已测得, 前端值) 并告警；否则抛 400 拒绝。
const net = require('node:net')
const dns = require('node:dns').promises
const { probeMediaFile, ffprobeAvailable, withFfmpegSlot } = require('./mediaFfmpeg')

const MAX_LOCAL_CACHE = 500
const REMOTE_CACHE_TTL_MS = 15 * 60 * 1000
const MAX_REMOTE_CACHE = 500
const MAX_TOTAL_REF_SECONDS = 3600
const MAX_REDIRECT_HOPS = 3

const localDurationCache = new Map()
const remoteDurationCache = new Map()

function pushUnique(out, seen, raw) {
  if (typeof raw !== 'string') return
  const s = raw.trim()
  if (!s || seen.has(s)) return
  seen.add(s)
  out.push(s)
}

function collectFromField(out, seen, value) {
  if (!value) return
  if (typeof value === 'string') {
    pushUnique(out, seen, value)
    return
  }
  if (!Array.isArray(value)) return
  for (const item of value) {
    if (typeof item === 'string') {
      pushUnique(out, seen, item)
    } else if (item && typeof item === 'object') {
      pushUnique(out, seen, item.url || (item.video_url && item.video_url.url) || item.src)
    }
  }
}

/** 从各家视频适配器的请求体中提取全部参考视频 URL（去重保序）。 */
function extractReferenceVideoUrls(body) {
  const out = []
  const seen = new Set()
  if (!body || typeof body !== 'object') return out
  collectFromField(out, seen, body.videos)
  collectFromField(out, seen, body.reference_videos)
  collectFromField(out, seen, body.video_urls)
  collectFromField(out, seen, body.video_references)
  collectFromField(out, seen, body.videoReferences)
  if (body.metadata && typeof body.metadata === 'object') {
    collectFromField(out, seen, body.metadata.videos)
    collectFromField(out, seen, body.metadata.reference_videos)
    collectFromField(out, seen, body.metadata.video_urls)
  }
  if (Array.isArray(body.content)) {
    for (const item of body.content) {
      if (!item || typeof item !== 'object') continue
      const type = String(item.type || '').toLowerCase()
      if (type === 'video' || type === 'video_url') {
        pushUnique(out, seen, item.url || (item.video_url && item.video_url.url))
      }
    }
  }
  return out
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '::ffff:127.0.0.1'
}

/** 把 IPv6 文本（含 :: 缩写与内嵌 IPv4）展开为 8 组 16 位整数；解析不了返回 null。 */
function parseIpv6Groups(host) {
  let s = String(host || '').toLowerCase()
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  const embedded = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s)
  if (embedded) {
    const v4 = embedded[2].split('.').map(Number)
    if (v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    s = `${embedded[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  if (head.some((g) => g === '') || tail.some((g) => g === '')) return null
  if (halves.length === 2 && head.length + tail.length > 7) return null
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head
  if (groups.length !== 8) return null
  const nums = groups.map((g) => Number.parseInt(g, 16))
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : null
}

function isPrivateOrReservedIp(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true
  const ipVer = net.isIP(h)
  if (ipVer === 4) {
    const parts = h.split('.').map(Number)
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true
    if (parts[0] === 169 && parts[1] === 254) return true
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
    if (parts[0] === 192 && parts[1] === 168) return true
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true
    // 文档/基准/组播/保留段
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) return true
    if (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) return true
    if (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) return true
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true
    if (parts[0] >= 224) return true
    return false
  }
  if (ipVer === 6) {
    const g = parseIpv6Groups(h)
    if (!g) return true
    // ::（未指定）与 ::1（回环）
    if (g.every((n) => n === 0)) return true
    if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true
    // IPv4 映射 ::ffff:0:0/96（URL 规范化后是十六进制写法如 ::ffff:7f00:1）与 IPv4 兼容 ::/96
    if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
      return isPrivateOrReservedIp(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`)
    }
    if ((g[0] & 0xff00) === 0xff00) return true // 组播
    if ((g[0] & 0xffc0) === 0xfe80) return true // 链路本地
    if ((g[0] & 0xffc0) === 0xfec0) return true // 站点本地（已废弃）
    if ((g[0] & 0xfe00) === 0xfc00) return true // 唯一本地 fc00::/7
    if (g[0] === 0x2002) return true // 6to4
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true // Teredo / 文档
    if (g[0] === 0x0064 && g[1] === 0xff9b) return true // NAT64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true // 100::/64 discard
    return false
  }
  return false
}

function parseTrustedHost(publicBaseUrl) {
  try {
    return publicBaseUrl ? new URL(publicBaseUrl).host.toLowerCase() : ''
  } catch {
    return ''
  }
}

/** 识别是否指向本机/自建域名的资产接口，返回 nodeId；否则返回 ''。 */
function extractLocalAssetId(rawUrl, trustedHost) {
  const text = String(rawUrl || '').trim()
  let pathname = ''
  if (text.startsWith('/')) {
    pathname = text.split(/[?#]/)[0]
  } else {
    let parsed
    try { parsed = new URL(text) } catch { return '' }
    const host = parsed.host.toLowerCase()
    const isTrusted = isLoopbackHost(parsed.hostname) || (trustedHost && host === trustedHost)
    if (!isTrusted) return ''
    pathname = parsed.pathname
  }
  const m = /^\/api\/(?:public\/asset|fs\/raw)\/([^/?#]+)$/.exec(pathname)
  if (!m) return ''
  try {
    const id = decodeURIComponent(m[1])
    return id && !id.includes('..') && !id.includes('/') && !id.includes('\\') ? id : ''
  } catch {
    return ''
  }
}

function setLru(map, key, val, maxSize) {
  if (map.has(key)) map.delete(key)
  map.set(key, val)
  while (map.size > maxSize) {
    const first = map.keys().next().value
    map.delete(first)
  }
}

async function probeLocalBlobSeconds(assetId, fsStore) {
  if (!fsStore || typeof fsStore.statBlob !== 'function') return null
  const stat = fsStore.statBlob(assetId)
  if (!stat || !stat.path) return null
  const cached = localDurationCache.get(assetId)
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.seconds
  }
  const meta = await withFfmpegSlot(() => probeMediaFile(stat.path))
  if (!meta || !(meta.durationMs > 0)) return null
  const seconds = meta.durationMs / 1000
  setLru(localDurationCache, assetId, { size: stat.size, mtimeMs: stat.mtimeMs, seconds }, MAX_LOCAL_CACHE)
  return seconds
}

async function assertPublicHttpUrl(rawUrl, dnsLookupFn) {
  let parsed
  try { parsed = new URL(rawUrl) } catch { return null }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const hostname = String(parsed.hostname || '').replace(/^\[|\]$/g, '')
  if (isPrivateOrReservedIp(hostname)) return null
  // 若非字面量 IP，先做 DNS 解析，拦截解析到内网/回环/云元数据地址的域名（防 DNS 盲 SSRF）。
  if (net.isIP(hostname) === 0) {
    try {
      const lookup = typeof dnsLookupFn === 'function' ? dnsLookupFn : (h) => dns.lookup(h, { all: true, verbatim: true })
      const records = await lookup(hostname)
      if (!Array.isArray(records) || !records.length) return null
      for (const rec of records) {
        const ip = typeof rec === 'string' ? rec : rec && rec.address
        if (!ip || isPrivateOrReservedIp(ip)) return null
      }
    } catch {
      return null
    }
  }
  return parsed.toString()
}

/**
 * 预检外网重定向链（GET Range 0-0 + redirect: 'manual'），每一跳都重新做协议 + DNS + 私网 IP 校验，
 * 阻止「HEAD 回 405、GET 回 302 跳内网/元数据地址」绕过；响应后立即 cancel body，仅传输 ~1 字节。
 */
async function resolveSafeRemoteUrl(rawUrl, { dnsLookupFn, fetchFn } = {}) {
  let current = await assertPublicHttpUrl(rawUrl, dnsLookupFn)
  if (!current) return null
  const doFetch = typeof fetchFn === 'function' ? fetchFn : fetch
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    let resp
    try {
      resp = await doFetch(current, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
      })
    } catch {
      return current
    }
    try {
      if (resp && resp.body && typeof resp.body.cancel === 'function') {
        void resp.body.cancel().catch(() => {})
      }
    } catch { /* ignore */ }
    if (resp && resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('location') : ''
      if (!loc) return null
      let nextUrl
      try { nextUrl = new URL(loc, current).toString() } catch { return null }
      const checked = await assertPublicHttpUrl(nextUrl, dnsLookupFn)
      if (!checked) return null
      current = checked
      continue
    }
    return current
  }
  return null
}

async function probeRemoteUrlSeconds(rawUrl, { probeFn, dnsLookupFn, fetchFn } = {}) {
  const safeUrl = await resolveSafeRemoteUrl(rawUrl, { dnsLookupFn, fetchFn })
  if (!safeUrl) return null
  const cached = remoteDurationCache.get(safeUrl)
  if (cached && Date.now() - cached.at < REMOTE_CACHE_TTL_MS) return cached.seconds

  if (typeof probeFn === 'function') {
    const secs = await probeFn(safeUrl)
    if (Number.isFinite(secs) && secs > 0) {
      setLru(remoteDurationCache, safeUrl, { at: Date.now(), seconds: secs }, MAX_REMOTE_CACHE)
      return secs
    }
    return null
  }
  if (!ffprobeAvailable()) return null
  try {
    const { runFfprobe } = require('./mediaFfmpeg')
    const { stdout } = await withFfmpegSlot(() =>
      runFfprobe(
        [
          '-protocol_whitelist', 'http,https,tcp,tls,crypto',
          '-rw_timeout', '8000000',
          '-print_format', 'json',
          '-show_format',
          safeUrl,
        ],
        { timeoutMs: 10_000 },
      ),
    )
    const json = JSON.parse(stdout.toString('utf8'))
    const dur = Number(json && json.format && json.format.duration)
    if (!Number.isFinite(dur) || dur <= 0) return null
    setLru(remoteDurationCache, safeUrl, { at: Date.now(), seconds: dur }, MAX_REMOTE_CACHE)
    return dur
  } catch {
    return null
  }
}

function httpError(message, status = 400) {
  const err = new Error(message)
  err.status = status
  return err
}

/**
 * 核验参考视频总时长（秒）。
 * @returns {Promise<number>} 夹取到 [0, 3600] 的秒数
 */
async function resolveRefVideoSeconds(body, options = {}) {
  const urls = extractReferenceVideoUrls(body)
  if (!urls.length) return 0
  const clientSecs = Math.max(0, Math.min(MAX_TOTAL_REF_SECONDS, Number(options.clientRefVideoSeconds) || 0))
  const trustedHost = parseTrustedHost(options.publicBaseUrl)
  const fsStore = options.fsStore
  const localProbeFn = options.localProbeFn
  const remoteProbeFn = options.remoteProbeFn

  let probedSum = 0
  let anyFailed = false
  for (const url of urls) {
    const localId = extractLocalAssetId(url, trustedHost)
    let secs = null
    if (localId) {
      secs = typeof localProbeFn === 'function'
        ? await localProbeFn(localId)
        : await probeLocalBlobSeconds(localId, fsStore)
    } else {
      secs = await probeRemoteUrlSeconds(url, {
        probeFn: remoteProbeFn,
        dnsLookupFn: options.dnsLookupFn,
        fetchFn: options.fetchFn,
      })
    }
    if (Number.isFinite(secs) && secs > 0) {
      probedSum += secs
    } else {
      anyFailed = true
    }
  }

  if (!anyFailed) {
    return Math.min(MAX_TOTAL_REF_SECONDS, probedSum)
  }
  if (clientSecs > 0) {
    console.warn(`[credits] 参考视频 ffprobe 探测未全部成功（已测得=${probedSum.toFixed(2)}s），回落保底值 client=${clientSecs.toFixed(2)}s`)
    return Math.min(MAX_TOTAL_REF_SECONDS, Math.max(probedSum, clientSecs))
  }
  throw httpError('无法校验参考视频时长，请重试或重新上传参考视频', 400)
}

module.exports = {
  extractReferenceVideoUrls,
  extractLocalAssetId,
  isPrivateOrReservedIp,
  assertPublicHttpUrl,
  resolveSafeRemoteUrl,
  resolveRefVideoSeconds,
}
