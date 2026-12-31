'use strict'
const http = require('http')
const path = require('path')
const fs = require('fs')
const { spawn } = require('child_process')
const express = require('express')
const compression = require('compression')
const multer = require('multer')
const { Buffer } = require('buffer')

const auth = require('./auth')
const emailVerify = require('./emailVerify')
const turnstile = require('./turnstile')
const registerGuard = require('./registerGuard')
const fsStore = require('./fsStore')
const thumbnails = require('./thumbnails')
const canvasModel = require('./canvasModel')
const canvasAppModel = require('./canvasAppModel')
const mcpCanvasDoc = require('./mcpCanvasDoc')
const mcpToolCore = require('./mcpToolCore')
const credits = require('./credits')
const usageStats = require('./usageStats')
const priceRules = require('./priceRules')
// MCP 落画布的指定画布 id：网关配了 MCP_PERSIST_CANVAS_ID 时注入到生图 body 的 persistCanvasId
// 字段（apiGateway.injectPersistCanvasId 同一入口），这里只取值，归属校验在 resolveMcpCanvas 内。
function mcpCanvasOverride(body) {
  return typeof body.persistCanvasId === 'string' ? body.persistCanvasId.trim() : ''
}
const engines = require('./engineCatalog')
const modelOrder = require('./modelOrder')
const modelHidden = require('./modelHidden')
const modelAccess = require('./modelAccess')
const modelLabels = require('./modelLabels')
const teamDefaults = require('./teamDefaults')
const userData = require('./userData')
const userChannels = require('./userChannels')
const userAssets = require('./userAssets')
const userAssetGroups = require('./userAssetGroups')
const agentThreads = require('./agentThreads')
const workflowTemplates = require('./workflowTemplates')
const smartToolsHistory = require('./smartToolsHistory')
const generationHistory = require('./generationHistory')
const announcements = require('./announcements')
const { handleCanvasGenerate, handleCanvasGenerateText, runComfyGenerate, comfyGeneratePreflight } = require('./generate')
const comfyVideo = require('./comfyVideo')
const generationJobs = require('./generationJobs')
const { submitGenerationJob } = generationJobs

const ROOT_DIR = path.join(__dirname, '..')
// -- 排查日志落盘（异步 WriteStream 按天切分 + 启动清理 14 天前旧日志，避免同步 appendFileSync 阻塞事件循环）--
let __closeConsoleLog = () => {}
try {
  const __logDir = require('./dataDir').dataPath('logs')
  fs.mkdirSync(__logDir, { recursive: true })
  const LOG_RETENTION_DAYS = 14
  let __logDay = ''
  let __logStream = null
  const __openLogStream = (day) => {
    if (__logStream && __logDay === day && !__logStream.destroyed && !__logStream.writableEnded) return __logStream
    if (__logStream) {
      try { __logStream.end() } catch (_) {}
      __logStream = null
    }
    __logDay = day
    __logStream = fs.createWriteStream(path.join(__logDir, `console-${day}.log`), { flags: 'a', encoding: 'utf8' })
    __logStream.on('error', () => { __logStream = null })
    return __logStream
  }
  __closeConsoleLog = () => {
    if (__logStream) {
      try { __logStream.end() } catch (_) {}
      __logStream = null
    }
  }
  // 异步清理超过保留天数的 console-YYYY-MM-DD.log，避免日志无限膨胀。
  const __cutoffMs = Date.now() - LOG_RETENTION_DAYS * 24 * 3600 * 1000
  fs.promises.readdir(__logDir).then((names) => {
    for (const name of names) {
      const m = /^console-(\d{4}-\d{2}-\d{2})\.log$/.exec(name)
      if (!m) continue
      const ts = Date.parse(`${m[1]}T00:00:00Z`)
      if (Number.isFinite(ts) && ts < __cutoffMs) fs.promises.unlink(path.join(__logDir, name)).catch(() => {})
    }
  }).catch(() => {})
  const __orig = {}
  for (const __m of ['log', 'info', 'warn', 'error']) {
    __orig[__m] = console[__m].bind(console)
    console[__m] = (...args) => {
      try {
        const __iso = new Date().toISOString()
        const __line = args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a) } catch (_) { return String(a) } })())).join(' ')
        const __stream = __openLogStream(__iso.slice(0, 10))
        if (__stream) __stream.write(`${__iso} [${__m}] ${__line}\n`)
      } catch (_) {}
      __orig[__m](...args)
    }
  }
} catch (_) {}
// 前端产物目录（2026-11-13 隔离改造）：默认 canvas-app/dist（正式版），
// 可用 `FRONTEND_DIST` 覆盖 —— 测试实例指到 data-test/dist，与正式版**各自读自己的产物**。
//
// 为什么必须隔离：dist 是共享文件，正式 3230 和测试 3330 都动态读磁盘上的它。
// 回滚正式版时重建 dist，测试版的积分界面会跟着一起消失（11-13 实际踩到）。
// 根因与数据目录那次一样：一份文件被两个实例共用，改一边就波及另一边。
const APP_DIST = (() => {
  const configured = String(process.env.FRONTEND_DIST || '').trim()
  if (!configured) return path.join(ROOT_DIR, 'canvas-app', 'dist')
  return path.isAbsolute(configured) ? configured : path.resolve(ROOT_DIR, configured)
})()
const PORT = Number(process.env.PORT || 3230)
// 默认监听 0.0.0.0：局域网同事可直连 http://<本机IP>:3230
// （历史默认 127.0.0.1 只允许本机访问，同事会看到 ERR_ADDRESS_UNREACHABLE）
// 如需仅本机使用，显式设置 HOST=127.0.0.1 即可。
const HOST = process.env.HOST || '0.0.0.0'

auth.ensureBootstrapUser()

const app = express()

// ── 响应压缩（gzip / br，按客户端 Accept-Encoding 协商）─────────────────
// 实测收益：画布列表接口 4.13MB → 687KB（6.2 倍），主 JS 3.7MB → 1.2MB。
// 回环访问几乎无感（本就是 0.1s），但经 Cloudflare 隧道访问时这是「秒级」与「瞬间」的差距，
// 而且每次首页都要跑一趟列表接口（no-store），收益是持续的，不只首屏。
//
// ⚠️ 以下响应**必须**绕开压缩 —— 压缩器会攒够一块才吐数据：
//   ① SSE 流式（Agent 对话逐字返回）会被憋成「半天没动静，然后一整块」；
//   ② 长任务心跳（/api/v1 出图、/api/canvas/generate 本地引擎）靠定时写空格续命，
//      被缓冲就发不出去，Cloudflare 的 100 秒静默上限照样把连接掐成 524；
//   ③ /api/proxy 是上游任意响应（可能含 SSE）的流式透传；
//   ④ /api/fs/raw 是图片/视频二进制，压了没收益，大文件还白烧 CPU。
const COMPRESS_SKIP_PREFIXES = ['/assets/', '/api/proxy', '/api/v1/', '/api/canvas/generate', '/api/fs/raw', '/api/fs/thumbnail', '/api/fs/preview', '/api/fs/micro-thumbs', '/api/public/asset']
app.use(compression({
  threshold: 1024,
  filter: (req, res) => {
    if (COMPRESS_SKIP_PREFIXES.some((prefix) => req.path.startsWith(prefix))) return false
    const contentType = String(res.getHeader('Content-Type') || '')
    if (/text\/event-stream|application\/octet-stream/i.test(contentType)) return false
    return compression.filter(req, res)
  },
}))

// 免登录（仅 AUTO_LOGIN_ADMIN=1 环境变量时生效，默认关闭）：
//   请求若无有效会话，自动派发 admin 会话 cookie；关闭时函数立刻返回（空转兼容）。
// 注意：此前这里有过一个 `const ENABLE_AUTO_LOGIN = true // TEMPORARY` 的临时改动，
//   它绕过环境变量开关直接放行，导致局域网免密 admin。已按服务级 token 方案移除
//   —— MCP 鉴权走 X-MCP-Service-Token（auth.serviceAuthOrSession），不再依赖免登录。
app.use((req, res, next) => {
  try {
    if (auth.autoLoginEnabled()) auth.autoLoginAdminIfMissing(req, res)
  } catch (_) { /* 忽略；后续路由统一处理 */ }
  next()
})

// ── 通用上游转发代理（CORS 解法）：必须挂在 express.json 之前，raw 透传 body ──
// 前端自定义渠道的请求非同源时自动改走 /api/proxy?url=...，由服务端转发，浏览器免 CORS。
// installFetchRetry：出站 fetch 连接层错误自动重试一次（Clash 代理链路间歇故障兜底）。
require('./proxy').installFetchRetry()
app.use(require('./proxy').router)

// ── gzip 请求体解压：必须挂在 express.json 之前 ──
// 前端大画布保存（≥32KB）会用浏览器原生 CompressionStream('gzip') 压上行，
// 并带 `Content-Encoding: gzip`（use-canvas-store.ts 的 maybeGzipJson）。
// express.json 只认明文 JSON，不认这个编码——不解压就会把 gzip 字节当 JSON 解析，
// 直接 400，表现为「大画布存不上」。这里自己解压并解析，然后置 req._body
// 让后面的 express.json 跳过（body-parser 的既有约定）。
// 只处理 gzip；其它编码前端不发，出现即当明文透传（不猜）。
const zlib = require('node:zlib')
const GZIP_BODY_LIMIT = 60 * 1024 * 1024
app.use((req, res, next) => {
  const encoding = String(req.headers['content-encoding'] || '').toLowerCase().trim()
  if (encoding !== 'gzip') return next()
  // 只解 JSON：这个中间件是为了接住前端大画布保存（application/json + gzip）。
  // 非 JSON 的 gzip 请求（理论上没有，但别替别人做主）原样透传，交给下游自己处理，
  // 免得把将来某个二进制 gzip 上传误拦成 400。
  const contentType = String(req.headers['content-type'] || '').toLowerCase()
  if (!contentType.includes('json')) return next()
  // 没有请求体就没什么可解压的（GET/HEAD，或某些客户端把 content-encoding 头带到了后续请求）：
  // 直接放行，不能对空 buffer 调 gunzip 报 400。
  const declaredLength = Number(req.headers['content-length'] || 0)
  const chunked = String(req.headers['transfer-encoding'] || '').toLowerCase().includes('chunked')
  if (!chunked && !(declaredLength > 0)) return next()
  const chunks = []
  let size = 0
  let done = false
  req.on('data', (chunk) => {
    if (done) return
    size += chunk.length
    if (size > GZIP_BODY_LIMIT) {
      done = true
      res.status(413).json({ ok: false, error: '请求体过大' })
      return
    }
    chunks.push(chunk)
  })
  req.on('error', () => {
    if (done) return
    done = true
    res.status(400).json({ ok: false, error: '请求体读取失败，请重试' })
  })
  req.on('end', () => {
    if (done) return
    done = true
    // maxOutputLength：压缩炸弹防护。gzip 能把 60MB 上限的入参膨胀到几百倍，
    // 解压时不设上限等于给内存开后门；超限 zlib 直接报错，走下面的 400。
    zlib.gunzip(Buffer.concat(chunks), { maxOutputLength: GZIP_BODY_LIMIT }, (error, out) => {
      if (error) return res.status(400).json({ ok: false, error: '请求体解压失败，请重试' })
      try {
        req.body = JSON.parse(out.toString('utf8'))
      } catch (_) {
        return res.status(400).json({ ok: false, error: '请求体不是合法 JSON' })
      }
      // 标记已解析：express.json 见到 _body 为 true 会直接放行，不再读流。
      req._body = true
      next()
    })
  })
})

app.use(express.json({ limit: '60mb' }))
app.use(express.urlencoded({ extended: true, limit: '60mb' }))

function ok(res, data) {
  res.json({ ok: true, ...data })
}
function fail(res, error, code = 400) {
  res.status(code).json({ ok: false, error })
}
function str(value) {
  return typeof value === 'string' ? value : String(value || '')
}

function publicNode(node) {
  if (!node) return null
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    parentId: node.parentId ?? null,
    ...(node.ownerId ? { ownerId: node.ownerId } : {}),
    ...(node.share ? { share: node.share } : {}),
    ...(node.system ? { system: true } : {}),
    ...(node.mime ? { mime: node.mime } : {}),
    ...(node.size != null ? { size: node.size } : {}),
    ...(node.trashed ? { trashed: true } : {}),
    updatedAt: (node.updated_ts || 0) * 1000,
    createdAt: (node.created_ts || 0) * 1000,
    url: node.type === 'file' ? `/api/fs/raw/${node.id}` : undefined,
  }
}

/**
 * 本地轨预扣积分（2026-11-13）。返回 charge 对象或 null（不扣）。
 *
 * 三条约束与 aiGateway 的 withImageCharge 同一口径：
 *   1. 零配置回退：无用户 / svc 身份 / 无定价规则 → 不扣也不拦；
 *   2. **必须在 submitGenerationJob 之前调用**（余额不足就 402，不建垃圾任务、不碰 8001）；
 *   3. svc-mcp-gateway 不扣（内部工具链）。
 */
function chargeLocalGeneration(user, body, canvasId) {
  if (!user || !user.id) return null
  if (user.id === 'svc-mcp-gateway') return null
  // 积分功能整体关闭（CREDITS_ENABLED=false，正式版口径）时本地轨同样不扣：与 aiGateway 的 credits.enabled() 放行同源。
  if (!credits.enabled()) return null
  const model = String(body.model || 'local-comfyui::qwen-image-2.1')
  const price = priceRules.resolvePrice(model, body.resolution || (body.params && body.params.resolution))
  if (!price) {
    console.warn(`[credits] 本地模型「${model}」没有定价规则，本次不扣费`)
    return null
  }
  // 批量按张数乘价（2026-11-22 P1-5 用户拍板）：与云端轨同口径。
  const count = Math.max(1, Math.round(Number(body.n) || 1))
  return credits.chargeOrReject(user.id, price.points * count, { reason: 'local-image', model })
}

/**
 * 本地引擎权限闸（2026-11-13 一期）：auth_users.features.localEngine === false 的账号
 * 不许打本地轨 —— 这就是「本地生图不对外」的实现点（外部账号只开云端）。
 *
 * ⚠️ features 为 NULL 时 parseFeatures 回落**全开**（发版当天既有账号都是 NULL）。
 * 返回 true 表示放行；false 表示已写出 403，调用方直接 return。
 */
function guardLocalEngine(req, res) {
  if (credits.allows(req.auth && req.auth.user, 'localEngine')) return true
  fail(res, '当前账号无本地生图权限（本地引擎仅对内开放）', 403)
  return false
}

/** 云端引擎权限闸，语义同上（features.cloudEngine）。 */
function guardCloudEngine(req, res) {
  if (credits.allows(req.auth && req.auth.user, 'cloudEngine')) return true
  fail(res, '当前账号无云端生图权限', 403)
  return false
}
/** 本地轨终态结算：done 结算，其余（error/canceled/超时）退款。幂等，重复调用安全。 */
function settleLocalGeneration(charge, status) {
  if (!charge || !charge.ledgerId) return
  try {
    if (status === 'done') credits.settleCharge(charge.ledgerId)
    else credits.refundCharge(charge.ledgerId)
  } catch (error) {
    console.error(`[credits] 本地轨${status === 'done' ? '结算' : '退款'}失败 ${charge.ledgerId}: ${error && error.message ? error.message : error}`)
  }
}

function canReadFsNode(nodeId, viewer) {
  const node = fsStore.getNode(String(nodeId || ''))
  if (!node) return false
  if (node.ownerId === viewer.id) return true
  if (node.share) return true
  return fsStore.shareZoneOf(node.id) != null
}

function canvasRootFolderId(userId) {
  const root = fsStore.ensureCanvasRoot(userId)
  const canvasRootId = fsStore.ensureFolder('无限画布', root.id, userId)
  return canvasRootId
}

// ── 桌面客户端中心代理（仅 RASGO_DESKTOP=1 生效，不影响 Web 正式版/测试版）──
// 必须挂在 /api/auth/* 之前，才能接管原生登录/登出/状态/改密到中心 https://your-domain.example.com。
const isDesktopMode = process.env.RASGO_DESKTOP === '1' || process.env.RASGO_LOCAL_OPEN === '1'
const desktopCenter = isDesktopMode ? require('./desktopCenter') : null
if (desktopCenter) {
  app.use(desktopCenter.createDesktopCenterRouter())
}

// 解析客户端真实 IP（反代 / Cloudflare 隧道场景）：
// 仅当直连来源是本机回环代理或显式设 TRUST_PROXY=1 时，才信任 CF-Connecting-IP / X-Forwarded-For，
// 防止公网直连请求伪造请求头绕过限流，也避免隧道后面全站用户共用同一个 127.0.0.1 限流桶。
function isLoopbackAddress(addr) {
  const s = String(addr || '').trim().toLowerCase()
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1'
}
function resolveClientIp(req) {
  const remote = String(req.socket?.remoteAddress || '').trim()
  const trustEnv = /^(1|true|yes)$/i.test(String(process.env.TRUST_PROXY || '').trim())
  if (trustEnv || isLoopbackAddress(remote)) {
    const cfIp = String(req.headers?.['cf-connecting-ip'] || '').trim()
    if (cfIp) return cfIp
    const xff = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
    if (xff) return xff
  }
  return remote || String(req.ip || '').trim()
}

// ── 认证 ─────────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  // 关闭免登录后这是唯一入口，按「IP + 用户名」限流（5 次/5 分钟）；失败达阈值（2 次）后才触发 Turnstile，正常登录零摩擦。
  const ip = resolveClientIp(req)
  const username = req.body?.username
  if (auth.isLoginBlocked(ip, username)) return fail(res, '登录尝试过于频繁，请 5 分钟后再试', 429)
  const needsCaptcha = turnstile.isEnabled() && auth.getLoginFailureCount(ip, username) >= auth.LOGIN_CAPTCHA_THRESHOLD
  if (needsCaptcha) {
    try {
      await turnstile.verifyToken(req.body?.turnstileToken, ip)
    } catch (e) {
      return res.status((e && e.status) || 400).json({
        ok: false,
        error: String((e && e.message) || e),
        requireCaptcha: true,
      })
    }
  }
  const result = auth.login(username, req.body?.password)
  if (!result) {
    const failures = auth.recordLoginFailure(ip, username)
    const requireCaptcha = turnstile.isEnabled() && failures >= auth.LOGIN_CAPTCHA_THRESHOLD
    return res.status(401).json({
      ok: false,
      error: '用户名或密码错误',
      ...(requireCaptcha ? { requireCaptcha: true } : {}),
    })
  }
  auth.clearLoginFailures(ip, username)
  auth.setSessionCookie(res, result.token)
  // 登录响应带真实余额（2026-11-13 积分系统）：前端顶栏直接显示，不必再拉一次。
  // ensureAccount 顺带给新账号建户（初始 10 分）。
  let creditsInfo = null
  try {
    const account = credits.ensureAccount(result.user.id)
    creditsInfo = { credits: account.balance }
  } catch (e) { console.error(`[credits] 建户失败：${e && e.message}`) }
  ok(res, { user: { ...result.user, ...(creditsInfo || {}) } })
})

app.post('/api/auth/register/send-code', async (req, res) => {
  if (!emailVerify.isPublicRegisterEnabled()) return fail(res, '未开放自助注册', 404)
  try {
    const ip = resolveClientIp(req)
    registerGuard.assertNotDisposableEmail(req.body?.email)
    registerGuard.checkSendCodeIpLimit(ip)
    await turnstile.verifyToken(req.body?.turnstileToken, ip)
    const result = await emailVerify.sendRegisterCode(req.body?.email, ip)
    registerGuard.recordRegisterEvent(ip, 'send_code', String(req.body?.email || '').trim().toLowerCase())
    ok(res, result)
  } catch (e) {
    const status = e && e.status ? e.status : 400
    res.status(status).json({
      ok: false,
      error: String((e && e.message) || e),
      ...(e && e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}),
    })
  }
})

app.post('/api/auth/register', (req, res) => {
  if (!emailVerify.isPublicRegisterEnabled()) return fail(res, '未开放自助注册', 404)
  try {
    const ip = resolveClientIp(req)
    registerGuard.assertNotDisposableEmail(req.body?.email)
    registerGuard.checkRegisterIpLimit(ip)
    const { email, emailKey } = emailVerify.verifyAndConsumeRegisterCode(req.body?.email, req.body?.code)
    const result = auth.registerUserWithEmail({
      email,
      emailKey,
      username: req.body?.username,
      password: req.body?.password,
      displayName: req.body?.displayName,
    })
    registerGuard.recordRegisterEvent(ip, 'register', emailKey)
    auth.setSessionCookie(res, result.token, req)
    let creditsInfo = null
    try {
      const account = credits.ensureAccount(result.user.id)
      creditsInfo = { credits: account.balance }
    } catch (e) { console.error(`[credits] 建户失败：${e && e.message}`) }
    ok(res, { user: { ...result.user, ...(creditsInfo || {}) } })
  } catch (e) {
    fail(res, String((e && e.message) || e), (e && e.status) || 400)
  }
})

app.post('/api/auth/password/reset/send-code', async (req, res) => {
  if (!emailVerify.isPublicRegisterEnabled()) return fail(res, '未开放自助找回密码', 404)
  try {
    const ip = resolveClientIp(req)
    await turnstile.verifyToken(req.body?.turnstileToken, ip)
    const result = await emailVerify.sendResetCode(req.body?.email, ip)
    ok(res, result)
  } catch (e) {
    const status = e && e.status ? e.status : 400
    res.status(status).json({
      ok: false,
      error: String((e && e.message) || e),
      ...(e && e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}),
    })
  }
})

app.post('/api/auth/password/reset', (req, res) => {
  if (!emailVerify.isPublicRegisterEnabled()) return fail(res, '未开放自助找回密码', 404)
  try {
    const { emailKey } = emailVerify.verifyAndConsumeResetCode(req.body?.email, req.body?.code)
    const result = auth.resetPasswordByEmail({ emailKey, newPassword: req.body?.newPassword })
    ok(res, result)
  } catch (e) {
    fail(res, String((e && e.message) || e), (e && e.status) || 400)
  }
})

app.post('/api/auth/logout', (req, res) => {
  // 先吊销服务端会话行再清 cookie —— 只清 cookie 的话 token 还能继续用满 30 天。
  const result = auth.logout(req, res)
  ok(res, result)
})

app.get('/api/auth/status', (req, res) => {
  const auto = auth.autoLoginAdminIfMissing(req, res)
  const status = auth.authStatus()
  const current = auto?.user || auth.getAuth(req)?.user || null
  // 刷新页面时余额从这里带回来（2026-11-13 积分系统）：否则刷新后顶栏回到 0，
  // 用户会以为积分丢了。ensureAccount 幂等，已有账户不会重复建。
  let withCredits = current
  if (current && current.id) {
    try {
      withCredits = { ...current, credits: credits.ensureAccount(current.id).balance }
    } catch { /* 建户失败不影响登录态 */ }
  }
  ok(res, { ...status, user: withCredits, autoLogin: !!auto?.user })
})

// ── 公开图源（2026-11-20）：签名即凭证，无会话。必须挂在下面的鉴权链之前 ──
app.use(require('./publicAsset').createPublicRouter({ fsStore }))

// ── 公开只读模型清单（测试版弹窗登录软拦截）：未登录仅返回严格脱敏的云端模型，已登录走真实账号口径 ──
if (desktopCenter) {
  app.get('/api/settings', desktopCenter.handleDesktopSettings, require('./aiGateway').handleSettings)
} else {
  app.get('/api/settings', require('./aiGateway').handleSettings)
}

// 注：requireAuth 拦截此后的全部 /api/*。
// 服务级 token（MCP 网关）：请求带 X-MCP-Service-Token 且与 MCP_SERVICE_TOKEN 匹配 →
// 以固定服务身份（svc-mcp-gateway）放行；否则回落 cookie 会话（requireAuth），语义不变。
app.use('/api', auth.serviceAuthOrSession)

if (desktopCenter) {
  app.use(desktopCenter.desktopCenterProxyMiddleware)
  app.use(require('./desktopSync').createDesktopSyncRouter())
}

// ── 下载：PS 插件安装包 zip（2026-11-18）──────────────────────────────
// 登录用户从 PS插件页教程里点按钮直接下载；未登录回 401。
// 安装包不拷进 data/（那是双份维护），按两处候选顺序取第一个含 .zip 的目录，
// 目录内再取 mtime 最新的一个：仓库内 ps-plugin/dist 优先，其次仓库外 ../ps-plugin/dist
//（当前包在仓库外）。zip 内含 .ccx 与一键安装脚本，两处候选命中都走同一条路由，前端链接不用跟着改。
const PS_PLUGIN_DIST_CANDIDATES = [
  path.join(ROOT_DIR, 'ps-plugin', 'dist'),
  path.join(ROOT_DIR, '..', 'ps-plugin', 'dist'),
]
function latestPsPluginInstaller() {
  for (const dir of PS_PLUGIN_DIST_CANDIDATES) {
    try {
      // 只认插件安装包命名（rasgo-canvas-ps-plugin-*.zip）：dist 里可能并存探针等其他 zip，
      // 若不过滤文件名，「mtime 最新的 zip」会把探针当成插件包（2026-11-19 抓出）。
      const names = fs.readdirSync(dir).filter((name) => {
        const lower = name.toLowerCase()
        return lower.endsWith('.zip') && lower.startsWith('rasgo-canvas-ps-plugin-')
      })
      if (!names.length) continue
      const latest = names
        .map((name) => ({ name, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
      return path.join(dir, latest.name)
    } catch { /* 目录不存在或不可读，试下一个候选 */ }
  }
  return null
}
app.get('/api/downloads/ps-plugin-installer.zip', (req, res) => {
  if (!credits.allows(req.auth && req.auth.user, 'psPlugin')) return fail(res, '当前账号无 PS 插件权限', 403)
  const file = latestPsPluginInstaller()
  if (!file) return fail(res, '插件安装包不存在：两处候选目录都没有 zip 安装包', 404)
  const name = path.basename(file)
  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('Content-Disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`)
  // 安装包会随版本替换，但 URL 固定。不设任何缓存头时浏览器可做启发式缓存，
  // 换包后旧 zip 会被继续命中（实测两台电脑表现不一致、强刷才拿到新包）。
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  fs.createReadStream(file).pipe(res)
})

// ── 版本：PS 插件最新版本号（2026-11-18）─────────────────────────────
// 插件启动时查一次，用来提示「有新版」。与下载路由同源取最新 zip、同套 no-store 头防 CF 缓存版本号。
// 从安装包文件名解析版本：rasgo-canvas-ps-plugin-v<主>.<次>.<修>-…-installer.zip。
// 返回 { ok:true, version, zip }；取不到 zip 时 version/zip 均为空串（不报错）。
function parsePsPluginVersion(fileName) {
  const m = /v(\d+\.\d+\.\d+)/i.exec(String(fileName || ''))
  return m ? m[1] : ''
}
app.get('/api/downloads/ps-plugin-version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  const file = latestPsPluginInstaller()
  if (!file) return ok(res, { version: '', zip: '' })
  const name = path.basename(file)
  return ok(res, { version: parsePsPluginVersion(name), zip: name })
})

// ── 自动更新 payload：最新版三件套文本（2026-11-19）─────────────────────
// 插件端 GET 一次拿 { version, files:{main.js,index.html,manifest.json} }，用于静默覆盖安装。
// 与 version/installer 同源：用 latestPsPluginInstaller() 定位最新 zip，读**同目录**的
// ps-plugin-payload.json（发布时与 zip 一起产出）。no-store 头与 version 路由一致；未登录由上游
// auth.serviceAuthOrSession 统一 401。payload 缺失/损坏一律 fail 404（不返回半截数据）。
app.get('/api/downloads/ps-plugin-payload', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  const file = latestPsPluginInstaller()
  if (!file) return fail(res, '插件更新清单不存在：两处候选目录都没有 zip 安装包', 404)
  const payloadPath = path.join(path.dirname(file), 'ps-plugin-payload.json')
  let raw
  try {
    raw = fs.readFileSync(payloadPath, 'utf8')
  } catch {
    return fail(res, '插件更新清单不存在：与安装包同目录没有 ps-plugin-payload.json', 404)
  }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch (error) {
    return fail(res, '插件更新清单解析失败：' + (error instanceof Error ? error.message : String(error)), 500)
  }
  return ok(res, payload)
})

// ── 账号管理 ─────────────────────────────────────────────────────────
// 本人改密：任何人都可以改自己的密码（需验原密码）。
app.post('/api/auth/password', (req, res) => {
  try {
    const result = auth.changeOwnPassword(req.auth.user, req.body?.oldPassword, req.body?.newPassword, req.auth.sessionId)
    // 返回的 user 必须带真余额（2026-11-14 修复）：前端用它整体覆盖本地用户，
    // 漏掉 credits 会让「刚改完密码」的账户菜单显示 0 分，而面板里还是原余额。
    // 与登录 / auth.status / auth.users 三处同一口径。
    const user = auth.userById(req.auth.user.id)
    ok(res, { ...result, user: { ...user, credits: credits.ensureAccount(user.id).balance } })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 超管保护（2026-12-10 安全修复）：前端 config-users.tsx canEditTarget 只是 UI 拦截，后端必须同等校验——
// 非超管不得对超管账号做任何写操作（改角色/状态/展示名/features、重置密码、删除、吊销 token），
// 也不得把任何账号创建或提升为超管。「至少保留一个超管」由 auth.updateUser/deleteUser 兜底。
function isSuperadminActor(req) {
  return req.auth?.user?.role === 'superadmin'
}
function denyIfSuperadminTarget(req, res) {
  if (isSuperadminActor(req)) return false
  const target = auth.userById(req.params.id)
  if (target && target.role === 'superadmin') {
    fail(res, '只有超级管理员才能操作超级管理员账号', 403)
    return true
  }
  return false
}

// 以下均需管理员。
app.get('/api/auth/users', auth.requireAdmin, (_req, res) => {
  // 用户列表带真实余额（2026-11-13）：管理员在账号管理里要能看见每人剩多少分。
  // 与登录/status 两处同一口径 —— 漏一处就会出现「有时有余额、有时没有」的怪现象。
  try {
    const users = auth.listAuthUsers().map((user) => {
      try {
        return { ...user, credits: credits.ensureAccount(user.id).balance }
      } catch {
        return { ...user, credits: 0 }
      }
    })
    ok(res, { users })
  }
  catch (e) { fail(res, str(e.message || e), 500) }
})

app.post('/api/auth/users', auth.requireAdmin, (req, res) => {
  try {
    if (req.body?.role === 'superadmin' && !isSuperadminActor(req)) return fail(res, '只有超级管理员才能创建超级管理员账号', 403)
    const user = auth.createUser({
      username: req.body?.username,
      password: req.body?.password,
      displayName: req.body?.displayName,
      role: req.body?.role,
    })
    ok(res, { user })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.patch('/api/auth/users/:id', auth.requireAdmin, (req, res) => {
  try {
    if (denyIfSuperadminTarget(req, res)) return
    if (req.body?.role === 'superadmin' && !isSuperadminActor(req)) return fail(res, '只有超级管理员才能授予超级管理员角色', 403)
    // 允许改自己之外的用户；改自己时禁止自我降级/停用（防呆，避免把自己锁在外面）。
    if (req.params.id === req.auth.user.id) {
      if (req.body?.role !== undefined && req.body.role !== req.auth.user.role) return fail(res, '不能修改自己的角色', 400)
      if (req.body?.status !== undefined && req.body.status !== req.auth.user.status) return fail(res, '不能停用自己的账号', 400)
      // 功能权限同理：改自己的 features 可能把自己（唯一管理员）的入口关掉，锁在门外。
      if (req.body?.features !== undefined) return fail(res, '不能修改自己的功能权限', 400)
    }
    const user = auth.updateUser(req.params.id, { role: req.body?.role, status: req.body?.status, displayName: req.body?.displayName, features: req.body?.features })
    ok(res, { user })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 管理员重置密码：下次登录该用户必须自己再改一次。
app.post('/api/auth/users/:id/password', auth.requireAdmin, (req, res) => {
  try {
    if (denyIfSuperadminTarget(req, res)) return
    const result = auth.resetPassword(req.params.id, req.body?.password)
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.delete('/api/auth/users/:id', auth.requireAdmin, (req, res) => {
  try {
    if (req.params.id === req.auth.user.id) return fail(res, '不能删除自己的账号', 400)
    if (denyIfSuperadminTarget(req, res)) return
    const result = auth.deleteUser(req.params.id)
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── per-user API Token（2026-11-17，PS 插件等桌面客户端）──────────────────
// token 即身份：命中 auth_users.api_token_hash 即以该账号放行（auth.serviceAuthOrSession 第②路），
// 计费/功能权限/模型脱敏全部按该账号生效，无任何特例逻辑。
// 用户管理列表的「是否启用」由 publicUser.apiTokenEnabled 布尔标记下发，指纹与明文永不出库。
app.post('/api/auth/api-token', (req, res) => {
  if (!credits.allows(req.auth && req.auth.user, 'psPlugin')) return fail(res, '当前账号无 PS 插件 / API Token 权限', 403)
  // 本人生成/重置：明文只在本次响应里出现一次，前端提示「立即保存」。重置 = 旧 token 即刻失效。
  try {
    const result = auth.generateApiToken(req.auth.user.id)
    ok(res, { ...result, apiTokenEnabled: true })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.delete('/api/auth/api-token', (req, res) => {
  // 本人撤销。
  ok(res, auth.revokeApiToken(req.auth.user.id))
})

app.delete('/api/auth/users/:id/api-token', auth.requireAdmin, (req, res) => {
  // 管理员吊销任意账号的 token（用户管理里的吊销入口；本人撤销走上面一条）。
  try {
    if (denyIfSuperadminTarget(req, res)) return
    ok(res, auth.revokeApiToken(req.params.id))
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 公网图床上行（sm.ms）：本地图片 → 公网 https URL ──
app.use(require('./imageHost').router)

// ── M3 生成双轨·内置网关：/api/settings + /api/v1/* OpenAI 兼容 facade ──
// 路由自带 /api 前缀，需在 requireAuth 之后挂载（cookie 会话鉴权）
app.use(require('./aiGateway').router)

// ── AI 超分（Real-ESRGAN 本地推理）：/api/v1/images/upscale ──
// 与「放大」（Canvas 插值）不同，这里走真实超分模型重建细节。
// 同样自带 /api 前缀，需在 requireAuth 之后挂载。
const upscaleModule = require('./upscale')
app.use(upscaleModule.router)

// ── AI 抠图（BiRefNet 本地推理）：/api/v1/images/matting ──
// 与超分同构：常驻 Python 服务 + 按需拉起 + 闲置关闭。
// 输出永远是带 alpha 的 PNG，且**尺寸与输入完全一致**（抠图不缩放交付物）。
const mattingModule = require('./matting')
app.use(mattingModule.router)

// ── 原生 Gemini Nano Banana 3 工具：SVG 分层 + 单次多图拆层 ──
const svgToolsModule = require('./svgTools')
app.use(svgToolsModule.router)

// ── M3-4 mock 供应商：本机 openai-compat 假上游，供双轨 E2E 验收 ──
// 仅服务端 fetch 直连（无 cookie），故不挂在 /api 之下、不参与会话鉴权；
// ENABLE_MOCK_PROVIDER=0 可关闭。data/providers.json 的 base_url 指向
// http://127.0.0.1:<PORT>/mock 即可让「内置网关」走通图/视频全链路。
//
// ⚠️ 因为它不参与鉴权，一旦服务被发布到公网（隧道 / 反代），`/mock` 就是**匿名可达**的
// 假上游：实测公网 `POST https://<域名>/mock/v1/chat/completions` 返回 200。
// 虽然吐的是假数据、拿不到任何凭据，但没有理由把它敞开 —— 这里加一道**仅回环**闸门：
// 内置网关是服务端自己 fetch `127.0.0.1:<PORT>/mock`，源地址必然是回环，不受影响。
function isLoopback(req) {
  const address = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '')
  return address === '127.0.0.1' || address === '::1' || address === 'localhost'
}

if (process.env.ENABLE_MOCK_PROVIDER !== '0') {
  app.use('/mock', (req, res, next) => {
    if (isLoopback(req)) return next()
    res.status(403).json({ error: { message: 'mock provider is loopback-only', type: 'forbidden' } })
  })
  /* mockProvider excluded in open edition */
}

// ── canvas-app（fork 无限画布）：文档级透传 CRUD ─────────────────────
app.get('/api/canvas-app/projects', (req, res) => {
  // 支持 ?summary=1 轻量摘要模式（仅读元信息与 summary_json 列，不碰 doc_json 大列）；
  // 默认不带参数保持全量 doc 返回以兼容老客户端与外围工具。
  // · private：不许隧道/CDN/代理存一份共享副本；
  // · no-cache：浏览器可以存，但**每次都得回源验证** —— 内容没变走 304（0 字节）。
  res.setHeader('Cache-Control', 'private, no-cache')
  try {
    const summaryOnly = req.query.summary === '1' || req.query.summary === 'true'
    const etag = canvasAppModel.listDocsEtag(req.auth.user, summaryOnly ? 'summary' : 'full')
    res.setHeader('ETag', etag)
    if (req.headers['if-none-match'] === etag) return res.status(304).end()
    const projects = summaryOnly
      ? canvasAppModel.listDocsSummary(req.auth.user)
      : canvasAppModel.listDocs(req.auth.user)
    ok(res, { projects })
  }
  catch (e) { fail(res, str(e.message || e)) }
})

app.post('/api/canvas-app/projects', (req, res) => {
  try { ok(res, { project: canvasAppModel.createDoc(req.auth.user, req.body || {}) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

app.get('/api/canvas-app/projects/:id', (req, res) => {
  try { ok(res, { project: canvasAppModel.getDoc(req.params.id, req.auth.user) }) }
  catch (e) { fail(res, str(e.message || e), 404) }
})

app.put('/api/canvas-app/projects/:id', (req, res) => {
  try {
    const project = canvasAppModel.updateDoc(req.params.id, req.auth.user, req.body || {})
    // 不回 doc：保存请求体已经是整份文档（实测 152KB），再原样回一份等于让隧道多跑一趟下行。
    // 在途时间越长，下一次防抖保存越容易撞上自己刚发出去的那一份（2026-10-03 的自撞弹窗成因之一）。
    // 前端只用这里的 version，文档它自己就有。
    ok(res, { project: { ...project, doc: undefined } })
  }
  catch (e) {
    // 版本不一致 = 有一次保存先落了地。409 + 服务端当前版本 + 那一次是谁写的（lastWriter），
    // 让前端分得清"自己上一个在途请求"和"别的页面/设备"，而不是无脑打断用户。
    if (e && e.code === 'canvas_conflict') {
      return res.status(409).json({ ok: false, conflict: true, error: str(e.message || e), version: e.serverVersion, lastWriter: e.lastWriter ?? null })
    }
    fail(res, str(e.message || e))
  }
})

app.patch('/api/canvas-app/projects/:id', (req, res) => {
  try {
    const result = canvasAppModel.patchDoc(req.params.id, req.auth.user, req.body || {})
    ok(res, result)
  }
  catch (e) {
    if (e && e.code === 'canvas_conflict') {
      return res.status(409).json({
        ok: false,
        conflict: true,
        needFullSync: Boolean(e.needFullSync),
        error: str(e.message || e),
        version: e.serverVersion,
        lastWriter: e.lastWriter ?? null,
      })
    }
    fail(res, str(e.message || e))
  }
})

app.post('/api/canvas-app/projects/:id/rename', (req, res) => {
  try { ok(res, { project: canvasAppModel.renameDoc(req.params.id, req.auth.user, req.body?.title) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

app.post('/api/canvas-app/projects/:id/pin', (req, res) => {
  try { ok(res, { project: canvasAppModel.pinDoc(req.params.id, req.auth.user, Boolean(req.body?.pinned)) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

app.post('/api/canvas-app/projects/delete', (req, res) => {
  try { ok(res, { deleted: canvasAppModel.deleteDocs(req.body?.ids, req.auth.user) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

app.get('/api/canvas-app/projects/:id/versions', (req, res) => {
  try { ok(res, { versions: canvasAppModel.listDocVersions(req.params.id, req.auth.user) }) }
  catch (e) { fail(res, str(e.message || e), 404) }
})

app.post('/api/canvas-app/projects/:id/versions', (req, res) => {
  try { ok(res, { version: canvasAppModel.createDocVersion(req.params.id, req.auth.user, req.body?.label) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

app.post('/api/canvas-app/projects/:id/versions/:versionId/restore', (req, res) => {
  try { ok(res, { project: canvasAppModel.restoreDocVersion(req.params.id, req.auth.user, req.params.versionId) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

// ── P2-1：画布全量编排对外 REST + 直连 Streamable HTTP MCP (/api/mcp) ─────
app.get('/api/mcp/canvas/:id', (req, res) => {
  if (!credits.allows(req.auth && req.auth.user, 'mcpAccess')) return fail(res, '当前账号无 MCP 接入权限', 403)
  try {
    const docRow = canvasAppModel.getDoc(req.params.id, req.auth.user)
    const summary = req.query.summary === '1' || req.query.summary === 'true'
    const nodeIds = typeof req.query.nodeIds === 'string' && req.query.nodeIds.trim()
      ? req.query.nodeIds.split(',').map((s) => s.trim()).filter(Boolean)
      : null
    ok(res, { snapshot: mcpCanvasDoc.sanitizeSnapshotDoc(docRow, { summary, nodeIds }) })
  } catch (e) { fail(res, str(e.message || e), 404) }
})

app.post('/api/mcp/canvas/:id/ops', (req, res) => {
  if (!credits.allows(req.auth && req.auth.user, 'mcpAccess')) return fail(res, '当前账号无 MCP 接入权限', 403)
  try {
    const result = mcpCanvasDoc.applyCanvasOps(req.params.id, req.auth.user, req.body?.ops, {
      expectedVersion: req.body?.expectedVersion,
      operationId: req.body?.operationId,
    })
    ok(res, { result })
  } catch (e) {
    res.status(e.status || 400).json({
      error: { message: str(e.message || e), ...(e.currentVersion !== undefined ? { currentVersion: e.currentVersion } : {}) },
    })
  }
})

app.delete('/api/mcp', (_req, res) => {
  res.status(204).end()
})

require('./mcpExtraRoutes').mount(app, { fsStore })

function createLoopbackRestCall(incomingReq, timeoutMs = 120000) {
  return (method, targetPath, bodyObj) =>
    new Promise((resolve) => {
      const payload = bodyObj == null ? null : Buffer.from(JSON.stringify(bodyObj), 'utf8')
      const forwardHeaders = { 'Content-Type': 'application/json' }
      for (const h of ['authorization', 'cookie', 'x-mcp-service-token', 'x-mcp-act-as', 'x-api-token']) {
        const val = incomingReq.headers[h]
        if (typeof val === 'string' && val) forwardHeaders[h] = val
      }
      if (payload) forwardHeaders['Content-Length'] = payload.length
      const req = http.request(
        { hostname: '127.0.0.1', port: PORT, path: targetPath, method, headers: forwardHeaders, timeout: timeoutMs },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            try { resolve({ status: res.statusCode, json: JSON.parse(text) }) }
            catch { resolve({ status: res.statusCode, json: { raw: text.slice(0, 2000) } }) }
          })
        },
      )
      req.on('timeout', () => { req.destroy(); resolve({ error: `upstream timeout after ${timeoutMs}ms` }) })
      req.on('error', (err) => resolve({ error: err.message }))
      if (payload) req.end(payload)
      else req.end()
    })
}

app.post('/api/mcp', async (req, res) => {
  if (!credits.allows(req.auth && req.auth.user, 'mcpAccess')) return fail(res, '当前账号无 MCP 接入权限', 403)
  const readOnly = req.query.readOnly === '1' || req.query.readOnly === 'true'
  const pinnedCanvasId = String(req.query.canvasId || '').trim()
  const restCall = createLoopbackRestCall(req)
  const payload = req.body
  const messages = Array.isArray(payload) ? payload : [payload]
  const requests = messages.filter((m) => m && typeof m === 'object' && m.method && m.id !== undefined && m.id !== null)
  if (!requests.length) return res.status(202).end()
  const responses = []
  for (const msg of requests) {
    const { id, method, params } = msg
    if (method === 'initialize') {
      const clientVersion = String(params?.protocolVersion || '')
      const pv = ['2025-06-18', '2025-03-26'].includes(clientVersion) ? clientVersion : '2025-06-18'
      responses.push({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: pv,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'rasgo-canvas-http-mcp', version: '1.3.0' },
        },
      })
    } else if (method === 'ping') {
      responses.push({ jsonrpc: '2.0', id, result: {} })
    } else if (method === 'tools/list') {
      responses.push({ jsonrpc: '2.0', id, result: { tools: mcpToolCore.getScopedMcpTools({ readOnly, canvasId: pinnedCanvasId }) } })
    } else if (method === 'resources/list') {
      try {
        const list = await mcpToolCore.listMcpResources({ restCall, pinnedCanvasId })
        responses.push({ jsonrpc: '2.0', id, result: { resources: list } })
      } catch (err) {
        responses.push({ jsonrpc: '2.0', id, error: { code: -32603, message: str(err?.message || err) } })
      }
    } else if (method === 'resources/read') {
      const uri = String(params?.uri || '')
      try {
        const data = await mcpToolCore.readMcpResource({ uri, restCall, pinnedCanvasId })
        responses.push({
          jsonrpc: '2.0',
          id,
          result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] },
        })
      } catch (err) {
        responses.push({ jsonrpc: '2.0', id, error: { code: -32002, message: str(err?.message || err) } })
      }
    } else if (method === 'tools/call') {
      const toolName = String(params?.name || '')
      const args = params?.arguments || {}
      const result = await mcpToolCore.executeSharedMcpTool({
        name: toolName,
        args,
        restCall,
        readOnly,
        pinnedCanvasId,
      })
      responses.push({ jsonrpc: '2.0', id, result })
    } else {
      responses.push({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  }
  res.json(Array.isArray(payload) ? responses : responses[0])
})

// ── 无限画布：目录 / 列表 ────────────────────────────────────────────
app.get('/api/canvas', (req, res) => {
  try { ok(res, { canvases: canvasModel.listCanvases(req.auth.user) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

app.get('/api/canvas/trash', (req, res) => {
  try { ok(res, { canvases: canvasModel.listTrashedCanvases(req.auth.user) }) }
  catch (e) { fail(res, str(e.message || e)) }
})

app.get('/api/canvas/project-pages', (req, res) => {
  try {
    const user = req.auth.user
    const canvasRootId = canvasRootFolderId(user.id)
    const own = fsStore.listChildren(canvasRootId).nodes
      .filter((node) => node.type === 'folder' && !fsStore.isInTrash(node.id))
      .map((node) => ({ id: node.id, name: node.name, mine: true, updatedAt: (node.updated_ts || 0) * 1000 }))
    const pages = new Map(own.map((page) => [page.id, page]))
    for (const canvas of canvasModel.listCanvases(user)) {
      if (!canvas.projectId || pages.has(canvas.projectId)) continue
      const folder = fsStore.getNode(canvas.projectId)
      pages.set(canvas.projectId, {
        id: canvas.projectId,
        name: folder?.name || canvas.title || '共享项目',
        mine: canvas.mine !== false,
        updatedAt: canvas.updatedAt || Date.now(),
      })
    }
    ok(res, { pages: [...pages.values()] })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.post('/api/canvas/project-pages', (req, res) => {
  try {
    const folder = fsStore.createCanvasProjectFolder(req.auth.user.id, String(req.body?.name || '').trim() || '未命名项目')
    ok(res, { page: { id: folder.id, name: folder.name, mine: true, updatedAt: (folder.updated_ts || 0) * 1000 } })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.patch('/api/canvas/project-pages/:id', (req, res) => {
  try {
    const userId = req.auth.user.id
    const canvasRootId = canvasRootFolderId(userId)
    const folder = fsStore.getNode(String(req.params.id || ''))
    if (!folder || folder.type !== 'folder' || folder.ownerId !== userId || folder.parentId !== canvasRootId || fsStore.isInTrash(folder.id)) {
      return fail(res, '项目分类不存在或没有权限', 404)
    }
    const name = String(req.body?.name || '').trim()
    if (!name) return fail(res, '项目分类名称不能为空', 400)
    const saved = fsStore.renameNode(folder.id, name)
    ok(res, { page: { id: saved.id, name: saved.name, mine: true, updatedAt: (saved.updated_ts || 0) * 1000 } })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.delete('/api/canvas/project-pages/:id', (req, res) => {
  try {
    const user = req.auth.user
    const canvasRootId = canvasRootFolderId(user.id)
    const folder = fsStore.getNode(String(req.params.id || ''))
    if (!folder || folder.type !== 'folder' || folder.ownerId !== user.id || folder.parentId !== canvasRootId || fsStore.isInTrash(folder.id)) {
      return fail(res, '项目分类不存在或没有权限', 404)
    }
    const count = canvasModel.listCanvases(user).filter((canvas) => canvas.projectId === folder.id && canvas.mine !== false).length
    if (count) return fail(res, `该分类中还有 ${count} 个画布，请先移动或删除这些画布`, 409)
    fsStore.removeNode(folder.id)
    ok(res, { removed: true })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 渠道完整配置（管理员）：供配置页在**任意来源**（本机 / 局域网 / 外网隧道）渲染同一份渠道清单 ──
// 为什么需要它：渠道此前只存在各自浏览器的 localStorage 里，而 localStorage 按 origin 隔离 ——
// 在 http://127.0.0.1:3230 配好的渠道，换到 https://xxx.trycloudflare.com 打开就是一片空白
// （虽然两边共用同一个服务端 providers.json）。管理员需要「换个域名进来也能看到并改」。
// 与 /api/canvas/engines 的区别：那个是给引擎目录页用的脱敏视图（base_url 恒为 "configured"、
// 不给 key），本接口是给配置编辑器用的**可编辑**视图，所以返回真实 base_url 与 api_key。
// ⚠️ 因此必须挂在 requireAdmin 之后 —— 它等于把 data/providers.json 的全部凭据下发给会话持有者。
// 公网化后要收紧的话，首选「不返回 api_key、只返回 has_key」：保存时留空即可保留原值
// （syncProviderChannel 只在 apiKey 非空时才覆盖）。
app.get('/api/canvas/providers', auth.requireAdmin, (_req, res) => {
  try {
    // 按 data/model-order.json 的全局顺序排（原始 engine 形态上排：键用 provider.id + model.model）。
    // 管理员登录时 hydrateChannelsFromServer 用水合这份的顺序建直连渠道，画布下拉据此排——
    // 这是「管理员自己拖完能看到顺序变化」的关键一层（只排 settings 条目的话普通用户看得到、管理员看不到）。
    const rankMap = modelOrder.readRankMap()
    const providers = modelOrder.sortProviders(engines.allProviders()).map((provider) => ({
      id: provider.id,
      name: provider.name,
      enabled: provider.enabled !== false,
      baseUrl: String(provider.base_url || ''),
      apiKey: String(provider.api_key || ''),
      apiFormat: String(provider.protocol || 'openai-compat').toLowerCase() === 'openai-compat' ? 'openai' : String(provider.protocol || ''),
      source: String(provider.source || ''),
      sort: Number(provider.sort || 0),
      models: (provider.models || []).map((model) => ({
        name: model.model,
        caps: model.caps || [],
        // 全局名次（2026-12-16 用户需求：模型显示顺序按管理员后台配置）：前端水合后据此归并排序。
        rank: rankMap.has(modelOrder.entryKey(provider.id, model.model)) ? rankMap.get(modelOrder.entryKey(provider.id, model.model)) : Number.MAX_SAFE_INTEGER,
        // label（2026-11-14）：管理员在「内置网关模型」里起的自定义显示名。
        // 这个路由**自己拼了一份映射、不走 engineCatalog.toPublic** —— 漏掉这一行，
        // 前端水合成直连渠道时 label 永远是 undefined，admin 下拉就只能显示上游原名
        // （实测踩过：SR 的 9 个模型全是 label=undefined，而 providers.json 里明明写着）。
        // 该路由是 requireAdmin，下发 label 不存在对外泄漏问题。
        ...(String(model.label || '').trim() ? { label: String(model.label).trim() } : {}),
        ...(model.videoSpec && typeof model.videoSpec === 'object' ? { videoSpec: model.videoSpec } : {}),
        ...(model.imageSpec && typeof model.imageSpec === 'object' ? { imageSpec: model.imageSpec } : {}),
      })),
    }))
    ok(res, { providers })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

// 引擎目录：仅公开元数据，隐藏真实凭据
app.get('/api/canvas/engines', (_req, res) => {
  engines.ensureCatalogFresh().catch(() => {})
  try {
    const providers = engines.listProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol,
      source: provider.source,
      cli_tool: provider.cli_tool,
      models: (provider.models || []).map((model) => ({ ...model, intents: [] })),
      rh_apps: [],
      rh_workflows: [],
      enabled: provider.enabled,
      sort: provider.sort,
      cap_sort: provider.cap_sort,
      has_key: provider.api_key_set,
      has_wallet_key: false,
      base_url: provider.base_url ? 'configured' : '',
    }))
    ok(res, { providers })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

// ── 用户数据快照：让「配置 / 工作台历史」跟账号走，而不是跟网址走 ──
// 起因：localStorage / IndexedDB 按 origin 隔离，同一账号在本机配好的渠道、
// 生图工作台历史，换到外网域名打开就全没了（画布文档与素材 blob 本就在服务端，不受影响）。
// 这里按 user_id 存这几块 JSON 快照。⚠️ 路径里没有用户 id，一律取自会话，
// 所以**不存在越权读别人数据**的可能（这也是当初没直接复活旧版 /api/user-data 的原因）。
//
// ⚠️ 资产**不走这里**（2026-09-19 起）：整份快照存不下「增删改」语义，且空数组是真值
// 导致过一次「登录即清空本机资产库」的事故。资产改走下面的 /api/user-assets（逐条 + 墓碑）。
// 域白名单里仍保留 'assets' 只为读旧数据，不再写入。
app.get('/api/user-data/:domain', (req, res) => {
  try {
    const snapshot = userData.readUserData(req.auth.user.id, req.params.domain)
    ok(res, { domain: String(req.params.domain), data: snapshot ? snapshot.data : null, updatedAt: snapshot ? snapshot.updatedAt : '' })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/user-data/:domain', (req, res) => {
  try {
    const record = userData.writeUserData(req.auth.user.id, req.params.domain, req.body?.data)
    // 个人渠道保存后立即失效解析缓存，否则 TTL 内网关仍按旧渠道转发（见 userChannels.js）。
    if (req.params.domain === 'user-channels') userChannels.invalidatePersonalProviders(req.auth.user.id)
    ok(res, { domain: record.domain, data: record.data, updatedAt: record.updatedAt })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.delete('/api/user-data/:domain', (req, res) => {
  try {
    ok(res, { deleted: userData.deleteUserData(req.auth.user.id, req.params.domain) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 资产库：逐条记录 + 墓碑，让「增 / 删 / 改」跨设备语义一致 ──
// 为什么不用上面那个整份快照：① 整份替换没有合并语义，A 机加 / B 机加会互相覆盖；
// ② 快照存的是数组，空数组是真值，前端 `if (snapshot.data)` 把「服务端存着 []」当成
// 「服务端有数据」→ 每次登录用空数组覆盖本机资产库，自锁（实测五个账号全被写成 []）。
// 现在按 (user_id, asset_id) 存，删除落墓碑（deleted_at），前端按 id 并集合并。
// ⚠️ 路径里同样没有用户 id，归属取自会话。
app.get('/api/user-assets', (req, res) => {
  try {
    const since = Number(req.query.since) || 0
    ok(res, { since, records: userAssets.listAssetRecords(req.auth.user.id, since) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/user-assets', (req, res) => {
  try {
    const result = userAssets.writeAssetRecords(req.auth.user.id, req.body?.records)
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 资产分组记录（2026-10-27）───────────────────────────────────────────────
// 逐条增量同步（upsert + 墓碑），同资产库/工作流模板机制。
// ⚠️ 别改回 /api/user-data/asset-groups 那份整份快照：快照是无条件覆盖，任何一台本机分组为
// 空的设备登录后回传一次就会把别处的分组全部抹掉（实测踩过：admin 的分组在换电脑登录后消失，
// 而资产上的 groupId 还在），且删除无法传播。详见 userAssetGroups.js 顶部说明。
app.get('/api/user-asset-groups', (req, res) => {
  try {
    const since = Number(req.query.since) || 0
    ok(res, { since, records: userAssetGroups.listGroupRecords(req.auth.user.id, since) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/user-asset-groups', (req, res) => {
  try {
    const result = userAssetGroups.writeGroupRecords(req.auth.user.id, req.body?.records)
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── Agent 线程记录（2026-10-23）───────────────────────────────────────────────
// 逐条增量同步（upsert），同资产库机制：A 机新增、B 机新增 → 并集；删除走墓碑传
// 播。时间戳在 payload 里（thread.createdAt/updatedAt），跟着记录过海，另一台
// 机器合并出来的线程缺时间戳会排序错乱。
app.get('/api/agent-threads', (req, res) => {
  try {
    const since = Number(req.query.since) || 0
    ok(res, { since, records: agentThreads.listThreadRecords(req.auth.user.id, since) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/agent-threads', (req, res) => {
  try {
    const result = agentThreads.writeThreadRecords(req.auth.user.id, req.body?.records)
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 工作流模板记录（2026-10-25）──────────────────────────────────────────────
// 逐条增量同步（upsert），同资产库/线程机制：模板是「逐条增/删/改」的数据，整份快照
// 表达不了删除传播（A 机删了、B 机的整份上传会把死模板救活）。删除走墓碑传播。
app.get('/api/workflow-templates', (req, res) => {
  try {
    const since = Number(req.query.since) || 0
    ok(res, { since, records: workflowTemplates.listTemplateRecords(req.auth.user.id, since) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/workflow-templates', (req, res) => {
  try {
    const result = workflowTemplates.writeTemplateRecords(req.auth.user.id, req.body?.records)
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 智能工具历史记录（2026-12-15）──────────────────────────────────────────────
// 逐条增量同步（upsert + 墓碑），同资产库 / 分组 / 工作流模板机制：
// A 机新增、B 机新增 → 并集；单条删除 / 清空走墓碑传播，空设备不会抹掉云端历史。
app.get('/api/smart-tools-history', (req, res) => {
  try {
    const since = Number(req.query.since) || 0
    ok(res, { since, records: smartToolsHistory.listSmartToolsHistoryRecords(req.auth.user.id, since) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/smart-tools-history', (req, res) => {
  try {
    const result = smartToolsHistory.writeSmartToolsHistoryRecords(req.auth.user.id, req.body?.records)
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 全站生成历史轻量流水（画布 / 成片工坊统一入账，按需分页查询，不影响开画布速度）──────────
app.get('/api/generation-history', (req, res) => {
  try {
    const result = generationHistory.listHistory(req.auth.user.id, {
      source: req.query.source,
      kind: req.query.kind,
      q: req.query.q,
      limit: req.query.limit,
      before: req.query.before,
      beforeId: req.query.beforeId,
    })
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.post('/api/generation-history', (req, res) => {
  try {
    const result = generationHistory.recordHistory(req.auth.user.id, req.body || {})
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.delete('/api/generation-history/:id', (req, res) => {
  try {
    const deleted = generationHistory.deleteHistory(req.auth.user.id, req.params.id)
    ok(res, { deleted })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 渠道同步：前端「配置 → 渠道」保存时把整条渠道同步进 data/providers.json（按 baseUrl upsert，
// 匹配不到就新建），内置网关（= 各 provider models 的并集）据此显示。
// 前端加一个新渠道后无需再手改服务端文件。返回 {matched, created, providerId, models, skipped}。
// ⚠️ 会写全局 providers.json（含各渠道 API Key），限管理员 —— 普通用户不该改全团队共用的凭据。
app.post('/api/canvas/providers/sync-models', auth.requireAdmin, (req, res) => {
  try {
    const body = req.body || {}
    const result = engines.syncProviderChannel({
      providerId: str(body.providerId),
      createNew: Boolean(body.createNew),
      name: str(body.name),
      baseUrl: str(body.baseUrl),
      // 编辑渠道时改地址：传原 baseUrl 让服务端原地迁移既有 provider（否则会新建一条、
      // 旧的那条还在，前端水合出两条同名渠道）。见 engineCatalog.syncProviderChannel。
      previousBaseUrl: str(body.previousBaseUrl),
      apiKey: str(body.apiKey),
      apiFormat: str(body.apiFormat),
      protocol: str(body.protocol),
      models: Array.isArray(body.models) ? body.models : [],
    })
    ok(res, result)
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 模型显示名（2026-11-14「改名入口」）：管理员在内置网关清单里给模型改 label，
// 写 providers.json（label 优先展示；空串=删字段回退模型名）。安全边界见 engineCatalog.setModelLabel。
// ⚠️ setModelLabel 是 async（写盘串行闸）：**必须 await** —— 不 await 时 ok(res, Promise) 展开成空对象，
// 前端拿不到 matched/label（踩过：响应只剩 {"ok":true}，写入其实成功了，但界面无从判断）。
app.put('/api/canvas/providers/model-label', auth.requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    const providerId = str(body.providerId)
    // 本地引擎 local-comfyui 是前端合成的渠道、不在 providers.json 里（engineCatalog.setModelLabel
    // 的 loadProviders().find 查不到会 matched:false）：名字单独写 data/model-labels.json，
    // 只收 LOCAL_MODEL_CATALOG 的 7 个白名单模型。其它 providerId 照旧走 engines.setModelLabel。
    if (providerId === modelAccess.LOCAL_PROVIDER_ID) {
      ok(res, await modelLabels.setLabel(providerId, str(body.model), body.label))
      return
    }
    ok(res, await engines.setModelLabel(providerId, str(body.model), body.label))
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 视频模型参数规格：管理员在配置页为任意视频模型设置画幅/清晰度/时长/参考上限，写 providers.json。
// videoSpec=null 表示清空恢复内置默认。下一次 /api/settings 与 /api/canvas/providers 即热生效。
app.put('/api/canvas/providers/model-video-spec', auth.requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    ok(res, await engines.setModelVideoSpec(str(body.providerId), str(body.model), body.videoSpec ?? null))
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 生图模型参数规格：管理员在配置页为任意生图模型设置比例/自定义尺寸/分辨率/画质/最大张数/透明底/说明提示，写 providers.json。
// imageSpec=null 表示清空恢复内置默认。下一次 /api/settings 与 /api/canvas/providers 即热生效。
app.put('/api/canvas/providers/model-image-spec', auth.requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    ok(res, await engines.setModelImageSpec(str(body.providerId), str(body.model), body.imageSpec ?? null))
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 模型显示顺序（2026-11-27 方案 A+）：管理员在内置网关模型面板里拖拽排序 ──────────
// 存 data/model-order.json（走 DATA_DIR，测试/正式隔离），键 = `providerId::模型名` 的全局顺序。
// /api/settings 的 availableModelEntries 与 /api/canvas/providers 都按它排（见 aiGateway.publicModelEntries
// 与上面的 GET /api/canvas/providers）。仅 admin 可读写；普通用户拿到的是排好序的清单。
app.get('/api/canvas/providers/model-order', auth.requireAdmin, (_req, res) => {
  try {
    ok(res, { order: modelOrder.readModelOrder() })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

app.put('/api/canvas/providers/model-order', auth.requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    // 只收字符串数组；归一/去重/坏项丢弃在 modelOrder.writeModelOrder 内完成。
    if (!Array.isArray(body.order)) return fail(res, '缺少 order 数组', 400)
    ok(res, { order: await modelOrder.writeModelOrder(body.order) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 团队级「隐藏模型」清单（2026-12-09 用户拍板：admin 关掉 → 全站所有用户都看不见，持久化）。
// 存 data/model-hidden.json（走 DATA_DIR），键 = `providerId::模型名`（与前端 gatewayEntryKey 同口径）。
// 仅 admin 可读写；下发侧由 aiGateway.publicModelEntries/publicModelList 统一过滤。
app.get('/api/canvas/providers/model-hidden', auth.requireAdmin, (_req, res) => {
  try {
    ok(res, { hidden: modelHidden.readHidden() })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

app.put('/api/canvas/providers/model-hidden', auth.requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    if (!Array.isArray(body.hidden)) return fail(res, '缺少 hidden 数组', 400)
    const written = await modelHidden.writeHidden(body.hidden)
    modelAccess.syncFromLegacyHidden(written)
    ok(res, { hidden: written })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 模型可见性与按用户访问控制（三模式：all / allowlist / hidden，含本地引擎）──
function currentModelAccessSnapshot() {
  const keys = []
  for (const p of engines.allProviders()) {
    const pid = String((p && p.id) || '').trim()
    if (!pid) continue
    for (const m of p.models || []) {
      const name = String((m && m.model) || '').trim()
      if (name) keys.push(modelAccess.entryKeyOf(pid, name))
    }
  }
  for (const item of modelAccess.LOCAL_MODEL_CATALOG) {
    keys.push(modelAccess.entryKeyOf(item.providerId, item.name))
  }
  return modelAccess.buildAccessSnapshot(keys)
}

app.get('/api/admin/model-access', auth.requireAdmin, (_req, res) => {
  try {
    ok(res, currentModelAccessSnapshot())
  } catch (e) { fail(res, str(e.message || e), 500) }
})

app.put('/api/admin/model-access/model', auth.requireAdmin, async (req, res) => {
  try {
    const body = req.body || {}
    const rule = await modelAccess.setModelAccess(body.entryKey, { mode: body.mode, users: body.users })
    ok(res, { rule, ...currentModelAccessSnapshot() })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/admin/model-access/user/:userId', auth.requireAdmin, (req, res) => {
  try {
    const userId = str(req.params.userId)
    const body = req.body || {}
    if (body.reset === true) {
      modelAccess.resetUserModelAccess(userId)
    } else {
      if (!Array.isArray(body.updates)) return fail(res, '缺少 updates 数组', 400)
      modelAccess.setUserModelAccess(userId, body.updates)
    }
    ok(res, currentModelAccessSnapshot())
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.post('/api/admin/model-access/user/:userId/copy', auth.requireAdmin, (req, res) => {
  try {
    const targetUserId = str(req.params.userId)
    const sourceUserId = str(req.body && req.body.sourceUserId)
    if (!sourceUserId) return fail(res, '缺少源用户 ID', 400)
    modelAccess.copyUserModelAccess(sourceUserId, targetUserId)
    ok(res, currentModelAccessSnapshot())
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// 删除渠道：sync-models 只按 baseUrl upsert、从不删，所以界面上「删掉一条渠道」必须走这里
// 把 data/providers.json 那条一起删掉 —— 否则管理员登录时 hydrateChannelsFromServer() 会按
// 服务端清单把它重新水合回来（表现为「删了刷新又出现」）。同样限管理员。
app.delete('/api/canvas/providers', auth.requireAdmin, (req, res) => {
  try {
    const providerId = str(req.query.providerId || (req.body && req.body.providerId))
    const baseUrl = str(req.query.baseUrl || (req.body && req.body.baseUrl))
    if (!providerId && !baseUrl) return fail(res, '缺少 providerId 或 baseUrl', 400)
    ok(res, engines.deleteProviderChannel(baseUrl, providerId))
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 团队默认（管理员统一配置的偏好）────────────────────────────────
// 偏好设置原本只存在各自浏览器的 localStorage 里，管理员改完同事看不到。
// 这里把管理员那一份落盘 data/team-defaults.json，普通用户登录后拉取并套用。
// GET 对所有登录用户开放（他们要用它）；PUT 限管理员（它就是全团队的默认值）。
app.get('/api/team-defaults', (req, res) => {
  try {
    const record = teamDefaults.readTeamDefaults()
    const merged = record
      ? { ...teamDefaults.defaultTeamPreferences, ...record.preferences }
      : { ...teamDefaults.defaultTeamPreferences }
    const preferences = teamDefaults.projectPreferencesForUser(
      merged,
      req.auth?.user,
      engines.allProviders(),
      engines.aliasIdFor,
    )
    // 没有记录时也要下发兜底值（目前只有 bridgeModeEnabled: false）—— 「桥接默认关闭」是产品
    // 默认行为，不能等管理员先点一次「发布为团队默认」才生效，否则在他发布前成员那边仍是开启的。
    ok(res, {
      teamDefaults: record
        ? { ...record, preferences }
        : { preferences, updatedAt: '', updatedBy: '' },
    })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

app.put('/api/team-defaults', auth.requireAdmin, (req, res) => {
  try {
    // 顺序很重要：**先过滤客户端输入、再铺兜底值**。
    // 反过来（先铺兜底再 spread 输入）会让非法值覆盖掉兜底 —— 实测 `bridgeModeEnabled: "false"`
    // 这类字符串会被 sanitize 丢掉，兜底的 `false` 也一起被顶掉了，结果文件里这个键直接消失。
    const sanitized = teamDefaults.sanitizePreferences(req.body?.preferences)
    const record = teamDefaults.writeTeamDefaults(
      { ...teamDefaults.defaultTeamPreferences, ...sanitized },
      req.auth?.user?.username || '',
    )
    ok(res, { teamDefaults: record })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.delete('/api/team-defaults', auth.requireAdmin, (req, res) => {
  try {
    if (fs.existsSync(teamDefaults.FILE)) fs.unlinkSync(teamDefaults.FILE)
    ok(res, { teamDefaults: null })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 画布公告（顶栏铃铛 + 红点，2026-10-28）──────────────────────────
// 一份内容推给全员：GET 所有登录用户可拉（items 倒序 + 当前账号 unreadIds）；
// POST /read 每人标自己的已读；PUT/DELETE 限管理员（发公告/删错）。
// 发公告用一条命令（模块头注释里有完整示例），或直接调 PUT 接口。
app.get('/api/announcements', (req, res) => {
  try {
    ok(res, {
      items: announcements.listAnnouncements(),
      unreadIds: announcements.listUnreadIds(req.auth.user.id),
    })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

app.post('/api/announcements/read', (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : undefined
    announcements.markRead(req.auth.user.id, ids)
    ok(res, { unreadIds: announcements.listUnreadIds(req.auth.user.id) })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

app.put('/api/announcements', auth.requireAdmin, (req, res) => {
  try {
    const record = announcements.addAnnouncement({
      title: req.body?.title,
      body: req.body?.body,
      createdBy: req.auth?.user?.username || '',
    })
    ok(res, { announcement: record })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 积分（2026-11-13）────────────────────────────────────────────────
// 余额 / 流水 / 兑换。扣费不在这里：出图链路的闸门在 aiGateway（云端轨）与
// /api/canvas/generate/async（本地轨），两条都在调上游之前 402。
app.get('/api/credits', (req, res) => {
  try {
    const user = req.auth.user
    const account = credits.ensureAccount(user.id)
    ok(res, { balance: account.balance, frozen: account.frozen })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

app.get('/api/credits/ledger', (req, res) => {
  try {
    const limit = Number(req.query?.limit) || 50
    ok(res, { items: credits.listLedger(req.auth.user.id, limit) })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

/** 兑换：任何登录用户都能兑自己的（余额不足时的自救入口）。带失败限流防暴力猜码。 */
app.post('/api/credits/redeem', (req, res) => {
  const user = req.auth.user
  const ip = resolveClientIp(req)
  try {
    if (!credits.allows(user, 'canRecharge')) return fail(res, '该账号不允许兑换积分', 403)
    const gate = credits.checkRedeemRateLimit(user.id, ip)
    if (gate.blocked) {
      return res.status(429).json({
        ok: false,
        error: `兑换尝试过于频繁，请 ${gate.retryAfterSec} 秒后再试`,
        retryAfterSec: gate.retryAfterSec,
      })
    }
    const result = credits.redeem(user.id, req.body?.code)
    ok(res, result)
  } catch (e) {
    const status = e.status || 400
    if (status === 404 || status === 409 || status === 410) {
      credits.recordRedeemFailure(user.id, ip)
    }
    fail(res, str(e.message || e), status)
  }
})

/** 定价表（只读，前端显示「本次预计 X 分」用；普通用户侧按 aliasId 脱敏渠道前缀）。 */
app.get('/api/credits/prices', (req, res) => {
  try {
    ok(res, { rules: priceRules.projectPriceRulesForUser(priceRules.listPriceRules(), req.auth?.user, engines.allProviders(), engines.aliasIdFor) })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

/** 建兑换码 / 改价：管理员。面额自定义（用户 2026-11-13 拍板）。 */
app.post('/api/credits/codes', auth.requireAdmin, (req, res) => {
  try {
    ok(res, { code: credits.createRedeemCode(req.body || {}) })
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

/** 批量建兑换码：管理员（商业化售卖发卡用，单次 1–500 个，明文仅本次返回）。 */
app.post('/api/credits/codes/batch', auth.requireAdmin, (req, res) => {
  try {
    ok(res, credits.createRedeemCodesBatch(req.body || {}))
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

app.put('/api/credits/prices', auth.requireAdmin, (req, res) => {
  try {
    priceRules.upsertPriceRule(req.body || {})
    ok(res, { rules: priceRules.projectPriceRulesForUser(priceRules.listPriceRules(), req.auth?.user, engines.allProviders(), engines.aliasIdFor) })
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

/** 删除定价规则（管理端；删掉后该模型按「漏配=免费放行」回退，见 priceRules 契约 1）。 */
app.delete('/api/credits/prices/:id', auth.requireAdmin, (req, res) => {
  try {
    const removed = priceRules.deletePriceRule(req.params.id)
    ok(res, { removed, rules: priceRules.projectPriceRulesForUser(priceRules.listPriceRules(), req.auth?.user, engines.allProviders(), engines.aliasIdFor) })
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

/** 管理员给账号加分（补偿/测试用）。 */
app.post('/api/credits/grant', auth.requireAdmin, (req, res) => {
  try {
    const userId = String(req.body?.userId || '')
    const amount = Number(req.body?.amount)
    if (!userId) return fail(res, '缺少 userId', 400)
    ok(res, credits.grantCredits(userId, amount, { reason: String(req.body?.reason || (Number(amount) > 0 ? 'admin-grant' : 'admin-deduct')) }))
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

// ── 管理端读接口（2026-11-13 二期）──────────────────────────────────
// 三个都 requireAdmin。兑换码列表**只给元信息**，code_hash 永不外泄
// （明文只在建码那一刻返回一次，见 credits.createRedeemCode 注释）。
app.get('/api/credits/admin/codes', auth.requireAdmin, (req, res) => {
  try {
    const query = req.query || {}
    ok(res, credits.listRedeemCodes({
      limit: Number(query.limit) || 100,
      offset: Number(query.offset) || 0,
      status: String(query.status || ''),
      batch: String(query.batch || ''),
      search: String(query.search || ''),
    }))
  } catch (e) { fail(res, str(e.message || e), 500) }
})

app.patch('/api/credits/admin/codes/:id', auth.requireAdmin, (req, res) => {
  try {
    ok(res, { code: credits.updateRedeemCode(req.params.id, req.body || {}) })
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

app.delete('/api/credits/admin/codes/:id', auth.requireAdmin, (req, res) => {
  try {
    ok(res, credits.deleteRedeemCode(req.params.id))
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

app.post('/api/credits/admin/codes/batch-action', auth.requireAdmin, (req, res) => {
  try {
    ok(res, credits.batchActionRedeemCodes(req.body || {}))
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

app.get('/api/credits/admin/codes/:id/redemptions', auth.requireAdmin, (req, res) => {
  try {
    ok(res, { items: credits.listCodeRedemptions(req.params.id, Number(req.query?.limit) || 200) })
  } catch (e) { fail(res, str(e.message || e), e.status || 400) }
})

/** 全员积分总览：分页 + 搜索（用户 2026-11-13 点名「用户多了肯定要分页和搜索」）。 */
app.get('/api/credits/admin/users', auth.requireAdmin, (req, res) => {
  try {
    ok(res, credits.listAllAccounts({
      limit: Number(req.query?.limit) || 50,
      offset: Number(req.query?.offset) || 0,
      search: String(req.query?.search || ''),
    }))
  } catch (e) { fail(res, str(e.message || e), 500) }
})

/** 指定用户完整流水（管理端）。userId 不存在回 404，别把「查无此人」当成「没流水」。 */
app.get('/api/credits/admin/ledger/:userId', auth.requireAdmin, (req, res) => {
  try {
    ok(res, { items: credits.listLedgerAdmin(req.params.userId, Number(req.query?.limit) || 200) })
  } catch (e) { fail(res, str(e.message || e), e.status || 500) }
})

app.delete('/api/announcements/:id', auth.requireAdmin, (req, res) => {
  try {
    const deleted = announcements.deleteAnnouncement(req.params.id)
    if (!deleted) return fail(res, '公告不存在', 404)
    ok(res, { deleted: true })
  } catch (e) { fail(res, str(e.message || e), 400) }
})

// ── 使用统计（2026-11-14 管理员端上线；同日下放全员：普通用户只看自己）──────
// 管理员看全员（含按用户汇总）；普通用户服务端强制只返回本人事件（scopeUserId），
// 按用户汇总恒空 —— 隔离必须在服务端做，前端只同口径呈现（模型脱敏同款原则）。
// days 只影响趋势图窗口（7/30），热力图始终全历史。
app.get('/api/stats/usage', (req, res) => {
  try {
    const user = req.auth?.user
    if (!credits.allows(user, 'usageStats')) return fail(res, '当前账号无使用统计权限', 403)
    const role = user?.role
    const isAdmin = role === 'admin' || role === 'superadmin'
    const summary = usageStats.getUsageSummary(Number(req.query?.days) || 30, isAdmin ? undefined : user?.id)
    const resolveModelLabel = require('./credits').buildLedgerModelLabelResolver()
    const formatModelRow = (row, kind) => {
      const reason = kind === 'audio' ? 'local-audio' : kind === 'tts' ? 'local-tts' : ''
      const modelLabel = resolveModelLabel(row.model, reason) || String(row.model || '')
      return {
        ...row,
        model: isAdmin ? row.model : modelLabel,
        modelLabel,
      }
    }
    const trendRows = (summary.trendRows || []).map((row) => formatModelRow(row, ''))
    const byModel = (summary.byModel || []).map((row) => formatModelRow(row, row.kind))
    ok(res, { ...summary, trendRows, byModel })
  } catch (e) { fail(res, str(e.message || e), 500) }
})

// ── 模型近期成功率（2026-12-09）：全站每模型最近 10 次成败序列，供模型下拉显示稳定性 ──
// 只下发纯模型名键 + 0/1 序列，不含渠道 / baseUrl / 用户；本地引擎被关的账号不下发本地轨数据。
app.get('/api/stats/model-health', (req, res) => {
  try {
    const user = req.auth?.user
    if (!user) return fail(res, '未登录', 401)
    const includeLocal = require('./credits').allows(user, 'localEngine')
    const isAdmin = user.role === 'admin' || user.role === 'superadmin'
    const providers = engines.allProviders()
    const providerLookup = new Map()
    for (const p of providers) {
      const alias = String(engines.aliasIdFor(p) || '').trim().toLowerCase()
      const name = String(p.name || '').trim().toLowerCase()
      const id = String(p.id || '').trim().toLowerCase()
      if (alias) providerLookup.set(alias, p)
      if (name) providerLookup.set(name, p)
      if (id) providerLookup.set(id, p)
    }
    const resolveChannelTags = (rawTag) => {
      const hit = providerLookup.get(String(rawTag || '').trim().toLowerCase())
      if (!isAdmin) {
        // 普通用户脱敏：仅下发 8 位哈希 aliasId，不暴露真实渠道名 / providerId / baseUrl。
        return hit ? [String(engines.aliasIdFor(hit) || '').trim().toLowerCase()].filter(Boolean) : []
      }
      if (!hit) return [rawTag]
      return [hit.name, hit.id, engines.aliasIdFor(hit)].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
    }
    ok(res, usageStats.getModelHealth({ includeLocal, resolveChannelTags }))
  } catch (e) { fail(res, str(e.message || e), 500) }
})

// ── 内置网关模型可用度多时间窗明细（实时/24h/7d，仅管理员可见，供渠道管理抽屉可视化）──
app.get('/api/stats/model-health/detail', (req, res) => {
  try {
    const user = req.auth?.user
    if (!user) return fail(res, '未登录', 401)
    if (user.role !== 'admin' && user.role !== 'superadmin') return fail(res, '需要管理员权限', 403)
    ok(res, usageStats.getModelHealthDetail())
  } catch (e) { fail(res, str(e.message || e), 500) }
})


app.get('/api/canvas/menu', (_req, res) => {
  ok(res, { menus: [] })
})

// ── 无限画布：文档 CRUD + 共享 ───────────────────────────────────────
app.post('/api/canvas', (req, res) => {
  try {
    const requestedProjectId = String(req.body?.projectId || '').trim()
    const projectFolder = requestedProjectId
      ? fsStore.getNode(requestedProjectId)
      : fsStore.createCanvasProjectFolder(req.auth.user.id, String(req.body?.title || '').trim() || '未命名项目')
    if (!projectFolder || projectFolder.type !== 'folder') return fail(res, '项目文件夹不存在', 404)
    if (fsStore.isInTrash(projectFolder.id)) return fail(res, '项目文件夹已在废纸篓中，请先恢复', 410)
    if (projectFolder.ownerId && projectFolder.ownerId !== req.auth.user.id) return fail(res, '只能在自己的项目文件夹里创建项目', 403)
    const canvas = canvasModel.createCanvas({
      viewer: req.auth.user,
      title: req.body?.title,
      projectId: projectFolder.id,
    })
    ok(res, { canvas })
  } catch (e) {
    fail(res, str(e.message || e))
  }
})

app.get('/api/canvas/:id/version', (req, res) => {
  try {
    const canvas = canvasModel.getCanvas(String(req.params.id), req.auth.user)
    ok(res, { version: canvas.version, updatedAt: canvas.updatedAt })
  } catch (e) { fail(res, str(e.message || e), 403) }
})

app.get('/api/canvas/:id', (req, res) => {
  try {
    const canvas = canvasModel.getCanvas(String(req.params.id), req.auth.user)
    ok(res, { canvas })
  } catch (e) { fail(res, str(e.message || e), 404) }
})

app.patch('/api/canvas/:id', (req, res) => {
  try {
    const canvas = canvasModel.updateCanvas(String(req.params.id), req.auth.user, {
      baseVersion: req.body?.baseVersion,
      title: req.body?.title,
      document: req.body?.document,
    })
    ok(res, { canvas })
  } catch (e) {
    if (e instanceof canvasModel.CanvasConflictError) return fail(res, e.message, 409)
    fail(res, str(e.message || e), 404)
  }
})

app.post('/api/canvas/:id/sync', (req, res) => {
  try {
    const canvas = canvasModel.syncCanvas(String(req.params.id), req.auth.user, {
      upserts: Array.isArray(req.body?.upserts) ? req.body.upserts : [],
      deletedIds: Array.isArray(req.body?.deletedIds) ? req.body.deletedIds : [],
      connections: Array.isArray(req.body?.connections) ? req.body.connections : undefined,
      viewport: req.body?.viewport,
      assetLibrarySources: Array.isArray(req.body?.assetLibrarySources) ? req.body.assetLibrarySources : undefined,
    })
    ok(res, { canvas })
  } catch (e) { fail(res, str(e.message || e), 403) }
})

app.delete('/api/canvas/:id', (req, res) => {
  try { canvasModel.trashCanvas(req.params.id, req.auth.user); ok(res, {}) }
  catch (e) { fail(res, str(e.message || e), 404) }
})

app.post('/api/canvas/:id/restore', (req, res) => {
  try { canvasModel.restoreCanvas(req.params.id, req.auth.user); ok(res, {}) }
  catch (e) { fail(res, str(e.message || e), 404) }
})

app.delete('/api/canvas/:id/purge', (req, res) => {
  try { canvasModel.purgeCanvas(req.params.id, req.auth.user); ok(res, {}) }
  catch (e) { fail(res, str(e.message || e), 404) }
})

// ── 无限画布：AI 生成（需自行配置密钥）───────────────────────────────
app.post('/api/canvas/generate', (req, res) => {
  // 本地引擎权限闸（2026-11-13）：features.localEngine === false 的账号在此被 403 拦下，
  // 连 comfyGeneratePreflight 都不进 —— 不碰 8001、不建任务。
  if (!guardLocalEngine(req, res)) return
  handleCanvasGenerate(req, res)
})
app.post('/api/canvas/generate-text', (req, res) => handleCanvasGenerateText(req, res))

// 本地 ComfyUI 生图的任务化入口（2026-10-11）：与云端那几条 `/async` **共用同一张任务表**
//（server/generationJobs.js），所以刷新 / 关页不再丢任务，重开画布能自动接回。
// 结果刻意映射成与云端 persist 完全同形的 `data:[{ serverPersisted… }]` ⇒ 前端的轮询收口
// 与落图代码不需要为本地引擎另写一套（这也是为什么这里不返回原来的 `results` 形状）。
// ⚠️ 取消只是「不再等待」：8001 的工作流仍会跑完并落盘 —— 不掐的理由见 runComfyGenerate 注释。
app.post('/api/canvas/generate/async', (req, res) => {
  if (!guardLocalEngine(req, res)) return
  const body = req.body || {}
  const user = req.auth.user
  if (!modelAccess.canUserUseModel(user, modelAccess.LOCAL_PROVIDER_ID, 'qwen-image-2.1')) {
    return fail(res, '当前账号无权使用该模型', 403)
  }
  const canvasId = String(body.canvasId || '')
  try {
    // 参数错在提交**之前**判掉：不建一个必然失败的任务，也不留垃圾记录到 TTL
    comfyGeneratePreflight(body)
    // MCP 本地轨落画布（2026-11-10 拍板，推翻 10-15「统一不落盘」——后者只限 MCP 路径撤销，
    // 网页端/其它调用方 `persist===false` 的语义原样保留）：body.mcpPersist=true 时走 persist
    // 分支落 fs 资产，并把产物作为 image 节点追加进该账号的「MCP 生图」画布（mcpCanvasDoc）。
    // 未登录 MCP 服务身份（未配 token 映射）时 mcpPersist 照常走 svc 账号 —— 与云端轨兜底同口径。
    const noPersist = body.persist === false
    const mcpPersist = body.mcpPersist === true
    // MCP_PERSIST_CANVAS_ID 显式指定时以指定为准（画布归属校验在 resolveMcpCanvas 内做）。
    const mcpCanvasId = mcpPersist ? mcpCanvasDoc.resolveMcpCanvas(user, mcpCanvasOverride(body)) : null
    // 积分（2026-11-13）：**预扣必须在提交任务之前** —— 先建任务再扣费失败会留下一条垃圾任务，
    // 而且用户会看到一个必然失败的任务。余额不足在这里直接 402，8001 一次都不碰。
    // 结算/退款挂在 submitGenerationJob 的 onSettled 上：成功 settle、失败/超时/取消 refund
    // （三条终态路径都经过 generationJobs 的 settle，取消路径也补了 notifySettled）。
    const charge = chargeLocalGeneration(user, body, canvasId)
    const job = submitGenerationJob(user, async (signal) => {
      // signal 必须接上：`/api/canvas/cancel-generation` 就是 abort 它，而 comfyGen 拿到之后
      // 会按 prompt_id 定点掐掉 8001 上那次采样。不接的话「停止」只是前端不再等，GPU 照跑完。
      if (noPersist && !mcpPersist) {
        const { images } = await runComfyGenerate(body, user, canvasId, { signal, persist: false })
        return {
          created: Math.floor(Date.now() / 1000),
          data: images.map((image) => ({
            b64_json: image.buffer.toString('base64'),
            width: image.width,
            height: image.height,
            mime: image.mime || 'image/png',
          })),
        }
      }
      const { results } = await runComfyGenerate(body, user, canvasId, { signal })
      // MCP 落画布：fs 已落（persist 分支），再把节点引用追加进「MCP 生图」文档。
      // 追加失败不报任务失败（图已在资产里，画布引用下次生成还会再排），如实记日志。
      if (mcpPersist) {
        for (const item of results) {
          try {
            mcpCanvasDoc.appendImageNode(mcpCanvasId, user, item)
          } catch (error) {
            console.error(`[mcp-canvas] 生成图追加画布节点失败（nodeId=${item.nodeId}）：${error && error.message ? error.message : error}`)
          }
        }
      }
      return {
        created: Math.floor(Date.now() / 1000),
        data: results.map((item) => ({
          serverPersisted: true,
          nodeId: item.nodeId,
          url: item.url,
          width: item.width,
          height: item.height,
          bytes: item.bytes,
          mime: item.mime,
        })),
      }
    }, 16 * 60 * 1000, {
      onSettled: (status) => settleLocalGeneration(charge, status),
      // 使用统计（2026-11-14）：本地生图任务随终态记 usage_events，成败都记。
      // model 用引擎实际使用的模型名兜底（2026-12-19 修空模型名）：前端本地引擎请求体从不带
      // body.model（image.ts 的 requestLocalComfyImages 没有这个字段，引擎固定用 qwen-image-2.1），
      // 之前 String(body.model || '') 永远记成空字符串；兜底值与上面 line 1492 权限校验同一模型名。
      meta: {
        kind: 'image',
        detail: String(body.mode || 't2i') === 'i2i' ? 'i2i' : 'generate',
        model: String(body.model || 'qwen-image-2.1'),
        channel: 'local-comfy',
        quantity: Math.max(1, Math.min(4, Number(body.n) || 1)),
      },
    })
    // 比 comfy 实例自己的 15 分钟上限（COMFY_GEN_TIMEOUT_MS）宽一分钟：
    // 真超时时让 comfy 那条更具体的报错先说话，而不是被任务表判成「上游响应超时」。
    res.json({ created: Math.floor(Date.now() / 1000), taskId: job.id, pollIntervalMs: 3000 })
  } catch (e) {
    fail(res, str(e.message || e), e.status || 502)
  }
})

// ── 本地视频引擎（MiniMax-H3 @ 本机 8001）：任务化三件套，形态与网关 /api/v1/videos 一致 ──
// 有意**不挂进 aiGateway**：网关那条轨每一步都绑云端 provider（resolveModel → providerBase +
// apiKey → 转发上游），本机 ComfyUI 没有 base/key；与本地生图同一先例（见 generate.js:499）。
app.post('/api/canvas/video-task', (req, res) => comfyVideo.handleCreate(req, res))
app.get('/api/canvas/video-task/:id', (req, res) => comfyVideo.handleStatus(req, res))
app.post('/api/canvas/video-task/:id/cancel', (req, res) => comfyVideo.handleCancel(req, res))
app.get('/api/canvas/video-task/:id/content', (req, res) => comfyVideo.handleContent(req, res))

// ── 本地音频引擎（ACE-Step / Music3 / Stable Audio @ 8001）：任务化三件套，与视频轨同形 ──
const comfyAudio = require('./comfyAudio')
app.post('/api/canvas/audio-task', (req, res) => comfyAudio.handleCreate(req, res))
app.get('/api/canvas/audio-task/:id', (req, res) => comfyAudio.handleStatus(req, res))
app.post('/api/canvas/audio-task/:id/cancel', (req, res) => comfyAudio.handleCancel(req, res))
app.get('/api/canvas/audio-task/:id/content', (req, res) => comfyAudio.handleContent(req, res))

// ── 本地 TTS 引擎（IndexTTS-2.5 配音·克隆 / VibeVoice 多角色对话 @ 8002 独立实例）──
const comfyTTS = require('./comfyTTS')
app.post('/api/canvas/tts-task', (req, res) => comfyTTS.handleCreate(req, res))
app.get('/api/canvas/tts-task/:id', (req, res) => comfyTTS.handleStatus(req, res))
app.post('/api/canvas/tts-task/:id/cancel', (req, res) => comfyTTS.handleCancel(req, res))
app.get('/api/canvas/tts-task/:id/content', (req, res) => comfyTTS.handleContent(req, res))
// 生图 / 改图的后台任务查询与取消（2026-10-11 任务化）。这里原本是**故意 404 的桩**，
// 注释写「独立版采用同步生成，无需轮询任务状态」—— 那个前提早就过期了（超分与本地视频
// 都是提交→轮询，画布生图今天也是）。取消端点必须存在：任务化后浏览器断开不再产生
// `res close`，光靠本地 AbortController 掐不掉已经在飞的出站。
app.post('/api/canvas/query-generation', (req, res) => generationJobs.handleQuery(req, res))
app.post('/api/canvas/cancel-generation', (req, res) => generationJobs.handleCancel(req, res))
app.post('/api/canvas/public-media', (_req, res) => fail(res, '独立版未启用公共素材中转服务', 400))
// 音视频媒体任务（2026-10-25 起）：探测 / 裁剪 / 提音轨 / 逐帧拉片，走本机 ffmpeg +
// generationJobs 任务表。过去这里是两个「故意 fail 400」的占位桩（无 ffmpeg 时代）。
// 任务提交前在 mediaTasks 内预检（节点属主、ffmpeg 就位、区间合法），失败是同步 400；
// 产物服务端直落画布资产，任务表里只有引用。
const mediaTasks = require('./mediaTasks')
// 本地引擎权限闸（2026-11-22 商业化审计 P2）：ffmpeg 重活对 localEngine=false 的账号关闭。
function guardLocalEngineMedia(req, res) {
  const user = req.auth && req.auth.user
  if (!user || !credits.allows(user, 'localEngine')) {
    res.status(403).json({ error: { message: '当前账号无本地引擎权限' } })
    return false
  }
  return true
}
function guardShortFilmMedia(req, res) {
  if (!credits.allows(req.auth && req.auth.user, 'shortFilm')) {
    res.status(403).json({ error: { message: '当前账号无成片合成与剪辑导出权限' } })
    return false
  }
  return true
}
app.post('/api/canvas/media/probe', (req, res) => { if (!guardLocalEngineMedia(req, res)) return; mediaTasks.handleProbe(req, res) })
app.post('/api/canvas/media/trim-video', (req, res) => { if (!guardShortFilmMedia(req, res)) return; mediaTasks.handleTrimVideo(req, res) })
app.post('/api/canvas/media/trim-audio', (req, res) => { if (!guardShortFilmMedia(req, res)) return; mediaTasks.handleTrimAudio(req, res) })
app.post('/api/canvas/media/extract-audio', (req, res) => { if (!guardShortFilmMedia(req, res)) return; mediaTasks.handleExtractAudio(req, res) })
app.post('/api/canvas/media/analyze-shots', (req, res) => { if (!guardShortFilmMedia(req, res)) return; mediaTasks.handleAnalyzeShots(req, res) })
// 裁剪弹窗的时间轴背景（音频波形 / 视频胶片条），直接回 PNG 二进制。
app.post('/api/canvas/media/trim-assets', (req, res) => mediaTasks.handleTrimAssets(req, res))

// 最小视频闭环：画布多选 N 张图 → 本机 ffmpeg 合成短片（纯本地，零上游费用、零显存）。
// 任务化走 generationJobs（与媒体任务同一张表），前端复用 /api/canvas/query-generation 轮询。
const shortFilm = require('./shortFilm')
app.post('/api/canvas/media/short-film', (req, res) => { if (!guardShortFilmMedia(req, res)) return; shortFilm.handleCreate(req, res) })
// v2：dryrun 占位段（单图→3s 段，免费）+ N 段视频合成成片（xfade 转场/字幕/配乐）。
app.post('/api/canvas/media/short-film-segment', (req, res) => { if (!guardShortFilmMedia(req, res)) return; shortFilm.handleSegment(req, res) })
app.post('/api/canvas/media/short-film-compose', (req, res) => { if (!guardShortFilmMedia(req, res)) return; shortFilm.handleCompose(req, res) })
// 成片工作台导出：逐镜图 + 逐镜字幕/运镜/转场 → MP4（纯本地免费）。
app.post('/api/canvas/media/film-export', (req, res) => { if (!guardShortFilmMedia(req, res)) return; shortFilm.handleFilmExport(req, res) })

app.post('/api/ai-tasks/generate', async (req, res, next) => {
  const task = req.body?.task
  if (!task || typeof task !== 'object') return fail(res, '无效的标准 AI 任务（需要 dx-ai-task/v1）', 400)
  const canvasId = String(task.source?.canvasId || task.canvasId || '')
  if (!canvasId) return fail(res, '缺少画布标识', 400)
  const outputKind = String(task.output?.kind || 'image')
  const modeMap = { image: 't2i', video: 't2v', audio: 'audio', text: 'text' }
  const mode = String(task.mode || modeMap[outputKind] || 't2i')
  const prompt = String(task.prompt || task.input?.prompt || '')
  req.body = {
    canvasId,
    mode,
    prompt,
    outputKind: outputKind === 'text' ? undefined : outputKind,
    providerId: task.provider?.providerId || undefined,
    model: task.provider?.model || undefined,
    n: Number(task.output?.count || 1),
    params: task.params || {},
  }
  if (outputKind === 'text') return handleCanvasGenerateText(req, res)
  return handleCanvasGenerate(req, res)
})

// ── 网盘 / 文件系统 ─────────────────────────────────────────────────
app.get('/api/fs', (req, res) => {
  try {
    const user = req.auth.user
    fsStore.ensureUserFolder(user.username, user.id)
    fsStore.ensureCanvasRoot(user.id)
    fsStore.ensurePublicRoot()
    const parentId = req.query.parentId ? String(req.query.parentId) : null
    if (parentId) {
      const parent = fsStore.getNode(parentId)
      if (!parent) return fail(res, '目录不存在', 404)
      if (!canReadFsNode(parentId, user)) return fail(res, '没有访问权限', 403)
    }
    const listing = fsStore.listChildren(parentId)
    const nodes = listing.nodes
      .filter((node) => node.ownerId === user.id || node.share || fsStore.shareZoneOf(node.id) != null)
      .map(publicNode)
    ok(res, { nodes, path: listing.path })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.get('/api/fs/node/:id', (req, res) => {
  try {
    const user = req.auth.user
    const node = fsStore.getNode(String(req.params.id || ''))
    if (!node) return fail(res, '节点不存在', 404)
    if (!canReadFsNode(node.id, user)) return fail(res, '没有访问权限', 403)
    ok(res, { node: publicNode(node) })
  } catch (e) { fail(res, str(e.message || e)) }
})

// ── 文件字节响应（/api/fs/raw 与 /api/fs/thumbnail 共用）────────────────────
// 校验位用「体积 + 修改时间」而不是内容：覆盖写（PUT /api/fs/raw/:id、重新生成）必然同时改
// 这两个数，所以不用读文件就能判断浏览器手里那份还能不能继续用。
function fileEtag(stat) {
  return `W/"${stat.size}-${Math.round(stat.mtimeMs)}"`
}

/** 单区间 Range。返回 `{start,end}` / `null`（没带或语法不认识，按整份给） / `'invalid'`（语法对但越界，416）。 */
function parseByteRange(header, size) {
  const text = String(header || '').trim()
  if (!text.startsWith('bytes=')) return null
  // 语法认不出来的 Range 一律忽略（RFC 把「无法解析」当没有 Range，只有「 satisfiable 失败」才 416）。
  const m = /^(\d*)-(\d*)$/.exec(text.slice(6).split(',')[0].trim())
  if (!m || (!m[1] && !m[2])) return null
  if (!m[1]) {
    const n = Math.min(Number(m[2]), size)
    return n > 0 ? { start: size - n, end: size - 1 } : 'invalid'
  }
  const start = Number(m[1])
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return start <= end && start < size ? { start, end } : 'invalid'
}

/**
 * 流式吐文件字节。
 * 为什么不用 readFileSync + res.end：库里图片平均 2.9MB、最大 27MB，同步读会把整份塞进内存
 * 并占住事件循环 0.1–0.2 秒 —— 打开一张 300 节点的画布就是几十次，这期间自动保存、生图、
 * 心跳全部排队（实测见 PROJECT_STATUS 2026-11-23）。
 */
function sendFileBytes(res, stat, mime, range) {
  res.setHeader('Content-Type', mime)
  res.setHeader('Content-Length', range ? range.end - range.start + 1 : stat.size)
  if (range) {
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`)
    res.status(206)
  }
  const stream = fs.createReadStream(stat.path, range ? { start: range.start, end: range.end } : undefined)
  stream.on('error', () => {
    if (res.headersSent) res.destroy()
    else fail(res, '文件读取失败', 500)
  })
  stream.pipe(res)
}

app.get('/api/fs/raw/:id', (req, res) => {
  try {
    const user = req.auth.user
    const id = String(req.params.id || '')
    const node = fsStore.getNode(id)
    if (!node || node.type !== 'file') return fail(res, '文件不存在', 404)
    if (!canReadFsNode(id, user)) return fail(res, '没有访问权限', 403)
    const stat = fsStore.statBlob(id)
    if (!stat) return fail(res, '文件内容缺失', 404)
    const etag = fileEtag(stat)
    res.setHeader('Cache-Control', 'private, max-age=86400')
    res.setHeader('ETag', etag)
    res.setHeader('Last-Modified', stat.mtime.toUTCString())
    res.setHeader('X-Content-Type-Options', 'nosniff')
    // 支持 Range 后，灯箱里的几 MB 原图能边下边显示（而不是等整份到齐），中断的下载也能续。
    res.setHeader('Accept-Ranges', 'bytes')
    // max-age 只有 24 小时（要保「同 id 覆盖写」能被看见）；过期后靠这条把重传变成 0 字节 304。
    if (req.headers['if-none-match'] === etag) return res.status(304).end()
    const range = parseByteRange(req.headers.range, stat.size)
    if (range === 'invalid') {
      res.setHeader('Content-Range', `bytes */${stat.size}`)
      return res.status(416).end()
    }
    // 支持 ?download=1&filename=... 原生浏览器附件流式下载（直落磁盘、带原生进度条，避免 file-saver XHR 在内存缓冲数十 MB）
    if (String(req.query.download || '') === '1') {
      const rawFilename = String(req.query.filename || node.name || id).replace(/[\r\n"/\\]+/g, '_').slice(0, 180) || id
      const asciiFallback = rawFilename.replace(/[^\x20-\x7e]/g, '_') || 'download'
      res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(rawFilename)}`)
    }
    if (String(node.mime || '').toLowerCase().includes('svg')) {
      // 直接在浏览器标签打开原始 SVG 时强制沙箱隔离（纵深防御，入库前已做 sanitizeSvg）。
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:;")
    }
    sendFileBytes(res, stat, node.mime || 'application/octet-stream', range)
  } catch (e) { fail(res, str(e.message || e)) }
})

// 画布资产覆盖写/按 ID 建文件：PUT /api/fs/raw/:id?name=xxx.png
// - 节点已存在 → 覆盖 blob 内容并刷新 mime/size（导入/迁移备份用）
// - 节点不存在 → 用客户端指定的 ID 在「无限画布/画布资产」下新建，
//   保证前端句柄 storageKey（如 image:<id>）与节点 ID 一致，跨浏览器可按同一 URL 取回。
app.put('/api/fs/raw/:id', express.raw({ type: '*/*', limit: '256mb' }), async (req, res) => {
  try {
    const user = req.auth.user
    const id = String(req.params.id || '').trim()
    if (!id) return fail(res, '缺少文件 ID', 400)
    if (!req.body || !req.body.length) return fail(res, '文件内容为空', 400)
    const name = String(req.query.name || '').trim() || '画布资产文件'
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream'
    const existing = fsStore.getNode(id)
    if (existing && existing.type !== 'file') return fail(res, '该 ID 已被目录占用', 409)
    if (existing && existing.ownerId && existing.ownerId !== user.id) return fail(res, '没有该节点的编辑权限', 403)
    let node = existing
    if (!node) {
      const assetsFolderId = fsStore.ensureFolder('画布资产', fsStore.ensureCanvasRoot(user.id).id, user.id)
      node = fsStore.createNode({ id, name, type: 'file', parentId: assetsFolderId, mime, size: req.body.length, ownerId: user.id })
    }
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body)
    await fsStore.saveBlobAsync(node.id, buf)
    fsStore.updateFileMeta(node.id, { mime, size: buf.length })
    // 同 id 覆盖写（重新生成 / 替换图片/视频）后旧缩略图必须失效；落盘后后台异步预热双档缩略图或视频首帧封面。
    thumbnails.invalidate(node.id)
    if (mime.startsWith('image/')) thumbnails.prewarmThumbnails(node.id, fsStore.blobPath(node.id), buf.length)
    else if (mime.startsWith('video/')) thumbnails.prewarmVideoPoster(node.id, fsStore.blobPath(node.id))
    ok(res, { node: publicNode(fsStore.getNode(node.id)) })
  } catch (e) { fail(res, str(e.message || e)) }
})

// ── 视频参考图公开链接签发（2026-11-20）：登录态 + 属主校验，换有时效签名的公开 URL ──
// 读端 GET /api/public/asset/:id 挂在鉴权链之前（见上），这里只做签发。前端 video.ts 用页面
// origin 拼绝对地址；上游拉不到环回地址时由前端按 data URI 兜底（≤16MiB）。
app.use(require('./publicAsset').createIssueRouter({ fsStore, canReadFsNode }))

// 缩略图：画布节点只显示 ~340px，却一直在拉原图（平均 1.9MB）。经隧道时这是「打开慢」的主因。
// 命中缓存直接回 webp；生成失败（非图片 / sharp 缺失）回退成原图字节 —— 宁可慢，不能坏。
app.get('/api/fs/thumbnail/:id', async (req, res) => {
  try {
    const user = req.auth.user
    const id = String(req.params.id || '')
    const node = fsStore.getNode(id)
    const mime = String(node?.mime || '')
    const isImage = mime.startsWith('image/')
    const isVideo = mime.startsWith('video/')
    if (!node || node.type !== 'file' || (!isImage && !isVideo)) return fail(res, '缩略图不可用', 404)
    if (!canReadFsNode(id, user)) return fail(res, '没有访问权限', 403)
    const stat = fsStore.statBlob(id)
    if (!stat) return fail(res, '文件内容缺失', 404)
    const etag = `W/"t${stat.size}-${Math.round(stat.mtimeMs)}"`
    res.setHeader('Cache-Control', 'private, max-age=86400')
    if (req.headers['if-none-match'] === etag) return res.status(304).end()
    res.setHeader('ETag', etag)
    const cached = await thumbnails.peekCached(id)
    let thumb = Buffer.isBuffer(cached) ? cached : null
    if (!thumb && cached !== 'skip') {
      thumb = isVideo
        ? await thumbnails.getVideoPosterFromFile(id, stat.path)
        : await thumbnails.getThumbnailFromFile(id, stat.path, stat.size)
    }
    if (thumb) {
      res.setHeader('Content-Type', 'image/webp')
      res.setHeader('Content-Length', thumb.length)
      return res.end(thumb)
    }
    // 视频无法抽帧时返回 404（绝不回退成几十 MB 的 mp4 喂给 <img>），前端自然降级为原生 <video>。
    if (isVideo) return fail(res, '视频封面暂不可用', 404)
    sendFileBytes(res, stat, node.mime, null)
  } catch (e) { fail(res, str(e.message || e)) }
})

// 灯箱预览图（1600px WebP，约 120–250KB，独立派生缓存，绝不改动原图尺寸与文件）；
// 下载 / 编辑 / 导出 / 生成参考图仍走 /api/fs/raw/:id 原图。
app.get('/api/fs/preview/:id', async (req, res) => {
  try {
    const user = req.auth.user
    const id = String(req.params.id || '')
    const node = fsStore.getNode(id)
    const mime = String(node?.mime || '')
    if (!node || node.type !== 'file' || !mime.startsWith('image/')) return fail(res, '预览图不可用', 404)
    if (!canReadFsNode(id, user)) return fail(res, '没有访问权限', 403)
    const stat = fsStore.statBlob(id)
    if (!stat) return fail(res, '文件内容缺失', 404)
    const etag = `W/"p${stat.size}-${Math.round(stat.mtimeMs)}"`
    res.setHeader('Cache-Control', 'private, max-age=86400')
    if (req.headers['if-none-match'] === etag) return res.status(304).end()
    res.setHeader('ETag', etag)
    const cached = await thumbnails.peekCachedPreview(id)
    let preview = Buffer.isBuffer(cached) ? cached : null
    if (!preview && cached !== 'skip') {
      preview = await thumbnails.getPreviewFromFile(id, stat.path, stat.size)
    }
    if (preview) {
      res.setHeader('Content-Type', 'image/webp')
      res.setHeader('Content-Length', preview.length)
      return res.end(preview)
    }
    sendFileBytes(res, stat, node.mime, null)
  } catch (e) { fail(res, str(e.message || e)) }
})

// 批量远景微缩图（LOD 5%–20% 专用）：单次最多取 60 张 128px WebP（支持图片与视频封面，单张 ~2.5KB），
// 把 1500 图冷开外网流量从 36.8MB / 1500 请求压到 ~3.8MB / 25 请求。每条独立校验 canReadFsNode 权限。
app.post('/api/fs/micro-thumbs', async (req, res) => {
  try {
    const user = req.auth.user
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : []
    const ids = []
    const seen = new Set()
    for (const raw of rawIds) {
      const id = String(raw || '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      ids.push(id)
      if (ids.length >= 60) break
    }
    if (!ids.length) return ok(res, { items: {} })

    const items = {}
    // 优先并行读取已落盘微缩图，未命中的通过 thumbnails 内部并发闸受控编码，不打爆 CPU。
    await Promise.all(
      ids.map(async (id) => {
        const node = fsStore.getNode(id)
        const mime = String(node?.mime || '')
        const isImage = mime.startsWith('image/')
        const isVideo = mime.startsWith('video/')
        if (!node || node.type !== 'file' || (!isImage && !isVideo)) return
        if (!canReadFsNode(id, user)) return
        const cached = await thumbnails.peekCachedMicro(id)
        let buf = Buffer.isBuffer(cached) ? cached : null
        if (!buf && cached !== 'skip') {
          const stat = fsStore.statBlob(id)
          if (stat) {
            buf = isVideo
              ? await thumbnails.getVideoMicroFromFile(id, stat.path)
              : await thumbnails.getMicroThumbnailFromFile(id, stat.path)
          }
        }
        if (buf && buf.length) {
          items[id] = buf.toString('base64')
        }
      }),
    )
    res.setHeader('Cache-Control', 'no-store')
    ok(res, { items })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.post('/api/fs', (req, res) => {
  try {
    const user = req.auth.user
    const name = String(req.body?.name || '').trim()
    const type = req.body?.type === 'file' ? 'file' : 'folder'
    const parentId = req.body?.parentId ? String(req.body.parentId) : null
    const node = fsStore.createNode({
      name,
      type,
      parentId,
      content: req.body?.content,
      mime: req.body?.mime,
      ownerId: user.id,
    })
    ok(res, { node: publicNode(node) })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.patch('/api/fs/:id', (req, res) => {
  try {
    const user = req.auth.user
    const id = String(req.params.id || '')
    const node = fsStore.getNode(id)
    if (!node) return fail(res, '节点不存在', 404)
    if (node.ownerId && node.ownerId !== user.id) return fail(res, '没有该节点的编辑权限', 403)
    let saved = node
    if (req.body?.name !== undefined) {
      const name = String(req.body.name || '').trim()
      if (!name) return fail(res, '名称不能为空', 400)
      saved = fsStore.renameNode(id, name)
    }
    if (req.body?.parentId !== undefined) {
      const target = req.body.parentId ? String(req.body.parentId) : null
      fsStore.moveNode(id, target)
      saved = fsStore.getNode(id)
    }
    ok(res, { node: publicNode(saved) })
  } catch (e) { fail(res, str(e.message || e), 409) }
})

app.delete('/api/fs/:id', (req, res) => {
  try {
    const user = req.auth.user
    const id = String(req.params.id || '')
    const node = fsStore.getNode(id)
    if (!node) return fail(res, '节点不存在', 404)
    if (node.ownerId && node.ownerId !== user.id) return fail(res, '没有该节点的删除权限', 403)
    if (req.query.purge === '1' || req.query.purge === 'true') fsStore.purgeNode(id)
    else fsStore.removeNode(id)
    ok(res, { removed: true })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.post('/api/fs/:id/restore', (req, res) => {
  try {
    const user = req.auth.user
    const id = String(req.params.id || '')
    const node = fsStore.getNode(id)
    if (!node) return fail(res, '节点不存在', 404)
    if (node.ownerId && node.ownerId !== user.id) return fail(res, '没有该节点的操作权限', 403)
    fsStore.restoreNode(id)
    ok(res, { restored: true })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.get('/api/fs/trash', (req, res) => {
  try {
    const user = req.auth.user
    const nodes = fsStore.listTrash(user.id).map(publicNode)
    ok(res, { nodes })
  } catch (e) { fail(res, str(e.message || e)) }
})

app.delete('/api/fs/trash', (req, res) => {
  try {
    fsStore.emptyTrash(req.auth.user.id)
    ok(res, { emptied: true })
  } catch (e) { fail(res, str(e.message || e)) }
})

const UPLOAD_TMP_DIR = require('./dataDir').dataPath('tmp-uploads')
fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true })
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_TMP_DIR),
    filename: (_req, _file, cb) => cb(null, `up-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`),
  }),
  limits: { files: 30, fileSize: 200 * 1024 * 1024 },
})
app.post('/api/fs/upload', upload.array('files', 30), async (req, res) => {
  const files = req.files || []
  try {
    const user = req.auth.user
    const parentId = req.body?.parentId ? String(req.body.parentId) : null
    const folderId = parentId && fsStore.getNode(parentId)?.type === 'folder'
      ? parentId
      : fsStore.ensureCanvasRoot(user.id).id
    const nodes = []
    for (const file of files) {
      const rawName = file.originalname
      const name = /^[\x00-\xFF]+$/.test(rawName) ? Buffer.from(rawName, 'latin1').toString('utf8') : rawName
      const node = fsStore.createNode({ name, type: 'file', parentId: folderId, mime: file.mimetype || 'application/octet-stream', size: file.size, ownerId: user.id })
      await fsStore.saveBlobFromFile(node.id, file.path)
      file.path = ''
      if (String(file.mimetype || '').startsWith('image/')) {
        thumbnails.prewarmThumbnails(node.id, fsStore.blobPath(node.id), file.size)
      } else if (String(file.mimetype || '').startsWith('video/')) {
        thumbnails.prewarmVideoPoster(node.id, fsStore.blobPath(node.id))
      }
      nodes.push(publicNode(node))
    }
    ok(res, { nodes })
  } catch (e) {
    fail(res, str(e.message || e))
  } finally {
    for (const file of files) {
      if (file.path) fs.promises.unlink(file.path).catch(() => { /* ignore */ })
    }
  }
})

// ── 静态资源（单工程：canvas-app dist 挂根，/ 是 Dashboard，/canvas/:id 是画布） ──
// 缓存策略（外网/隧道场景下这是首屏快慢的关键 —— 主包 3.4MB，之前每次打开都重下）：
//   · assets/ 下的文件名全部带内容哈希 → 内容变了文件名就变，可以永久缓存；
//   · 其余（index.html / config.js / logo.svg / plugins/…）文件名不带哈希 → 必须每次校验，
//     否则改了前端用户永远拿到旧的。
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const REVALIDATE_CACHE = 'no-cache'
let cachedIndexHtml = { path: '', mtimeMs: -1, size: -1, etag: '', html: '' }
const sendApp = async (req, res) => {
  const index = path.join(APP_DIST, 'index.html')
  try {
    const stat = await fs.promises.stat(index)
    if (cachedIndexHtml.path !== index || cachedIndexHtml.mtimeMs !== stat.mtimeMs || cachedIndexHtml.size !== stat.size) {
      const html = await fs.promises.readFile(index, 'utf8')
      cachedIndexHtml = {
        path: index,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        etag: `W/"idx-${stat.size}-${Math.round(stat.mtimeMs)}"`,
        html,
      }
    }
    res.setHeader('Cache-Control', REVALIDATE_CACHE)
    res.setHeader('ETag', cachedIndexHtml.etag)
    if (req.headers['if-none-match'] === cachedIndexHtml.etag) return res.status(304).end()
    res.type('html').send(cachedIndexHtml.html)
  } catch {
    res.status(404).type('html').send('<h2>前端尚未构建，请先在 canvas-app 目录运行 npm run build</h2>')
  }
}

// 预压缩静态资源直发（优先 .br，其次 .gz）：零运行时压缩 CPU，TTFB < 1ms。
const PRECOMP_MIME = {
  '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=UTF-8',
}
function acceptEncodingWeight(header, target) {
  const parts = String(header || '').split(',')
  let specific = null
  let wildcard = 0
  for (const part of parts) {
    const segs = part.trim().split(';').map((s) => s.trim())
    const name = (segs[0] || '').toLowerCase()
    if (!name) continue
    let q = 1
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i].match(/^q\s*=\s*([0-9.]+)$/i)
      if (m) q = Number(m[1])
    }
    if (!Number.isFinite(q)) q = 0
    if (name === target) specific = q
    else if (name === '*') wildcard = q
  }
  return specific !== null ? specific : wildcard
}
app.use('/assets', (req, res, next) => {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.range) return next()
  const rel = req.path.replace(/^\/+/, '')
  if (!rel || rel.includes('..')) return next()
  const ext = path.extname(rel).toLowerCase()
  const contentType = PRECOMP_MIME[ext]
  if (!contentType) return next()
  const accept = String(req.headers['accept-encoding'] || '')
  const brQ = acceptEncodingWeight(accept, 'br')
  const gzQ = acceptEncodingWeight(accept, 'gzip')
  const candidates = []
  if (brQ > 0) candidates.push(['.br', 'br', brQ])
  if (gzQ > 0) candidates.push(['.gz', 'gzip', gzQ])
  candidates.sort((a, b) => b[2] - a[2])
  if (!candidates.length) return next()
  const basePath = path.join(APP_DIST, 'assets', rel)
  const tryNext = (i) => {
    if (i >= candidates.length) return next()
    const [suffix, enc] = candidates[i]
    const target = basePath + suffix
    fs.stat(target, (err, st) => {
      if (err || !st.isFile()) return tryNext(i + 1)
      res.setHeader('Content-Type', contentType)
      res.setHeader('Content-Encoding', enc)
      res.setHeader('Vary', 'Accept-Encoding')
      res.setHeader('Cache-Control', IMMUTABLE_CACHE)
      res.setHeader('Content-Length', String(st.size))
      res.sendFile(target, (sendErr) => {
        if (sendErr && !res.headersSent) next()
      })
    })
  }
  tryNext(0)
})

app.use(
  express.static(APP_DIST, {
    index: false,
    redirect: false,
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(filePath) ? IMMUTABLE_CACHE : REVALIDATE_CACHE)
    },
  }),
)

app.get('/', (req, res) => {
  // AUTO_LOGIN_ADMIN=1 时：第一次进入 / 就确保本地管理员会话存在，后续无需输入密码。
  // 默认关闭 —— 登录页由前端路由渲染，这里只负责把壳发出去。
  try { auth.autoLoginAdminIfMissing(req, res) } catch (_) { /* ignore */ }
  sendApp(req, res)
})

// 精确访问 /assets/（兼容浏览器此前缓存过的 301 目录跳转）仍返回 SPA 入口；
// 缺失的具体文件 /assets/<file> 才 404（见下方注释）。
app.get('/assets/', sendApp)

// 缺失的静态资源（2026-12-09）：assets/ 下文件名带内容哈希，express.static 没命中走到这里 = 文件不存在
// （多半是旧标签页在要已被重建 --emptyOutDir 删掉的分包）。必须 404，不能回落 index.html —— 旧页面把 HTML
// 当模块解析会得到空组件（React #306）；404 才能让前端分包失败兜底（lib/chunk-reload.ts）识别并自动刷新。
// no-store：别让 CF / 浏览器把这个 404 缓存住。
app.get('/assets/*', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.status(404).type('text/plain').send('Not Found')
})

// SPA 回落：任何非 /api 的 GET 都返回应用入口，由前端 react-router 解析具体页面。
app.get('*', sendApp)

// ── 启动 ────────────────────────────────────────────────────────────
const server = http.createServer(app)
// 对齐 Cloudflare/反向代理长连接空闲超时，避免 502 keep-alive 竞态。
server.keepAliveTimeout = 65000
server.headersTimeout = 66000

// ── 桥接 Agent 托管（方案 C）：本机未运行 mcp-bridge 时自动拉起，随本服务退出 ──
// 环境变量：DISABLE_BRIDGE_AUTOSTART=1 关闭；BRIDGE_PORT / BRIDGE_TOKEN 自定义；
// BRIDGE_ALLOW_ORIGINS：追加进桥的 Origin 白名单（逗号分隔），隧道域名（如 https://your-domain.example.com）
// 打开的画布页访问本桥时必须放行，否则固定外网入口被 403 打死。默认空 = 不追加。
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 17372)
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || 'canvas-local'
const BRIDGE_ALLOW_ORIGINS = String(process.env.BRIDGE_ALLOW_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
let bridgeChild = null

function ensureLocalBridge() {
  if (process.env.DISABLE_BRIDGE_AUTOSTART === '1') {
    console.log('[bridge] DISABLE_BRIDGE_AUTOSTART=1，跳过自动托管')
    return
  }
  const bridgeDir = path.join(ROOT_DIR, 'mcp-bridge')
  const bridgeEntry = path.join(bridgeDir, 'dist', 'index.js')
  const probeUrl = `http://127.0.0.1:${BRIDGE_PORT}/config`
  const launch = () => {
    if (!fs.existsSync(bridgeEntry)) {
      console.log(`[bridge] 未发现 ${bridgeEntry}（需先构建），跳过自动托管`)
      return
    }
    try {
      const bridgeArgs = [
        bridgeEntry,
        '--standalone',
        '--port', String(BRIDGE_PORT),
        '--token', BRIDGE_TOKEN,
        '--canvas-origin', `http://127.0.0.1:${PORT}`,
      ]
      for (const origin of BRIDGE_ALLOW_ORIGINS) bridgeArgs.push('--allow-origin', origin)
      bridgeChild = spawn(
        process.execPath,
        bridgeArgs,
        {
          cwd: bridgeDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // 数据目录传给子进程（2026-11-13 二把手裁定隔离）：桥会写 chat-history 等状态到
          // DATA_DIR 下，不传就会与正式实例共用同一份对话历史 —— 测试版「测试数据不混正式」就漏了。
          env: { ...process.env, DATA_DIR: require('./dataDir.js').DATA_DIR },
        }
      )
      bridgeChild.stdout.on('data', (d) => process.stdout.write(`[bridge] ${d}`))
      bridgeChild.stderr.on('data', (d) => process.stderr.write(`[bridge] ${d}`))
      bridgeChild.on('error', (err) => console.error('[bridge] 子进程启动失败:', err.message))
      bridgeChild.on('exit', (code) => {
        console.log(`[bridge] 子进程已退出 (code=${code})`)
        bridgeChild = null
      })
      console.log(`[bridge] 已自动拉起 mcp-bridge（${probeUrl}，token=${BRIDGE_TOKEN}）`)
    } catch (err) {
      console.error('[bridge] 自动拉起失败:', err.message)
    }
  }
  fetch(probeUrl)
    .then((r) => r.json().catch(() => ({})))
    .then((j) => {
      if (j && j.ok) console.log(`[bridge] 检测到桥已在运行（${probeUrl}），跳过托管`)
      else launch()
    })
    .catch(() => launch())
}

function shutdownBridge() {
  if (bridgeChild && !bridgeChild.killed) {
    try { bridgeChild.kill() } catch (_) { /* ignore */ }
  }
}
process.on('SIGINT', () => { __closeConsoleLog(); shutdownBridge(); upscaleModule.shutdownHat(); upscaleModule.shutdownOSEDiff(); upscaleModule.shutdownAdcsr(); upscaleModule.shutdownComfy(); mattingModule.shutdownMatting(); require('./mediaFfmpeg').shutdownAll(); process.exit(0) })
process.on('SIGTERM', () => { __closeConsoleLog(); shutdownBridge(); upscaleModule.shutdownHat(); upscaleModule.shutdownOSEDiff(); upscaleModule.shutdownAdcsr(); upscaleModule.shutdownComfy(); mattingModule.shutdownMatting(); require('./mediaFfmpeg').shutdownAll(); process.exit(0) })

server.listen(PORT, HOST, () => {
  console.log(`[canvas-standalone] http://${HOST}:${PORT}`)
  if (HOST === '0.0.0.0' || HOST === '::') {
    // 打印可分享给局域网同事的地址
    try {
      const nets = require('os').networkInterfaces()
      // 虚拟/VPN 网卡（Wintun、Tailscale、VMware…）也有 IPv4，但同事根本路由不到；
      // 全打印出来会让人随手复制错那个。本机实测：vgate0 的 172.30.244.151 就在列表里，
      // 而真正可达的是 WLAN 的 192.168.x.x。识别不出来时退回「全打印」，宁可多也不漏。
      const VIRTUAL_IF = /^(vgate|tun|tap|wintun|tailscale|zerotier|vmware|virtualbox|vbox|hyper-?v|vethernet|bluetooth|docker|br-|veth|utun|ppp|wireguard|nordlynx|proton)/i
      const lan = []
      const virtual = []
      for (const name of Object.keys(nets)) {
        for (const net of nets[name] || []) {
          if (net.family !== 'IPv4' || net.internal) continue
          ;(VIRTUAL_IF.test(name) ? virtual : lan).push(`http://${net.address}:${PORT}`)
        }
      }
      if (lan.length) console.log(`[canvas-standalone] 局域网访问：${lan.join('  ')}`)
      if (virtual.length) console.log(`[canvas-standalone] 以下地址来自虚拟网卡，同事访问不到，别发给他们：${virtual.join('  ')}`)
    } catch (_) { /* 忽略 */ }
  }
  if (auth.autoLoginEnabled()) {
    console.log('[canvas-standalone] ⚠️ 免登录模式已开启（AUTO_LOGIN_ADMIN=1）：任何访问者都会自动以 admin 身份进入')
  } else {
    console.log(`[canvas-standalone] 账号登录已启用（${auth.userCount()} 个账号）；首次使用 admin / admin123，登录后必须改密`)
  }
  const cleaned = auth.cleanupSessions()
  if (cleaned.expired || cleaned.revoked) {
    console.log(`[canvas-standalone] 已清理废弃会话：过期 ${cleaned.expired} 条、已吊销 ${cleaned.revoked} 条`)
  }
  // 积分启动对账 + 视频任务恢复：先标记未确认提交上游的视频任务为失败，
  // 排除仍有 upstreamId 待恢复的冻结流水后，再把其余孤儿 frozen 全部退款，最后恢复轮询。
  try {
    const aiGateway = require('./aiGateway')
    const excludeLedgerIds = aiGateway.getRecoverableVideoChargeIds()
    credits.reconcileOrphanedFrozen({ excludeLedgerIds })
    aiGateway.resumePendingVideoTasks()
  } catch (e) {
    console.error(`[canvas-standalone] 积分/视频任务启动对账失败：${String((e && e.message) || e)}`)
  }
  ensureLocalBridge()
})

module.exports = { app, server }
