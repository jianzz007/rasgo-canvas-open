const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const ROOT = path.join(__dirname, '..')
// 渠道配置走单一事实源（server/dataDir.js，2026-11-13 二把手裁定隔离）：
// providers.json 里是**真实渠道 API key** —— 测试实例若写正式那份，等于把测试 key 灌进正式配置，
// 正式版出图会直接坏掉。这比「测试画布混进正式列表」严重，所以必须隔离。
// 兜底：测试目录没有 providers.json 时走下面的 defaultProviders()（无 .env key 就返回空数组），
// 不报错崩溃 —— 测试版本就要自己配渠道。
const PROVIDERS_PATH = require('./dataDir.js').dataPath('providers.json')

let cachedDotEnv = null
function loadDotEnv() {
  if (cachedDotEnv !== null) return cachedDotEnv
  const out = {}
  try {
    const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
  } catch {}
  cachedDotEnv = out
  return out
}

// providers.json 按 mtimeMs + size 缓存，避免每次网关/配置读取都同步读盘与 JSON.parse。
let cachedProvidersFile = { mtimeMs: -1, size: -1, list: null }
function readProvidersCached() {
  try {
    const st = fs.statSync(PROVIDERS_PATH)
    if (cachedProvidersFile.list && cachedProvidersFile.mtimeMs === st.mtimeMs && cachedProvidersFile.size === st.size) {
      return cachedProvidersFile.list
    }
    const parsed = JSON.parse(fs.readFileSync(PROVIDERS_PATH, 'utf8'))
    if (Array.isArray(parsed)) {
      cachedProvidersFile = { mtimeMs: st.mtimeMs, size: st.size, list: parsed }
      return parsed
    }
  } catch {
    cachedProvidersFile = { mtimeMs: -1, size: -1, list: null }
  }
  return null
}

function invalidateProvidersCache() {
  cachedProvidersFile = { mtimeMs: -1, size: -1, list: null }
}

function mergedEnv() {
  return { ...process.env, ...loadDotEnv() }
}

function defaultProviders() {
  const env = mergedEnv()
  const key = String(env.AI_API_KEY || '').trim()
  const baseUrl = String(env.AI_BASE_URL || '').trim()
  const model = String(env.AI_MODEL || '').trim()
  if (!key) return []
  const name = String(env.AI_NAME || 'AI 引擎').trim()
  const caps = (String(env.AI_CAPS || '').split(',').map((s) => s.trim()).filter(Boolean).length
    ? String(env.AI_CAPS).split(',').map((s) => s.trim()).filter(Boolean)
    : ['llm', 'image', 'video', 'audio'])
  return [{
    id: 'local',
    name,
    enabled: true,
    base_url: baseUrl || 'https://api.example.com',
    api_key: key,
    protocol: String(env.AI_PROTOCOL || 'openai-compat').trim(),
    models: [{ model: model || 'default', name: model || 'default', caps, protocol: String(env.AI_PROTOCOL || 'openai-compat').trim() }],
  }]
}

// 内置 Mock（测试用）默认**不上线**：providers.json 里它已置 enabled=false，否则
// mock-chat / mock-image / mock-video 会经 publicModelEntries() 混进内置网关的模型清单，
// 所有用户都能在画布下拉里选到 —— 用户明确要求「能选的模型要跟内置网关配的一致」。
// 做双轨 E2E 验证时用 `ENABLE_MOCK_PROVIDER=1` 临时放出来，不必去改共享的 data/providers.json。
function withMockOverride(list) {
  if (String(process.env.ENABLE_MOCK_PROVIDER || '') !== '1') return list
  return list.map((provider) => (provider && provider.id === 'mock' ? { ...provider, enabled: true } : provider))
}

function loadProviders() {
  const parsed = readProvidersCached()
  if (parsed) return withMockOverride(parsed).map(mergeDynamicModels)
  return withMockOverride(defaultProviders())
}

/**
 * 每条渠道的对外**脱敏代号**（2026-11-14）：sha256('alias:' + provider.id) 前 8 位十六进制。
 *
 * 为什么**确定性派生**而不是随机+落盘：① syncProviderChannel 会在运行期新建渠道，
 * 「启动时补写一次」覆盖不到它们，随机现算又会让非 admin 的路由键（存进 localStorage 的
 * 模型值「模型名（aliasId）」）每次请求漂移 —— 全员模型失效；② 派生值重启不变、动态新增即得、
 * 无写盘竞态。脱敏目标是「不把真渠道名发给非 admin」，hash 单向不可逆即可满足
 * （防的是顺手看见，不是抗主动爆破 —— 威胁模型见方案卡）。
 * provider.id 缺失返回空串（调用方按真名兜底）。
 */
function aliasIdFor(provider) {
  const id = String((provider && provider.id) || '').trim()
  if (!id) return ''
  return crypto.createHash('sha256').update(`alias:${id}`).digest('hex').slice(0, 8)
}

/** 模型改名等 providers.json 写操作的串行闸（上一次写盘完成前，下一次排队等待）。 */
let providersWriteChain = Promise.resolve()
function withProvidersWriteLock(task) {
  const next = providersWriteChain.then(task, task)
  providersWriteChain = next.catch(() => {})
  return next
}

/**
 * 读 providers.json 的**原始数组**（不做 merge/mock 覆写），供写入类函数（sync/delete）用。
 *
 * 与 loadProviders 的区别：那个是「给运行期用的合并视图」，这个是「落盘前的原始事实」——
 * 写回去必须是磁盘上的原样，不能把 mock 覆写、动态模型合并结果写进文件。
 *
 * 兜底（2026-11-13）：文件不存在 / 内容损坏 → 返回空数组，不抛 ENOENT。
 * 测试实例首次保存渠道必然遇到「文件还不存在」；把「还没配过渠道」当错误崩掉请求是错的。
 */
function readProvidersFile() {
  try {
    if (!fs.existsSync(PROVIDERS_PATH)) return []
    const parsed = JSON.parse(fs.readFileSync(PROVIDERS_PATH, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function toPublic(provider) {
  return {
    id: provider.id,
    name: String(provider.name || provider.id),
    enabled: provider.enabled !== false,
    base_url: provider.base_url ? String(provider.base_url).replace(/\/+$/, '') : '',
    protocol: String(provider.protocol || ''),
    source: String(provider.source || ''),
    cli_tool: String(provider.cli_tool || ''),
    api_key_set: !!(provider.api_key && String(provider.api_key).trim()),
    models: Array.isArray(provider.models) ? provider.models : [],
  }
}

function listProviders() {
  return loadProviders().sort((a, b) => Number(b.enabled) - Number(a.enabled)).map(toPublic)
}

function getProvider(id) {
  const p = loadProviders().find((x) => x.id === id)
  return p ? toPublic(p) : null
}

function revealProvider(id) {
  return loadProviders().find((x) => x.id === id) || null
}

function allProviders() {
  return loadProviders()
}

function firstUsableProvider(cap) {
  return loadProviders()
    .filter((p) => p.enabled && p.api_key && p.base_url && (p.models || []).some((m) => (m.caps || []).includes(cap)))
    .sort((a, b) => Number(a.sort || 0) - Number(b.sort || 0))[0] || null
}

// ── M5 动态模型发现（openaiCompat 等聚合中转站）────────────────────────
// providers.json 条目声明 "dynamic_models": true 且填有 api_key 时，
// 从上游 {base_url}/v1/models 拉取模型列表，按名称启发式推断 caps，
// 与静态 models[] 合并（静态优先）。10min TTL，失败回退静态列表。
const DISCOVERY_TTL_MS = 10 * 60 * 1000
const dynamicModels = new Map()
const inFlight = new Set()

function inferCaps(name) {
  const n = String(name || '').toLowerCase()
  if (/(embedding|moderation|rerank|search|guard|realtime|transcri)/.test(n)) return []
  if (/(image|dall-e|dalle|flux|seedream|wanx|midjourney|nano-banana)/.test(n)) return ['image']
  if (/(video|sora|seedance|kling|vidu|jimeng|veo|luma|runway)/.test(n)) return ['video']
  if (/(whisper|tts|audio|speech)/.test(n)) return ['audio']
  return ['llm']
}

function mergeDynamicModels(provider) {
  if (!isDynamicEligible(provider)) return provider
  const hit = dynamicModels.get(provider.id)
  if (!hit || !hit.models.length) return provider
  const staticIds = new Set((provider.models || []).map((m) => m.model))
  const merged = [...(provider.models || []), ...hit.models.filter((m) => !staticIds.has(m.model))]
  return { ...provider, models: merged }
}

function isDynamicEligible(provider) {
  return !!(provider && provider.dynamic_models && provider.enabled !== false
    && String(provider.base_url || '').trim() && String(provider.api_key || '').trim())
}

async function fetchDynamicModels(provider) {
  const base = String(provider.base_url || '').trim().replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${provider.api_key || ''}` },
      signal: controller.signal,
    })
    if (!res.ok) return null
    const data = await res.json()
    const ids = (Array.isArray(data?.data) ? data.data : [])
      .map((m) => String(m?.id || '').trim())
      .filter(Boolean)
    return ids.map((id) => ({ model: id, name: id, caps: inferCaps(id), protocol: 'openai-compat' }))
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function refreshDynamicProvider(provider) {
  const fetched = await fetchDynamicModels(provider)
  if (fetched && fetched.length) {
    dynamicModels.set(provider.id, { at: Date.now(), models: fetched })
    console.log(`[engineCatalog] ${provider.id} 动态发现 ${fetched.length} 个模型`)
    return true
  }
  dynamicModels.set(provider.id, { at: Date.now(), models: [] })
  return false
}

async function ensureCatalogFresh() {
  const now = Date.now()
  const stale = (p) => {
    const hit = dynamicModels.get(p.id)
    return !hit || now - hit.at > DISCOVERY_TTL_MS
  }
  const pending = loadProviders().filter((p) => isDynamicEligible(p) && stale(p) && !inFlight.has(p.id))
  if (!pending.length) return
  pending.forEach((p) => inFlight.add(p.id))
  try {
    await Promise.all(pending.map(refreshDynamicProvider))
  } finally {
    pending.forEach((p) => inFlight.delete(p.id))
  }
}

function preheatCatalog() {
  loadProviders()
    .filter(isDynamicEligible)
    .forEach((provider) => {
      refreshDynamicProvider(provider).catch(() => {})
    })
}

// ── 渠道同步：前端「配置 → 渠道」 → data/providers.json ──────────────────────
// 内置网关的模型列表 = providers.json 各 provider 的 models 并集，此前只能手改文件。
// 这里让前端保存渠道时把整条渠道同步过来：按 baseUrl 匹配既有 provider，**匹配不到就新建**，
// 于是「在前端加一个渠道 + 勾几个模型」就能直接在内置网关里用，不必再改服务端文件。
//
// 安全边界（有意收窄，勿放宽）：
//   - 不删除任何 provider；
//   - 已存在 provider 只更新 name / api_key / models，不碰 enabled / sort / protocol；
//   - 前端传空 api_key 时不覆盖服务端已存的 key（避免一次保存把凭据抹掉）；
//   - 只接受绝对 http(s) baseUrl（相对路径的 gateway / mock 渠道不落库）；
//   - 新建 provider 必须有 api_key，否则必然 401，不如不建。
const CAP_WHITELIST = new Set(['llm', 'image', 'video', 'audio', 'text'])

function normalizeProviderProtocol(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (raw === 'gemini') return 'gemini'
  if (raw === 'ark') return 'ark'
  return 'openai-compat'
}

/** 比较 base_url 时忽略大小写、尾部斜杠与 /v1 后缀（providers.json 里 agnes 带 /v1，前端渠道常不带）。 */
function normalizeBaseUrl(value) {
  return String(value || '').trim().toLowerCase().replace(/\/+$/, '').replace(/\/v1$/, '')
}

function sanitizeCaps(value, modelName) {
  const list = Array.isArray(value)
    ? value.map((item) => String(item || '').trim().toLowerCase()).filter((item) => CAP_WHITELIST.has(item))
    : []
  return list.length ? Array.from(new Set(list)) : inferCaps(modelName)
}

/** 新建 provider 的 id：user-<host>，重名时追加序号。 */
function providerIdFor(baseUrl, list) {
  let host = ''
  try { host = new URL(baseUrl).host.replace(/[^a-zA-Z0-9.-]/g, '') } catch { host = '' }
  const base = `user-${host || 'channel'}`
  const used = new Set(list.map((item) => item.id))
  let id = base
  let seq = 2
  while (used.has(id)) { id = `${base}-${seq}`; seq += 1 }
  return id
}

/**
 * 同步一条前端渠道到 providers.json（upsert）。
 * 返回 { matched, created, providerId, models, skipped, movedFromBaseUrl? }：
 *   matched=false 表示没落库（skipped 给出原因：empty / no-key / bad-url）；
 *   movedFromBaseUrl 非空表示这次是「改地址」：既有 provider 被原地迁到新 baseUrl，没有新建。
 */
function syncProviderChannel(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('baseUrl 仅支持 http(s) 绝对地址')
  const target = normalizeBaseUrl(baseUrl)
  const explicitProviderId = String(raw.providerId || '').trim()
  const createNew = Boolean(raw.createNew)
  // 文件不存在时按空列表起（2026-11-13 二把手裁定要求兜底）：测试实例的 data-test/providers.json
  // 首次保存渠道必然是「文件还不存在」，裸 readFileSync 会 ENOENT 崩掉整个请求。
  // 与 loadProviders 的容错口径一致：读不到就当空清单，不把「还没配过渠道」当成错误。
  const list = readProvidersFile()
  if (!Array.isArray(list)) throw new Error('providers.json 结构异常')

  // 支持同一中转站 baseUrl 配多条渠道（不同分组 / API Key）：
  // 1) 编辑态显式传 providerId → 精准匹配该条；
  // 2) 新建态 createNew=true → 不按 baseUrl 覆盖已有条，直接新建带序号后缀的新 provider；
  // 3) 旧调用方（未传 providerId 且非 createNew）→ 维持按 baseUrl 匹配与 previousBaseUrl 迁移。
  let provider = explicitProviderId
    ? list.find((item) => item.id === explicitProviderId)
    : undefined
  if (!provider && !createNew) {
    const baseMatches = list.filter((item) => normalizeBaseUrl(item.base_url) === target)
    if (baseMatches.length > 1) {
      throw new Error('同一接口地址存在多个渠道，请刷新页面后重试（缺少渠道 ID）')
    }
    provider = baseMatches[0]
  }
  let movedFromBaseUrl = ''
  const previousTarget = normalizeBaseUrl(raw.previousBaseUrl)
  if (!provider && !createNew && previousTarget && previousTarget !== target) {
    const previous = list.find((item) => normalizeBaseUrl(item.base_url) === previousTarget)
    if (previous) {
      movedFromBaseUrl = String(previous.base_url || '')
      previous.base_url = baseUrl
      provider = previous
    }
  } else if (provider && previousTarget && previousTarget !== target) {
    movedFromBaseUrl = String(provider.base_url || '')
    provider.base_url = baseUrl
  }
  const explicitProtocolRaw = String(raw.protocol || raw.apiFormat || '').trim()
  const hasExplicitProtocol = Boolean(explicitProtocolRaw)
  const targetProtocol = hasExplicitProtocol ? normalizeProviderProtocol(explicitProtocolRaw) : normalizeProviderProtocol(provider && provider.protocol)
  const existing = new Map(((provider && provider.models) || []).map((model) => [model.model, model]))
  const next = []
  const seen = new Set()
  for (const item of Array.isArray(raw.models) ? raw.models : []) {
    const name = String((item && item.model) || item || '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    const prev = existing.get(name)
    // caps 归属：前端明确传来的非空 caps 就是用户刚在渠道页选的能力，必须以它为准 —— 已存在的
    // 模型也覆盖（否则「改成生图保存后又变回文本」：老 caps 是首次落库时按模型名猜的，而渠道页
    // 改不动它）。没传或传空数组时才保留服务端原值，避免别处一次不带 caps 的保存把手配抹掉。
    const hasExplicitCaps = Array.isArray(item && item.caps) && (item.caps || []).length > 0
    const caps = hasExplicitCaps ? sanitizeCaps(item.caps, name) : ((prev && Array.isArray(prev.caps) && prev.caps.length) ? prev.caps : sanitizeCaps(item && item.caps, name))
    next.push(prev ? { ...prev, model: name, name: prev.name || name, caps, ...(hasExplicitProtocol ? { protocol: targetProtocol } : {}) } : { model: name, name, caps, protocol: targetProtocol })
  }
  // 空集合不动盘：把渠道清空只会让该渠道整体不可用，属于误操作。
  if (!next.length) return { matched: false, created: false, providerId: provider ? provider.id : '', models: (provider && provider.models) || [], skipped: 'empty' }

  const apiKey = String(raw.apiKey || '').trim()
  const channelName = String(raw.name || '').trim()
  let record = provider
  let created = false
  if (provider) {
    if (channelName) provider.name = channelName
    if (apiKey) provider.api_key = apiKey
    if (hasExplicitProtocol) provider.protocol = targetProtocol
    provider.models = next
  } else {
    if (!apiKey) return { matched: false, created: false, providerId: '', models: [], skipped: 'no-key' }
    const sort = list.reduce((max, item) => Math.max(max, Number(item.sort || 0)), 0) + 10
    record = {
      id: providerIdFor(baseUrl, list),
      name: channelName || target,
      enabled: true,
      base_url: baseUrl,
      api_key: apiKey,
      protocol: targetProtocol,
      sort,
      source: 'local',
      models: next,
    }
    list.push(record)
    created = true
  }

  const tmp = `${PROVIDERS_PATH}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, PROVIDERS_PATH)
  invalidateProvidersCache()
  return {
    matched: true,
    created,
    providerId: record.id,
    models: record.models,
    skipped: '',
    ...(movedFromBaseUrl ? { movedFromBaseUrl } : {}),
  }
}

/**
 * 按 baseUrl 从 providers.json 删掉一条渠道（与 syncProviderChannel 同口径匹配：忽略大小写、
 * 尾斜杠与 /v1）。返回 { removed, providerId, name }；没匹配到就是 removed=false（幂等，重复删不报错）。
 *
 * 存在的意义：前端「渠道」列表是水合进本机的服务端 provider，只删本机那一份的话，
 * 下次登录 hydrateChannelsFromServer() 会照原样灌回来 —— 必须把服务端那条也删掉。
 */
function deleteProviderChannel(baseUrl, providerId) {
  const targetId = String(providerId || '').trim()
  const target = normalizeBaseUrl(String(baseUrl || '').trim())
  if (!targetId && !target) throw new Error('缺少要删除的渠道标识或接口地址')
  const list = readProvidersFile()
  if (!Array.isArray(list)) throw new Error('providers.json 结构异常')

  // 优先按 providerId 精准删除（支持同一 baseUrl 配多条分组渠道），未传 id 时才按 baseUrl 回退。
  let index = targetId ? list.findIndex((item) => item.id === targetId) : -1
  if (index < 0 && target) {
    index = list.findIndex((item) => normalizeBaseUrl(item.base_url) === target)
  }
  if (index < 0) return { removed: false, providerId: '', name: '' }

  const [removed] = list.splice(index, 1)
  const tmp = `${PROVIDERS_PATH}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, PROVIDERS_PATH)
  invalidateProvidersCache()
  return { removed: true, providerId: String(removed.id || ''), name: String(removed.name || '') }
}

/**
 * 管理员改模型显示名（2026-11-14「改名入口」）：写 providers.json 里该渠道该模型的 label。
 *
 * 安全边界（二把手拍板约束⑤）：
 *  - providerId 必须在**内存 providers 列表**里命中才允许写，绝不拿入参拼文件路径；
 *  - 写盘走 withProvidersWriteLock 串行 + tmp+rename 原子替换；
 *  - label trim 后 ≤60 字、禁止换行；**空串 = 删字段**（展示回退模型名，publicModelEntries :388 的既有规则）。
 *
 * 返回 { providerId, model, label, matched }；matched=false 表示渠道或模型不存在（幂等不报错）。
 */
async function setModelLabel(providerId, model, label) {
  const wantedProvider = String(providerId || '').trim()
  const wantedModel = String(model || '').trim()
  if (!wantedProvider || !wantedModel) throw new Error('缺少 providerId 或模型名')
  const normalized = String(label == null ? '' : label).replace(/\r?\n/g, ' ').trim().slice(0, 60)
  return withProvidersWriteLock(() => {
    // 内存命中校验：只允许改「现在真实存在」的渠道与模型。
    const live = loadProviders().find((p) => String(p.id || '') === wantedProvider)
    if (!live) return { providerId: wantedProvider, model: wantedModel, label: normalized, matched: false }
    if (!(live.models || []).some((m) => String(m.model || '') === wantedModel)) {
      return { providerId: wantedProvider, model: wantedModel, label: normalized, matched: false }
    }
    const list = readProvidersFile()
    if (!Array.isArray(list)) throw new Error('providers.json 结构异常')
    const provider = list.find((item) => String(item.id || '') === wantedProvider)
    if (!provider) return { providerId: wantedProvider, model: wantedModel, label: normalized, matched: false }
    const target = (provider.models || []).find((m) => String(m.model || '') === wantedModel)
    if (!target) return { providerId: wantedProvider, model: wantedModel, label: normalized, matched: false }
    if (normalized) target.label = normalized
    else delete target.label
    const tmp = `${PROVIDERS_PATH}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, PROVIDERS_PATH)
    invalidateProvidersCache()
    return { providerId: wantedProvider, model: wantedModel, label: normalized, matched: true }
  })
}

function clampSpecInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

/** 清洗管理员提交的 videoSpec，防脏数据/过长文本写入 providers.json；空/null 表示清空恢复内置默认。 */
function sanitizeVideoSpec(raw) {
  if (raw == null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('videoSpec 必须是对象或 null')
  const hint = typeof raw.hint === 'string' ? raw.hint.replace(/\r?\n/g, ' ').trim().slice(0, 120) : ''
  const description = typeof raw.description === 'string' ? raw.description.replace(/\r\n/g, '\n').trim().slice(0, 600) : ''
  if (raw.metaOnly === true) {
    if (!hint && !description) return null
    return {
      metaOnly: true,
      ...(hint ? { hint } : {}),
      ...(description ? { description } : {}),
    }
  }
  const rawRatios = Array.isArray(raw.ratios) ? raw.ratios : []
  const ratios = Array.from(new Set(
    rawRatios
      .map((item) => String(item || '').trim().toLowerCase())
      .filter((item) => item === 'auto' || item === 'adaptive' || /^\d{1,2}:\d{1,2}$/.test(item))
  ))
  const safeRatios = ratios.length ? ratios : ['16:9', '9:16', '1:1']

  let resolutions = null
  if (Array.isArray(raw.resolutions)) {
    const cleaned = Array.from(new Set(
      raw.resolutions
        .map((item) => String(item || '').trim())
        .filter((item) => /^(\d{3,4}p|[24]k)$/i.test(item))
    ))
    resolutions = cleaned.length ? cleaned : null
  }

  let defaultResolution
  if (resolutions && resolutions.length) {
    const candidate = String(raw.defaultResolution || '').trim()
    defaultResolution = resolutions.find((r) => r.toLowerCase() === candidate.toLowerCase()) || resolutions[0]
  }

  const rawDur = (raw.duration && typeof raw.duration === 'object') ? raw.duration : {}
  let duration
  if (rawDur.mode === 'enum' && Array.isArray(rawDur.options)) {
    const options = []
    for (const opt of rawDur.options) {
      if (String(opt).trim().toLowerCase() === 'auto' || Number(opt) === -1) {
        if (!options.includes('auto')) options.push('auto')
      } else {
        const sec = clampSpecInt(opt, 1, 120, 0)
        if (sec > 0 && !options.includes(sec)) options.push(sec)
      }
    }
    const safeOptions = options.length ? options : [5, 10, 15]
    const defVal = (rawDur.default === 'auto' && safeOptions.includes('auto'))
      ? 'auto'
      : (safeOptions.includes(Number(rawDur.default)) ? Number(rawDur.default) : safeOptions[0])
    duration = { mode: 'enum', options: safeOptions, default: defVal }
  } else {
    const min = clampSpecInt(rawDur.min, 1, 120, 4)
    const max = Math.max(min, clampSpecInt(rawDur.max, min, 120, Math.max(min, 15)))
    const def = clampSpecInt(rawDur.default, min, max, min)
    duration = { mode: 'range', min, max, default: def }
  }

  const out = {
    ratios: safeRatios,
    resolutions,
    ...(defaultResolution ? { defaultResolution } : {}),
    duration,
  }
  if (raw.refs && typeof raw.refs === 'object') {
    const refs = {}
    if (raw.refs.maxImages != null) refs.maxImages = clampSpecInt(raw.refs.maxImages, 0, 100, 10)
    if (raw.refs.maxVideos != null) refs.maxVideos = clampSpecInt(raw.refs.maxVideos, 0, 50, 0)
    if (raw.refs.maxAudios != null) refs.maxAudios = clampSpecInt(raw.refs.maxAudios, 0, 50, 0)
    if (raw.refs.maxTotalVisual != null) refs.maxTotalVisual = clampSpecInt(raw.refs.maxTotalVisual, 0, 200, 0)
    if (raw.refs.videoMaxTotalSeconds != null) refs.videoMaxTotalSeconds = clampSpecInt(raw.refs.videoMaxTotalSeconds, 0, 3600, 0)
    if (raw.refs.audioDuration && typeof raw.refs.audioDuration === 'object') {
      const ad = raw.refs.audioDuration
      const outAd = {}
      if (ad.min != null) outAd.min = clampSpecInt(ad.min, 0, 3600, 0)
      if (ad.max != null) outAd.max = clampSpecInt(ad.max, 0, 3600, 0)
      if (outAd.min != null && outAd.max != null) outAd.max = Math.max(outAd.min, outAd.max)
      if (ad.maxTotal != null) outAd.maxTotal = clampSpecInt(ad.maxTotal, 0, 3600, 0)
      if (Object.keys(outAd).length) refs.audioDuration = outAd
    }
    if (raw.refs.refModeSwitch != null) refs.refModeSwitch = Boolean(raw.refs.refModeSwitch)
    if (raw.refs.defaultRefMode === 'ref' || raw.refs.defaultRefMode === 'fl') refs.defaultRefMode = raw.refs.defaultRefMode
    if (raw.refs.framesExclusive != null) refs.framesExclusive = Boolean(raw.refs.framesExclusive)
    if (raw.refs.firstLastOnly != null) refs.firstLastOnly = Boolean(raw.refs.firstLastOnly)
    if (raw.refs.requiresMedia != null) refs.requiresMedia = Boolean(raw.refs.requiresMedia)
    if (Object.keys(refs).length) out.refs = refs
  }
  if (raw.advanced && typeof raw.advanced === 'object') {
    const adv = {}
    if (raw.advanced.seed != null) adv.seed = Boolean(raw.advanced.seed)
    if (raw.advanced.martialArts != null) adv.martialArts = Boolean(raw.advanced.martialArts)
    if (raw.advanced.motionSpeed && typeof raw.advanced.motionSpeed === 'object') {
      const ms = raw.advanced.motionSpeed
      const minRaw = Number(ms.min)
      const maxRaw = Number(ms.max)
      const stepRaw = Number(ms.step)
      const min = Number.isFinite(minRaw) ? Math.max(-8, Math.min(8, minRaw)) : -8
      const max = Number.isFinite(maxRaw) ? Math.max(min, Math.min(8, maxRaw)) : Math.max(min, 8)
      const step = Number.isFinite(stepRaw) && stepRaw > 0 ? Math.max(0.1, Math.min(2, stepRaw)) : 0.5
      adv.motionSpeed = { min, max, step }
    }
    if (Object.keys(adv).length) out.advanced = adv
  }
  if (raw.generateAudio && typeof raw.generateAudio === 'object' && raw.generateAudio.enabled) {
    out.generateAudio = { enabled: true, default: raw.generateAudio.default !== false }
  }
  if (hint) out.hint = hint
  if (description) out.description = description
  return out
}

/** 管理员配置视频模型参数规格：写 providers.json 中该渠道该模型的 videoSpec；null = 删字段恢复内置默认。 */
async function setModelVideoSpec(providerId, model, videoSpec) {
  const wantedProvider = String(providerId || '').trim()
  const wantedModel = String(model || '').trim()
  if (!wantedProvider || !wantedModel) throw new Error('缺少 providerId 或模型名')
  const normalized = sanitizeVideoSpec(videoSpec)
  return withProvidersWriteLock(() => {
    const live = loadProviders().find((p) => String(p.id || '') === wantedProvider)
    if (!live) return { providerId: wantedProvider, model: wantedModel, videoSpec: normalized, matched: false }
    if (!(live.models || []).some((m) => String(m.model || '') === wantedModel)) {
      return { providerId: wantedProvider, model: wantedModel, videoSpec: normalized, matched: false }
    }
    const list = readProvidersFile()
    if (!Array.isArray(list)) throw new Error('providers.json 结构异常')
    const provider = list.find((item) => String(item.id || '') === wantedProvider)
    if (!provider) return { providerId: wantedProvider, model: wantedModel, videoSpec: normalized, matched: false }
    const target = (provider.models || []).find((m) => String(m.model || '') === wantedModel)
    if (!target) return { providerId: wantedProvider, model: wantedModel, videoSpec: normalized, matched: false }
    if (normalized) target.videoSpec = normalized
    else delete target.videoSpec
    const tmp = `${PROVIDERS_PATH}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, PROVIDERS_PATH)
    invalidateProvidersCache()
    return { providerId: wantedProvider, model: wantedModel, videoSpec: normalized, matched: true }
  })
}

const VALID_IMAGE_RESOLUTIONS = new Set(['auto', '512', '1k', '2k', '4k', '8k'])
const VALID_IMAGE_QUALITIES = new Set(['auto', 'low', 'medium', 'high', 'standard', 'hd'])
const DEFAULT_IMAGE_RATIOS = ['1:1', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9', 'auto']

/** 清洗管理员提交的 imageSpec，防脏数据/过长文本写入 providers.json；空/null 表示清空恢复内置默认。 */
function sanitizeImageSpec(raw) {
  if (raw == null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('imageSpec 必须是对象或 null')
  const hint = typeof raw.hint === 'string' ? raw.hint.replace(/\r?\n/g, ' ').trim().slice(0, 120) : ''
  const description = typeof raw.description === 'string' ? raw.description.replace(/\r\n/g, '\n').trim().slice(0, 600) : ''
  if (raw.metaOnly === true) {
    if (!hint && !description) return null
    return {
      metaOnly: true,
      ...(hint ? { hint } : {}),
      ...(description ? { description } : {}),
    }
  }
  const rawRatios = Array.isArray(raw.ratios) ? raw.ratios : []
  const ratios = Array.from(new Set(
    rawRatios
      .map((item) => String(item || '').trim().toLowerCase())
      .filter((item) => item === 'auto' || /^\d{1,2}:\d{1,2}$/.test(item))
  ))
  const safeRatios = ratios.length ? ratios : [...DEFAULT_IMAGE_RATIOS]

  let resolutions = null
  if (Array.isArray(raw.resolutions)) {
    const cleaned = Array.from(new Set(
      raw.resolutions
        .map((item) => String(item || '').trim().toLowerCase())
        .filter((item) => VALID_IMAGE_RESOLUTIONS.has(item))
    ))
    resolutions = cleaned.length ? cleaned : null
  }
  let defaultResolution
  if (resolutions && resolutions.length) {
    const candidate = String(raw.defaultResolution || '').trim().toLowerCase()
    defaultResolution = resolutions.find((r) => r === candidate) || resolutions[0]
  }

  let qualities = null
  if (Array.isArray(raw.qualities)) {
    const cleaned = Array.from(new Set(
      raw.qualities
        .map((item) => String(item || '').trim().toLowerCase())
        .filter((item) => VALID_IMAGE_QUALITIES.has(item))
    ))
    qualities = cleaned.length ? cleaned : null
  }
  let defaultQuality
  if (qualities && qualities.length) {
    const candidate = String(raw.defaultQuality || '').trim().toLowerCase()
    defaultQuality = qualities.find((q) => q === candidate) || qualities[0]
  }

  const out = {
    ratios: safeRatios,
    allowCustomSize: raw.allowCustomSize !== false,
    resolutions,
    ...(defaultResolution ? { defaultResolution } : {}),
    qualities,
    ...(defaultQuality ? { defaultQuality } : {}),
    maxCount: clampSpecInt(raw.maxCount, 1, 16, 8),
    transparentBackground: Boolean(raw.transparentBackground),
  }
  if (hint) out.hint = hint
  if (description) out.description = description
  return out
}

/** 管理员配置生图模型参数规格：写 providers.json 中该渠道该模型的 imageSpec；null = 删字段恢复内置默认。 */
async function setModelImageSpec(providerId, model, imageSpec) {
  const wantedProvider = String(providerId || '').trim()
  const wantedModel = String(model || '').trim()
  if (!wantedProvider || !wantedModel) throw new Error('缺少 providerId 或模型名')
  const normalized = sanitizeImageSpec(imageSpec)
  return withProvidersWriteLock(() => {
    const live = loadProviders().find((p) => String(p.id || '') === wantedProvider)
    if (!live) return { providerId: wantedProvider, model: wantedModel, imageSpec: normalized, matched: false }
    if (!(live.models || []).some((m) => String(m.model || '') === wantedModel)) {
      return { providerId: wantedProvider, model: wantedModel, imageSpec: normalized, matched: false }
    }
    const list = readProvidersFile()
    if (!Array.isArray(list)) throw new Error('providers.json 结构异常')
    const provider = list.find((item) => String(item.id || '') === wantedProvider)
    if (!provider) return { providerId: wantedProvider, model: wantedModel, imageSpec: normalized, matched: false }
    const target = (provider.models || []).find((m) => String(m.model || '') === wantedModel)
    if (!target) return { providerId: wantedProvider, model: wantedModel, imageSpec: normalized, matched: false }
    if (normalized) target.imageSpec = normalized
    else delete target.imageSpec
    const tmp = `${PROVIDERS_PATH}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, PROVIDERS_PATH)
    invalidateProvidersCache()
    return { providerId: wantedProvider, model: wantedModel, imageSpec: normalized, matched: true }
  })
}

module.exports = {
  PROVIDERS_PATH,
  listProviders,
  getProvider,
  revealProvider,
  allProviders,
  firstUsableProvider,
  ensureCatalogFresh,
  preheatCatalog,
  syncProviderChannel,
  deleteProviderChannel,
  aliasIdFor,
  setModelLabel,
  setModelVideoSpec,
  setModelImageSpec,
}
