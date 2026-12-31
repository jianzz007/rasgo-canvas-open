'use strict'
// 个人模型渠道：管理员/普通用户都可以给自己配「只影响本人」的渠道，跟账号走、不进全局
// providers.json（2026-10-26 拍板：B 方案 —— 个人渠道进网关轨，per-user providers）。
//
// 存储复用 user_data 的 'user-channels' 域（前端 PUT /api/user-data/user-channels 整份写入，
// 条目形态与 data/providers.json 对齐，本模块负责规范化后交给 aiGateway 消费）。
// 这是对 userData.js「服务端不理解域内部结构」边界的一处**有意例外**：网关转发必须读它。
//
// 设计约束（与拍板一致，改动前先对齐）：
//   - **先全局后个人**：resolveRef 在全局命中时短路，不读这里 → 没配个人渠道的用户
//     零 DB 开销、解析行为与之前逐字节一致；
//   - **渠道名与全局重名的个人渠道整个跳过**（personalEntries）：条目值是
//     「模型名（渠道名）」，ref 解析全局优先，重名条目会静默落到全局渠道 —— 前端保存时
//     也校验重名，这里是服务端硬防线；
//   - 协议只认 openai-compat（网关轨只实现了这条协议的转发；小浣熊/gemini 形态不支持）；
//   - 管理员的 hiddenGatewayModels / hiddenDirect 管不到个人条目（拍板：暂不管控）；
//   - 个人条目 gatewayOnly 恒 false —— 它本来就没有直连条目（不进 config.channels），
//     而 ratio 尺寸格式网关轨没实现，直接不认。
//
// ⚠️ 本文件上半部分是**纯函数区**（零 require），userChannels.test.js 直接打它；
// db 依赖（userData → ccsDb → SQLite）在 personalProviders 里**懒加载** —— 既要避免
// 「跑个单测把生产库锁住/打开」（开发机 3230 正在运行时 better-sqlite3 会 database is locked），
// 也让 require 本模块不再有建表副作用。

/** 读缓存 TTL：网关是热路径，但保存后必须立即生效 —— 写路径经 index.js 的 PUT 钩子主动失效。 */
const CACHE_TTL_MS = 15 * 1000
const cache = new Map() // userId → { providers, at }

/**
 * 把前端存的数组规范化成 provider 形态（纯函数，不碰 db）。
 * 非法条目（缺名/非 http(s)/缺 key/无模型/非 openai-compat/显式停用）静默丢弃 —— 服务端
 * 是 dumb storage 的最后一道防线，不能信任前端已校验。
 */
function normalizePersonalProviders(raw) {
  if (!Array.isArray(raw)) return []
  const list = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    if (item.enabled === false) continue
    const name = String(item.name || '').trim()
    const baseUrl = String(item.base_url || '').trim()
    const apiKey = String(item.api_key || '').trim()
    if (!name || !/^https?:\/\//i.test(baseUrl) || !apiKey) continue
    if (String(item.protocol || 'openai-compat').toLowerCase() !== 'openai-compat') continue
    const models = []
    for (const m of Array.isArray(item.models) ? item.models : []) {
      const model = String((m && m.model) || '').trim()
      if (!model) continue
      models.push({ model, caps: Array.isArray(m && m.caps) ? m.caps.map((c) => String(c)) : [] })
    }
    if (!models.length) continue
    list.push({
      id: String(item.id || '').trim() || `uc-${name}`,
      name,
      base_url: baseUrl,
      api_key: apiKey,
      protocol: 'openai-compat',
      models,
    })
  }
  return list
}

/**
 * 拼个人「模型 × 渠道」条目（纯函数），形态与 aiGateway.publicModelEntries 一致，
 * 额外带 personal: true 供前端区分展示。与全局渠道重名的个人渠道整个跳过（见文件头）。
 */
function personalEntries(providers, globalChannelNames) {
  const globalNames = new Set((globalChannelNames || []).map((s) => String(s || '').trim().toLowerCase()))
  const list = []
  for (const p of providers) {
    if (globalNames.has(p.name.toLowerCase())) continue
    for (const m of p.models) {
      list.push({
        name: m.model,
        caps: m.caps,
        channel: p.name,
        providerId: p.id,
        baseUrl: p.base_url,
        gatewayOnly: false,
        personal: true,
      })
    }
  }
  return list
}

/** 按渠道名（优先）或渠道 id 在个人渠道里找（纯函数）；找不到返回 null。 */
function matchPersonalProvider(providers, ref) {
  if (!ref) return null
  const cleaned = String(ref).replace(/^内置网关\s*[·:：]\s*/, '').trim()
  const lower = cleaned.toLowerCase()
  return (
    providers.find((p) => String(p.name || '').toLowerCase() === lower)
    || providers.find((p) => String(p.id || '').toLowerCase() === lower)
    || null
  )
}

/**
 * 解析顺序（纯函数，个人渠道的**唯一**语义所在）：全局命中 → 全局；全局没有且给了个人清单 → 个人。
 * aiGateway.providerByRef 调它 —— 全局命中时 personalProviders 根本不会被求值（短路），
 * 这就是「没配个人渠道的用户零开销」的机制保证。
 */
function resolveRef(globalProvider, providers, ref) {
  if (globalProvider) return globalProvider
  if (!ref) return null
  return matchPersonalProvider(providers, ref)
}

/** 读某用户的个人渠道（带短缓存）。userId 缺失（服务 token 等）返回 []；读失败也返回 []，不让生成链路因这里崩。 */
function personalProviders(userId) {
  const key = String(userId || '')
  if (!key) return []
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.providers
  let providers = []
  try {
    // 懒加载：见文件头 —— require 本模块不得连带打开 SQLite（测试环境/模块加载序都依赖这一点）。
    const { readUserData } = require('./userData')
    const snapshot = readUserData(key, 'user-channels')
    if (snapshot && Array.isArray(snapshot.data)) providers = normalizePersonalProviders(snapshot.data)
  } catch (e) {
    console.warn(`[userChannels] 读 ${key} 的个人渠道失败（按无个人渠道处理）：${e && e.message}`)
  }
  cache.set(key, { providers, at: Date.now() })
  return providers
}

/** 保存后立即失效（index.js 的 PUT /api/user-data/user-channels 钩子调），否则 TTL 内仍按旧渠道解析。 */
function invalidatePersonalProviders(userId) {
  cache.delete(String(userId || ''))
}

module.exports = {
  normalizePersonalProviders,
  personalEntries,
  matchPersonalProvider,
  resolveRef,
  personalProviders,
  invalidatePersonalProviders,
}
