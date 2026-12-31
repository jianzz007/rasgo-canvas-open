'use strict'
/**
 * 无副作用生成前预检（借鉴 OpenDirector generation.precheck）。
 * 不创建任务、不扣积分、不发上游请求，只返回事实性的可用性、阻断项、警告与积分估算。
 */
const engineCatalog = require('./engineCatalog')
const priceRules = require('./priceRules')
const gpuQueue = require('./gpuQueue')

function findModelEntry(modelName) {
  const target = String(modelName || '').trim()
  if (!target) return null
  const providers = typeof engineCatalog.loadProviders === 'function' ? engineCatalog.loadProviders() : []
  for (const p of providers || []) {
    if (!p || p.enabled === false) continue
    for (const m of p.models || []) {
      if (!m) continue
      const name = typeof m === 'string' ? m : m.id || m.name
      if (name === target) {
        return {
          provider: p,
          model: typeof m === 'string' ? { id: m, name: m } : m,
        }
      }
    }
  }
  return null
}

function precheckGeneration(input = {}, user = null) {
  const mode = ['image', 'video', 'audio'].includes(input.mode) ? input.mode : 'image'
  const model = String(input.model || '').trim()
  const prompt = String(input.prompt || '').trim()
  const resolution = input.resolution ? String(input.resolution).trim() : undefined
  const size = input.size ? String(input.size).trim() : undefined
  const quantity = Math.max(1, Math.floor(Number(input.n ?? input.count ?? 1) || 1))
  const seconds = input.seconds !== undefined ? Number(input.seconds) : undefined
  const refCount = Math.max(0, Math.floor(Number(input.refCount ?? (Array.isArray(input.references) ? input.references.length : 0)) || 0))
  const isAdmin = Boolean(user && user.role === 'admin')

  const blockers = []
  const warnings = []
  const uncheckedRequirements = []

  if (!prompt) blockers.push('缺少提示词 prompt')

  const isLocalQwen = /^(qwen-image-2\.1|qwen-image|qwen2\.1|qwen-image-edit-2\.1)$/i.test(model)
  const found = model && !isLocalQwen ? findModelEntry(model) : null

  if (!model) {
    warnings.push('未指定 model，提交时将使用默认模型')
  } else if (!isLocalQwen && !found) {
    warnings.push(`未在启用渠道中找到模型「${model}」（可能为用户自定义渠道或别名）`)
    uncheckedRequirements.push('custom_or_external_channel_availability')
  }

  let estimate = { points: null, unit: mode === 'video' ? 'video' : mode === 'audio' ? 'audio' : 'image', quantity }
  const limits = {}

  if (mode === 'image') {
    const spec = found && found.model ? found.model.imageSpec : null
    const maxCap = isAdmin ? 16 : 8
    const specMax = spec && Number(spec.maxCount) > 0 ? Math.min(maxCap, Number(spec.maxCount)) : isAdmin ? 16 : 4
    limits.maxCount = specMax
    if (quantity > specMax) blockers.push(`单次生图张数 ${quantity} 超出上限 ${specMax}`)
    if (spec && resolution && Array.isArray(spec.resolutions) && spec.resolutions.length && !spec.resolutions.includes(resolution)) {
      blockers.push(`分辨率 ${resolution} 不在模型允许列表（${spec.resolutions.join('/')}）内`)
    }
    if (isLocalQwen && refCount > 10) blockers.push(`本地参考图数量 ${refCount} 超出上限 10`)
    if (typeof priceRules.resolvePrice === 'function' && model) {
      const rule = priceRules.resolvePrice(model, resolution || '1K')
      if (rule && Number.isFinite(Number(rule.points))) {
        estimate.points = Number(rule.points) * quantity
        estimate.unitPoints = Number(rule.points)
      } else {
        uncheckedRequirements.push('pricing_rule')
      }
    }
  } else if (mode === 'video') {
    const spec = found && found.model ? found.model.videoSpec : null
    const durSec = Number.isFinite(seconds) && seconds > 0 ? seconds : (spec?.duration?.default ?? 5)
    limits.maxSeconds = isAdmin ? 60 : Math.min(30, spec?.duration?.max ?? 30)
    if (durSec > limits.maxSeconds) blockers.push(`视频时长 ${durSec}s 超出上限 ${limits.maxSeconds}s`)
    if (spec && resolution && Array.isArray(spec.resolutions) && spec.resolutions.length && !spec.resolutions.includes(resolution)) {
      blockers.push(`清晰度 ${resolution} 不在模型允许列表（${spec.resolutions.join('/')}）内`)
    }
    if (spec && size && Array.isArray(spec.ratios) && spec.ratios.length && !spec.ratios.includes(size)) {
      warnings.push(`画幅 ${size} 不在预设比例（${spec.ratios.join('/')}）内`)
    }
    if (typeof priceRules.resolveVideoPrice === 'function' && model) {
      const rule = priceRules.resolveVideoPrice(model, resolution || '720p', durSec)
      if (rule && Number.isFinite(Number(rule.points))) {
        estimate.points = Number(rule.points)
        estimate.seconds = durSec
      } else {
        uncheckedRequirements.push('pricing_rule')
      }
    }
  } else if (mode === 'audio') {
    const durSec = Number.isFinite(seconds) && seconds > 0 ? seconds : 10
    limits.maxSeconds = isAdmin ? 600 : 180
    if (durSec > limits.maxSeconds) blockers.push(`音频时长 ${durSec}s 超出上限 ${limits.maxSeconds}s`)
    if (typeof priceRules.resolveAudioPrice === 'function' && model) {
      const rule = priceRules.resolveAudioPrice(model)
      if (rule && Number.isFinite(Number(rule.points))) estimate.points = Number(rule.points)
      else uncheckedRequirements.push('pricing_rule')
    }
  }

  let queue = null
  if (isLocalQwen && typeof gpuQueue.getQueueStatus === 'function') {
    queue = gpuQueue.getQueueStatus()
  }

  return {
    ok: true,
    ready: blockers.length === 0,
    mode,
    model: model || null,
    blockers,
    warnings,
    estimate,
    limits,
    ...(queue ? { queue } : {}),
    uncheckedRequirements,
  }
}

module.exports = { precheckGeneration }
