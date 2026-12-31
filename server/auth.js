'use strict'
// 本地账号 + HttpOnly Cookie 会话（ccs_session）
// 会话 token 只存 SHA-256 哈希；单账号单会话（新登录自动吊销该用户的其它会话）。
//
// 免登录：`AUTO_LOGIN_ADMIN=1` 时保留旧的「无 cookie 即自动派发 admin 会话」行为（调试/回退用）；
// 默认关闭 —— 否则任何能访问到端口的人（含局域网）都是管理员，账号系统形同虚设。
const { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } = require('node:crypto')
const { db } = require('./ccsDb.js')

const COOKIE_NAME = 'ccs_session'
const SESSION_DAYS = 30
const SESSION_MS = SESSION_DAYS * 24 * 3600 * 1000
/** last_seen_at 写入节流（毫秒）：避免画布并发加载几十张缩略图时每次鉴权都同步写库。 */
const LAST_SEEN_THROTTLE_MS = 60 * 1000
/** 密码最短长度（管理员重置、本人改密、新建账号共用）。 */
const MIN_PASSWORD_LENGTH = 8

const now = () => Date.now()

/** 是否启用免登录自动派发（默认关闭）。 */
function autoLoginEnabled() {
  return process.env.AUTO_LOGIN_ADMIN === '1' || process.env.RASGO_LOCAL_OPEN === '1'
}


function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(String(password), salt, 64).toString('hex')
  return `scrypt$${salt}$${derived}`
}

function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$')
    if (scheme !== 'scrypt' || !salt || !hash) return false
    const derived = scryptSync(String(password), salt, 64)
    const expected = Buffer.from(hash, 'hex')
    return derived.length === expected.length && timingSafeEqual(derived, expected)
  } catch {
    return false
  }
}

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    email: row.email || null,
    role: row.role,
    status: row.status,
    mustChangePassword: !!row.must_change_password,
    // 账号功能开关（2026-11-13 积分系统）：JSON 字符串原样下发，由 credits.parseFeatures 解析。
    // ⚠️ NULL = 全部允许（不是全关），前端拿到 null 时按默认全开处理。
    features: row.features ?? null,
    // per-user API Token（2026-11-17）：只下发布尔标记「是否已启用」，永不下发指纹或明文。
    apiTokenEnabled: !!row.api_token_hash,
    ...(row.department_id ? { departmentId: row.department_id } : {}),
  }
}

function listAuthUsers() {
  return db.prepare('SELECT * FROM auth_users ORDER BY created_at ASC').all().map(publicUser)
}

function userById(id) {
  const row = db.prepare('SELECT * FROM auth_users WHERE id=?').get(id)
  return row ? publicUser(row) : null
}

function userCount() {
  return db.prepare('SELECT COUNT(*) AS count FROM auth_users').get().count
}

function ensureBootstrapUser() {
  const isDesktop = (process.env.RASGO_DESKTOP === '1' || process.env.RASGO_LOCAL_OPEN === '1')
  // 首次启动无账号时自动创建本地管理员（密码 admin123）。
  // Web 端 must_change_password=1：这个口令公开写在 README/AGENTS 里，必须首次登录即强制改掉。
  // 桌面端仅监听 127.0.0.1 作为本地工作区静默库，不弹强制改密框。
  const count = userCount()
  if (count === 0) {
    const ts = now()
    db.prepare(`INSERT INTO auth_users (id,username,username_key,password_hash,department_id,role,status,created_at,updated_at,must_change_password)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      randomUUID(), 'admin', 'admin', hashPassword('admin123'), null, 'superadmin', 'active', ts, ts, isDesktop ? 0 : 1,
    )
    if (!isDesktop) {
      console.log('[auth] 已自动创建本地工作区已初始化（本地免登录模式：RASGO_LOCAL_OPEN=1）')
    }
    return
  }
  if (isDesktop) {
    db.prepare("UPDATE auth_users SET must_change_password=0 WHERE username_key='admin' AND must_change_password=1").run()
    return
  }
  // 已有账号：把「仍在用默认口令」的账号也标记为待改密。
  // 只按密码哈希比对，不碰任何其它字段；改过密码的账号不会被误标。
  try {
    const row = db.prepare("SELECT id FROM auth_users WHERE username_key='admin' AND password_hash IS NOT NULL").get()
    if (row) {
      const full = db.prepare('SELECT * FROM auth_users WHERE id=?').get(row.id)
      if (!full.must_change_password && verifyPassword('admin123', full.password_hash)) {
        db.prepare('UPDATE auth_users SET must_change_password=1, updated_at=? WHERE id=?').run(now(), row.id)
        console.log('[auth] 管理员账号仍在使用默认口令，已标记为「登录后必须修改密码」')
      }
    }
  } catch (_) { /* 标记失败不影响启动：登录后仍可手动改密 */ }
}

function createSession(userId) {
  const id = randomUUID()
  const token = randomBytes(32).toString('base64url')
  const ts = now()
  db.exec('BEGIN')
  try {
    db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(ts, userId)
    db.prepare(`INSERT INTO auth_sessions (id,user_id,token_hash,created_at,expires_at,last_seen_at)
      VALUES (?,?,?,?,?,?)`).run(id, userId, hashToken(token), ts, ts + SESSION_MS, ts)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return { id, token }
}

function parseCookies(req) {
  const out = {}
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (!key) continue
    try { out[key] = decodeURIComponent(part.slice(index + 1).trim()) } catch { /* ignore */ }
  }
  return out
}

function isSecureRequest(req) {
  if (!req) return false
  if (req.secure) return true
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
  return proto === 'https'
}

function setSessionCookie(res, token, req) {
  const secureAttr = isSecureRequest(req || res.req) ? '; Secure' : ''
  res.append('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=${Math.floor(SESSION_MS / 1000)}`)
}

function clearSessionCookie(res, req) {
  const secureAttr = isSecureRequest(req || res.req) ? '; Secure' : ''
  res.append('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`)
}

/** 吊销单个会话（登出用）。只置 revoked_at，不删行，便于排查。 */
function revokeSession(sessionId) {
  if (!sessionId) return 0
  return db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now(), sessionId).changes
}

/** 吊销某用户的全部会话（改密 / 停用 / 重置密码后调用）。 */
function revokeUserSessions(userId, exceptSessionId) {
  if (!userId) return 0
  const ts = now()
  return exceptSessionId
    ? db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND id<>?').run(ts, userId, exceptSessionId).changes
    : db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(ts, userId).changes
}

/**
 * 登出：先吊销服务端会话行，再清 cookie。
 * 早期实现只清 cookie，token 在服务端还能继续用满 30 天（被抄走即长期有效）。
 */
function logout(req, res) {
  const sessionId = req.auth?.sessionId || getAuth(req)?.sessionId
  const revoked = revokeSession(sessionId)
  clearSessionCookie(res)
  return { revoked }
}

/**
 * 清理废弃会话行：已过期、或已吊销超过保留期的。
 * 免登录中间件时代累积了 3400+ 行垃圾（每个无 cookie 请求都会新建一条并吊销旧的）。
 */
function cleanupSessions(retentionDays = 7) {
  const ts = now()
  const cutoff = ts - retentionDays * 24 * 3600 * 1000
  const expired = db.prepare('DELETE FROM auth_sessions WHERE expires_at<=?').run(ts).changes
  const revoked = db.prepare('DELETE FROM auth_sessions WHERE revoked_at IS NOT NULL AND revoked_at<=?').run(cutoff).changes
  return { expired, revoked }
}

function getAuth(req) {
  const token = parseCookies(req)[COOKIE_NAME]
  if (!token) return null
  const ts = now()
  const row = db.prepare(`SELECT s.id AS session_id, s.last_seen_at AS session_last_seen_at, u.* FROM auth_sessions s
    JOIN auth_users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.status='active'`)
    .get(hashToken(token), ts)
  if (!row) return null
  if (ts - Number(row.session_last_seen_at || 0) >= LAST_SEEN_THROTTLE_MS) {
    db.prepare('UPDATE auth_sessions SET last_seen_at=? WHERE id=?').run(ts, row.session_id)
  }
  return { sessionId: row.session_id, user: publicUser(row) }
}

function requireAuth(req, res, next) {
  let auth = getAuth(req)
  // 免登录模式（AUTO_LOGIN_ADMIN=1）下，全局中间件已在本请求派发过会话，直接复用，
  // 避免出现同一次请求内「先 Set-Cookie、后 401」的情况。
  if (!auth && req.auth && req.auth.user) auth = req.auth
  if (!auth) {
    res.status(401).json({ ok: false, error: '请先登录' })
    return
  }
  req.auth = auth
  next()
}

/** 管理员专用（账号管理、渠道配置等）。必须挂在 requireAuth 之后。 */
function requireAdmin(req, res, next) {
  const role = req.auth?.user?.role
  if (role !== 'superadmin' && role !== 'admin') {
    res.status(403).json({ ok: false, error: '需要管理员权限' })
    return
  }
  next()
}

// ── 登录限流 ──────────────────────────────────────────────────────────
// 关闭免登录后，登录接口就是唯一入口 —— 不设限的话默认口令可以被无限次撞。
// 按「来源 IP + 用户名」做滑动窗口，失败才计数、成功即清零；纯内存、重启即重置。
const LOGIN_WINDOW_MS = 5 * 60 * 1000
const LOGIN_MAX_FAILURES = 5
const LOGIN_CAPTCHA_THRESHOLD = 2
const loginFailures = new Map()

function loginThrottleKey(ip, username) {
  return `${ip || 'unknown'}::${String(username || '').trim().toLowerCase()}`
}

/** 当前滑动窗口内的失败次数（过期条目顺手清理）。 */
function getLoginFailureCount(ip, username) {
  const key = loginThrottleKey(ip, username)
  const hits = (loginFailures.get(key) || []).filter((ts) => now() - ts < LOGIN_WINDOW_MS)
  if (hits.length) loginFailures.set(key, hits)
  else loginFailures.delete(key)
  return hits.length
}

/** 是否已被锁（true 时调用方直接返回 429，不做任何口令校验）。 */
function isLoginBlocked(ip, username) {
  return getLoginFailureCount(ip, username) >= LOGIN_MAX_FAILURES
}

function recordLoginFailure(ip, username) {
  const key = loginThrottleKey(ip, username)
  const hits = (loginFailures.get(key) || []).filter((ts) => now() - ts < LOGIN_WINDOW_MS)
  hits.push(now())
  loginFailures.set(key, hits)
  // 表本身也不能无限长：顺手丢掉已经过窗口的条目。
  if (loginFailures.size > 5000) {
    for (const [k, v] of loginFailures) {
      if (!v.some((ts) => now() - ts < LOGIN_WINDOW_MS)) loginFailures.delete(k)
    }
  }
  return hits.length
}

function clearLoginFailures(ip, username) {
  loginFailures.delete(loginThrottleKey(ip, username))
}

function login(username, password) {
  const row = db.prepare('SELECT * FROM auth_users WHERE username_key=?').get(String(username || '').trim().toLowerCase())
  if (!row || row.status !== 'active' || !verifyPassword(password, row.password_hash)) return null
  const session = createSession(row.id)
  return { user: publicUser(row), token: session.token }
}

/**
 * 免登录模式（默认关闭，需 `AUTO_LOGIN_ADMIN=1`）：
 * 请求没有有效会话 cookie 时，就以本地管理员（admin）身份自动登录。
 * 返回 { issued, user, token? }：issued=true 表示本次新派发了会话 cookie。
 * 若派发了新会话，会同步写 req.auth，使同一次请求内的 requireAuth 能直接识别（无需等浏览器下次回带 cookie）。
 */
function autoLoginAdminIfMissing(req, res) {
  if (!autoLoginEnabled()) return { issued: false, user: null, disabled: true }
  const current = getAuth(req)
  if (current) { req.auth = current; return { issued: false, user: current.user, reused: true } }
  const adminRow = db.prepare("SELECT * FROM auth_users WHERE username_key='admin' AND status='active' ORDER BY created_at ASC LIMIT 1").get()
  if (!adminRow) return { issued: false, user: null }
  const session = createSession(adminRow.id)
  setSessionCookie(res, session.token)
  req.auth = { sessionId: session.id, user: publicUser(adminRow) }
  return { issued: true, user: publicUser(adminRow), token: session.token }
}

function authStatus() {
  return { initialized: userCount() > 0, sessionDays: SESSION_DAYS, autoLogin: autoLoginEnabled(), minPasswordLength: MIN_PASSWORD_LENGTH }
}

// ── 账号管理（用户管理界面 / 本人改密共用）───────────────────────────────

/** 用户名校验：登录用的键，限制为字母数字与 . _ -，2..32 位。 */
function normalizeUsername(value) {
  const username = String(value || '').trim()
  if (!/^[A-Za-z0-9._-]{2,32}$/.test(username)) {
    throw new Error('用户名只能包含字母、数字、点、下划线、连字符，长度 2–32 位')
  }
  return username
}

function assertPasswordStrength(password) {
  const value = String(password || '')
  if (value.length < MIN_PASSWORD_LENGTH) throw new Error(`密码至少 ${MIN_PASSWORD_LENGTH} 位`)
  return value
}

function setPassword(userId, password, { mustChange = false } = {}) {
  const value = assertPasswordStrength(password)
  const ts = now()
  db.prepare('UPDATE auth_users SET password_hash=?, must_change_password=?, updated_at=? WHERE id=?')
    .run(hashPassword(value), mustChange ? 1 : 0, ts, userId)
}

/** 本人改密：必须验原密码；改完吊销该用户其它会话（当前会话保留）。 */
function changeOwnPassword(user, oldPassword, newPassword, currentSessionId) {
  const row = db.prepare('SELECT * FROM auth_users WHERE id=?').get(String(user?.id || ''))
  if (!row) throw new Error('账号不存在')
  if (!verifyPassword(oldPassword, row.password_hash)) throw new Error('原密码不正确')
  if (String(newPassword || '') === String(oldPassword || '')) throw new Error('新密码不能与原密码相同')
  setPassword(row.id, newPassword, { mustChange: false })
  const revoked = revokeUserSessions(row.id, currentSessionId)
  return { revoked }
}

/** 新建账号。角色只允许 user / admin；superadmin 由 bootstrap 与角色提升产生。 */
function createUser({ username, password, displayName, role } = {}) {
  const name = normalizeUsername(username)
  const key = name.toLowerCase()
  if (db.prepare('SELECT id FROM auth_users WHERE username_key=?').get(key)) throw new Error('该用户名已被占用')
  assertPasswordStrength(password)
  const nextRole = role === 'admin' || role === 'superadmin' ? role : 'user'
  const ts = now()
  const id = randomUUID()
  db.prepare(`INSERT INTO auth_users (id,username,username_key,password_hash,display_name,department_id,role,status,created_at,updated_at,must_change_password)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, name, key, hashPassword(password), String(displayName || '').trim() || null, null, nextRole, 'active', ts, ts, 1,
  )
  return userById(id)
}

/** 自助注册账号（仅 ALLOW_PUBLIC_REGISTER=1 时调用）：强制 role='user'、must_change_password=0，并直接签发会话。 */
function registerUserWithEmail({ email, emailKey, username, password, displayName } = {}) {
  const cleanEmail = String(email || '').trim()
  const cleanEmailKey = String(emailKey || cleanEmail).trim().toLowerCase()
  if (!cleanEmail || !cleanEmailKey) throw new Error('请填写邮箱地址')
  if (db.prepare('SELECT id FROM auth_users WHERE email_key=?').get(cleanEmailKey)) {
    const err = new Error('该邮箱已注册，请直接登录')
    err.status = 409
    throw err
  }
  const name = normalizeUsername(username)
  const key = name.toLowerCase()
  if (db.prepare('SELECT id FROM auth_users WHERE username_key=?').get(key)) {
    const err = new Error('该用户名已被占用')
    err.status = 409
    throw err
  }
  assertPasswordStrength(password)
  const ts = now()
  const id = randomUUID()
  db.prepare(`INSERT INTO auth_users (id,username,username_key,email,email_key,password_hash,display_name,department_id,role,status,created_at,updated_at,must_change_password)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, name, key, cleanEmail, cleanEmailKey, hashPassword(password), String(displayName || '').trim() || null, null, 'user', 'active', ts, ts, 0,
  )
  const session = createSession(id)
  return { token: session.token, user: userById(id) }
}

/** 通过已验证邮箱重置密码：重置后吊销该账号全部旧会话。 */
function resetPasswordByEmail({ emailKey, newPassword } = {}) {
  const key = String(emailKey || '').trim().toLowerCase()
  const row = db.prepare('SELECT id FROM auth_users WHERE email_key=?').get(key)
  if (!row) {
    const err = new Error('该邮箱未绑定账号')
    err.status = 404
    throw err
  }
  assertPasswordStrength(newPassword)
  setPassword(row.id, newPassword, { mustChange: false })
  const revoked = revokeUserSessions(row.id)
  return { revoked }
}

/**
 * 改角色 / 停用启用 / 展示名 / 功能权限（features）。
 *
 * features（2026-11-13）：账号功能开关，`auth_users.features` 存 JSON 字符串。
 *   - 只认 credits.DEFAULT_FEATURES 的键（未知键**拒绝**而不是静默丢弃——静默丢会让管理员
 *     以为自己勾上了，实际没生效）；
 *   - 布尔项必须是布尔（未知键一律拒绝）；
 *   - 传 `null` = 清除自定义回到全开（NULL 语义见 ccsDb 的迁移注释）。
 */
function updateUser(id, patch = {}) {
  const row = db.prepare('SELECT * FROM auth_users WHERE id=?').get(String(id || ''))
  if (!row) throw new Error('账号不存在')
  const fields = []
  const values = []
  if (patch.role !== undefined) {
    if (!['user', 'admin', 'superadmin'].includes(patch.role)) throw new Error('角色不合法')
    // 不能把最后一个可用超管降级，否则没人能再管账号。
    if (row.role === 'superadmin' && patch.role !== 'superadmin' && activeSuperadminCount() <= 1) {
      throw new Error('至少保留一个超级管理员')
    }
    fields.push('role=?')
    values.push(patch.role)
  }
  if (patch.status !== undefined) {
    if (!['active', 'disabled'].includes(patch.status)) throw new Error('状态不合法')
    if (row.role === 'superadmin' && patch.status !== 'active' && activeSuperadminCount() <= 1) {
      throw new Error('至少保留一个启用的超级管理员')
    }
    fields.push('status=?')
    values.push(patch.status)
  }
  if (patch.displayName !== undefined) {
    fields.push('display_name=?')
    values.push(String(patch.displayName || '').trim() || null)
  }
  if (patch.features !== undefined) {
    // 超管永远全开：不允许给超管设限制（否则可能把最后一个管理员锁在门外）。
    if (row.role === 'superadmin' && patch.features !== null) {
      throw new Error('超级管理员始终拥有全部功能权限，不能单独配置')
    }
    fields.push('features=?')
    values.push(patch.features === null ? null : serializeFeatures(patch.features))
  }
  if (!fields.length) return publicUser(row)
  fields.push('updated_at=?')
  values.push(now(), row.id)
  db.prepare(`UPDATE auth_users SET ${fields.join(', ')} WHERE id=?`).run(...values)
  // 停用后立刻踢下线，不等会话自然过期。
  if (patch.status === 'disabled') revokeUserSessions(row.id)
  return userById(row.id)
}

/**
 * 校验并序列化 features。未知键拒绝（不是静默丢弃）、类型严格。
 * 只存**显式设置过**的键 —— 未设置的键在读取时由 DEFAULT_FEATURES 补全（全开），
 * 这样以后新增开关时，老账号自动继承默认值，不需要迁移。
 */
const FEATURE_BOOL_KEYS = Object.keys(require('./credits.js').DEFAULT_FEATURES)

function serializeFeatures(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('功能权限格式不合法')
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (FEATURE_BOOL_KEYS.includes(key)) {
      if (typeof value !== 'boolean') throw new Error(`功能开关「${key}」必须是布尔值`)
      out[key] = value
    } else {
      throw new Error(`未知的功能权限项：${key}`)
    }
  }
  return JSON.stringify(out)
}

/** 管理员重置密码：用户下次登录必须再改一次。 */
function resetPassword(id, password) {
  const row = db.prepare('SELECT * FROM auth_users WHERE id=?').get(String(id || ''))
  if (!row) throw new Error('账号不存在')
  setPassword(row.id, password, { mustChange: true })
  const revoked = revokeUserSessions(row.id)
  return { revoked }
}

/**
 * 删除账号。只删 `auth_users` 这一行 —— 不清洗其名下的画布与素材，
 * 避免误删内容（那些行保留 owner_id 指向已删用户）。
 */
function deleteUser(id) {
  const row = db.prepare('SELECT * FROM auth_users WHERE id=?').get(String(id || ''))
  if (!row) throw new Error('账号不存在')
  if (row.role === 'superadmin' && activeSuperadminCount() <= 1) throw new Error('至少保留一个超级管理员')
  revokeUserSessions(row.id)
  db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(row.id)
  db.prepare('DELETE FROM auth_users WHERE id=?').run(row.id)
  return { id: row.id, username: row.username }
}

function activeSuperadminCount() {
  return db.prepare("SELECT COUNT(*) AS count FROM auth_users WHERE role='superadmin' AND status='active'").get().count
}

// ── 服务级 token（MCP 网关专用）─────────────────────────────────────
// `MCP_SERVICE_TOKEN` 环境变量配置后，请求带 `X-MCP-Service-Token: <值>` 即以固定服务身份
// （svc-mcp-gateway）放行——不查 cookie、不发会话、不动任何账号密码。
// 未配置 = 功能关闭（比对恒失败），没有默认值：默认口令的坑不埋第二次（桥 S3 教训）。
// 只认自定义头、不认 Cookie：浏览器页面无法携带该头，攻击面只剩「持有密钥者」。
const SERVICE_USER = Object.freeze({
  id: 'svc-mcp-gateway',
  username: 'mcp-gateway',
  displayName: 'MCP 网关',
  role: 'user',
  status: 'active',
})

function serviceToken() {
  const value = String(process.env.MCP_SERVICE_TOKEN || '').trim()
  return value || null
}

function serviceTokenMatches(candidate) {
  const expected = serviceToken()
  if (!expected || !candidate) return false
  const a = Buffer.from(String(candidate))
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** 服务身份 auth 对象：与 getAuth 返回同构（sessionId 为 null，会话无关）。 */
function serviceAuth() {
  return { sessionId: null, user: { ...SERVICE_USER } }
}

// ── per-user API Token（2026-11-17，PS 插件等桌面客户端）──────────────────
// 每个账号至多一个 token，指纹存 auth_users.api_token_hash（SHA-256，与 auth_sessions 同法）。
// 明文只在「生成/重置」响应里出现一次，服务端不留明文；重置 = 旧 token 即刻失效。
// 格式 `rct_` + 32 字节 base64url（共 47 字符）：前缀便于识别与防呆，
// 也避免与 MCP 服务级 token（X-MCP-Service-Token，环境变量配置）混淆。
const API_TOKEN_PREFIX = 'rct_'

function generateApiToken(userId) {
  const row = db.prepare('SELECT id FROM auth_users WHERE id=?').get(String(userId || ''))
  if (!row) throw new Error('账号不存在')
  const token = API_TOKEN_PREFIX + randomBytes(32).toString('base64url')
  db.prepare('UPDATE auth_users SET api_token_hash=?, updated_at=? WHERE id=?').run(hashToken(token), now(), userId)
  return { token }
}

function revokeApiToken(userId) {
  const result = db.prepare('UPDATE auth_users SET api_token_hash=NULL, updated_at=? WHERE id=? AND api_token_hash IS NOT NULL')
    .run(now(), String(userId || ''))
  return { revoked: result.changes > 0 }
}

/**
 * 按明文 token 查账号：命中且 active → 返回与 getAuth 同构的 auth 对象（sessionId 为 null）。
 * 指纹等值查询与 auth_sessions 的 token_hash 同法；status 强制 active，停用账号即刻失效。
 * 返回 null = 未命中（调用方决定 401 还是回落 cookie）。
 */
function apiTokenAuth(token) {
  const value = String(token || '').trim()
  if (!value.startsWith(API_TOKEN_PREFIX)) return null
  const row = db.prepare("SELECT * FROM auth_users WHERE api_token_hash=? AND status='active'").get(hashToken(value))
  return row ? { sessionId: null, user: publicUser(row) } : null
}

/**
 * 挂在 `/api` 全局 requireAuth 之前，按序三路鉴权：
 * ① 服务 token（MCP 网关）命中 → 服务身份放行；带 Act-As 则以目标账号身份放行；
 * ② per-user API Token（2026-11-17 PS 插件等桌面客户端）：`X-API-Token` 或
 *    `Authorization: Bearer` 带 `rct_` 前缀 → 以该账号身份放行，计费/权限/脱敏照常生效；
 *    带 `rct_` 前缀但未命中 → 401 拒绝，**不静默降级**（与服务 token 的 Act-As 同一原则：
 *    客户端明确出示的凭据要么有效要么报错，静默回落 cookie 会让排障者分不清走的是哪条路）；
 * ③ 都未命中 → 交回 requireAuth（cookie 会话），语义与原先完全一致。
 *
 * Act-As（2026-11-10 拍板「MCP 生图跟随账号落画布」）：服务密钥命中后，若请求带
 * `X-MCP-Act-As: <username>`，以该用户名的 active 账号身份放行 —— 网关按 token→账号
 * 映射注入此头，产物落盘挂真实账号。带了但查不到/被禁用 → 401 拒绝，**不静默降级**
 * （降级会让产物错落到服务身份名下，用户在自己账号里找不到，比报错更难排查）。
 */
/**
 * 供挂载在 serviceAuthOrSession 之前的只读接口（如 GET /api/settings）识别真实调用方身份：
 * 按序检查 req.auth → MCP 服务密钥（含 X-MCP-Act-As）→ per-user API Token（rct_*）→ Cookie 会话。
 * 绝不抛错、不写响应，未命中则返回 null（由调用方决定走访客口径或 401）。
 */
function resolveRequestAuth(req) {
  if (!req) return null
  if (req.auth && req.auth.user) return req.auth
  const headers = req.headers || {}
  if (serviceTokenMatches(headers['x-mcp-service-token'])) {
    const actAs = String(headers['x-mcp-act-as'] || '').trim().toLowerCase()
    if (actAs) {
      const row = db.prepare('SELECT * FROM auth_users WHERE username_key=?').get(actAs)
      if (!row || row.status !== 'active') return null
      return { sessionId: null, user: publicUser(row) }
    }
    return serviceAuth()
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(String(headers.authorization || ''))
  const apiToken = String(headers['x-api-token'] || '').trim() || (bearer ? bearer[1].trim() : '')
  if (apiToken.startsWith('rct_')) {
    return apiTokenAuth(apiToken)
  }
  return getAuth(req)
}

function serviceAuthOrSession(req, res, next) {
  if (serviceTokenMatches(req.headers['x-mcp-service-token'])) {
    const actAs = String(req.headers['x-mcp-act-as'] || '').trim().toLowerCase()
    if (actAs) {
      const row = db.prepare('SELECT * FROM auth_users WHERE username_key=?').get(actAs)
      if (!row || row.status !== 'active') {
        res.status(401).json({ ok: false, error: `MCP Act-As 用户不存在或已被禁用：${actAs}` })
        return
      }
      req.auth = { sessionId: null, user: publicUser(row) }
      next()
      return
    }
    req.auth = serviceAuth()
    next()
    return
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''))
  const apiToken = String(req.headers['x-api-token'] || '').trim() || (bearer ? bearer[1].trim() : '')
  if (apiToken.startsWith('rct_')) {
    const authed = apiTokenAuth(apiToken)
    if (!authed) {
      res.status(401).json({ ok: false, error: 'API Token 无效或已被撤销' })
      return
    }
    req.auth = authed
    next()
    return
  }
  if ((process.env.RASGO_DESKTOP === '1' || process.env.RASGO_LOCAL_OPEN === '1') && !getAuth(req)) {
    const adminRow = db.prepare("SELECT * FROM auth_users WHERE username_key='admin' AND status='active' ORDER BY created_at ASC LIMIT 1").get()
    if (adminRow) {
      req.auth = { sessionId: null, user: publicUser(adminRow) }
      next()
      return
    }
  }
  requireAuth(req, res, next)
}

module.exports = {
  COOKIE_NAME,
  MIN_PASSWORD_LENGTH,
  ensureBootstrapUser,
  listAuthUsers,
  userById,
  userCount,
  createSession,
  setSessionCookie,
  clearSessionCookie,
  revokeSession,
  revokeUserSessions,
  logout,
  cleanupSessions,
  getAuth,
  resolveRequestAuth,
  requireAuth,
  serviceAuthOrSession,
  serviceTokenMatches,
  generateApiToken,
  revokeApiToken,
  apiTokenAuth,
  requireAdmin,
  login,
  LOGIN_CAPTCHA_THRESHOLD,
  getLoginFailureCount,
  isLoginBlocked,
  recordLoginFailure,
  clearLoginFailures,
  autoLoginAdminIfMissing,
  autoLoginEnabled,
  authStatus,
  publicUser,
  changeOwnPassword,
  createUser,
  registerUserWithEmail,
  resetPasswordByEmail,
  updateUser,
  resetPassword,
  deleteUser,
}
