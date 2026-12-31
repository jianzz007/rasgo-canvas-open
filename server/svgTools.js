'use strict'
// 原生 Gemini Nano Banana 3 工具路由：
//   - GET  /api/v1/tools/capabilities       查询当前用户可用的原生 SVG 分层 / 单次多图拆层通道
//   - POST /api/v1/tools/svg-layering       原生 task=SVG_LAYERING 生成可编辑分层 SVG（并清洗落库）
//   - POST /api/v1/tools/svg-save           二次编辑后的 SVG 安全清洗并持久化为画布资产
//   - POST /api/v1/tools/layer-split-multi  智能分层对官方原生 gemini-nano-banana-3 的单次多图快路径
const express = require('express')
let sharp = null
try { sharp = require('sharp') } catch { sharp = null }

const { startHeartbeat, sendJson } = require('./httpHeartbeat')
const { fetchToBuffer } = require('./generate')
const {
  isGeminiProvider,
  isNanoBanana3Model,
  geminiSvgLayering,
  geminiMultiLayerSplit,
} = require('./geminiGen')
const { sanitizeSvg, inspectSvgDocument } = require('./svgDom')
const {
  imageProviders,
  providersForModel,
  withImageCharge,
  providerPriceRefs,
  gatewayAssetsFolder,
  splitModelRef,
} = require('./aiGateway')
const modelAccess = require('./modelAccess')
const engineCatalog = require('./engineCatalog')
const fsStore = require('./fsStore')

const router = express.Router()
const jsonBody = express.json({ limit: '45mb' })

function str(value) {
  return typeof value === 'string' ? value : String(value || '')
}

function sendError(res, error, fallbackStatus = 502) {
  const status = Number((error && error.status) || fallbackStatus) || 502
  const message = typeof error === 'string' ? error : str((error && error.message) || error || '请求失败')
  if (res.headersSent) {
    res.end(JSON.stringify({ ok: false, error: message }))
    return
  }
  res.status(status).json({ ok: false, error: message })
}

function userCanUse(user, provider, model) {
  if (!provider || provider.personal || !provider.id) return true
  return modelAccess.canUserUseModel(user, provider.id, model)
}

function findNativeNanoBananaCandidates(user, requestedModel) {
  const userId = user && user.id
  const wanted = str(requestedModel).trim()
  if (wanted) {
    const list = providersForModel(wanted, 'image', userId)
      .filter((c) => isGeminiProvider(c.provider) && isNanoBanana3Model(c.model))
      .filter((c) => userCanUse(user, c.provider, c.model))
    if (list.length) return list
    // 若传入的是带前缀/别名但未匹配到的，只按裸模型名再检查是否为原生通道
    const { ref } = splitModelRef(wanted)
    if (ref) return []
  }
  const providers = [...imageProviders()].sort((a, b) => Number(a.sort || 0) - Number(b.sort || 0))
  const results = []
  for (const provider of providers) {
    if (!isGeminiProvider(provider)) continue
    for (const m of provider.models || []) {
      const caps = Array.isArray(m.caps) ? m.caps : []
      if (caps.length && !caps.includes('image')) continue
      if (!isNanoBanana3Model(m.model)) continue
      if (!userCanUse(user, provider, m.model)) continue
      results.push({ provider, model: m.model })
    }
  }
  return results
}


/**
 * SVG 分层专用候选：在原生 Gemini nano-banana-3 通道基础上再过滤
 * 渠道级 svgLayering 能力开关（provider.svgLayering === false 的渠道
 * 上游不支持 SVG_LAYERING task，调用必报 400「请求参数不合法」，
 * 2026-12-19 对坤肉(ikun)上游实测确认）。
 */
function findSvgLayeringCandidates(user, requestedModel) {
  const wanted = str(requestedModel).trim()
  const filtered = findNativeNanoBananaCandidates(user, requestedModel).filter(
    (c) => c.provider.svgLayering !== false,
  )
  // 显式指定了渠道（带（渠道名）后缀）时，若该渠道被能力开关剔除，直接返回空，
  // 由端点报明确错误，而不是静默回落到别的可用渠道（2026-12-19 实测）。
  if (wanted) {
    const { ref } = splitModelRef(wanted)
    if (ref && !filtered.some((c) => (c.provider.name || c.provider.id) === ref)) return []
  }
  return filtered
}
function publicChannelInfo(user, provider, model) {
  const isAdmin = modelAccess.isAdminUser(user)
  const aliasId = engineCatalog.aliasIdFor(provider)
  const modelMeta = (provider.models || []).find((m) => m.model === model)
  return {
    id: isAdmin ? provider.id : aliasId,
    name: isAdmin ? (provider.name || provider.id) : aliasId,
    aliasId,
    model,
    label: (modelMeta && modelMeta.label) || model,
  }
}

/** 读取输入图：支持 data URL、本站 /api/fs/raw/<id>（直读磁盘并校验权限）以及 http(s) URL。 */
async function resolveInputImage(rawInput, user) {
  const raw = str(rawInput).trim()
  if (!raw) return null
  const dataMatch = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i)
  if (dataMatch) {
    return {
      mime: dataMatch[1].toLowerCase(),
      buffer: Buffer.from(dataMatch[2].replace(/\s+/g, ''), 'base64'),
    }
  }
  const localMatch = raw.match(/(?:^|https?:\/\/[^/]+)\/api\/fs\/raw\/([a-z0-9_-]+)/i)
  if (localMatch) {
    const nodeId = localMatch[1]
    const node = fsStore.getNode(nodeId)
    if (!node || node.type !== 'file') {
      const err = new Error('找不到原图文件')
      err.status = 404
      throw err
    }
    if (!fsStore.canReadNode(nodeId, user)) {
      const err = new Error('没有权限访问该原图文件')
      err.status = 403
      throw err
    }
    const buffer = fsStore.readBlob(nodeId)
    if (!buffer) {
      const err = new Error('原图文件内容缺失')
      err.status = 404
      throw err
    }
    return { mime: node.mime || 'image/png', buffer }
  }
  if (/^https?:\/\//i.test(raw)) {
    const buffer = await fetchToBuffer(raw)
    return { mime: 'image/png', buffer }
  }
  const err = new Error('不支持的图片地址格式')
  err.status = 400
  throw err
}

function saveSvgAsset(user, svgText, baseName) {
  const safeName = str(baseName || 'layered').replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 60) || 'layered'
  const fileName = safeName.toLowerCase().endsWith('.svg') ? safeName : `${safeName}.svg`
  const buffer = Buffer.from(svgText, 'utf8')
  const node = fsStore.createNode({
    name: fileName,
    type: 'file',
    parentId: gatewayAssetsFolder(user),
    mime: 'image/svg+xml',
    size: buffer.length,
    ownerId: user.id,
  })
  fsStore.saveBlob(node.id, buffer)
  return {
    svgStorageKey: node.id,
    svgUrl: `/api/fs/raw/${node.id}`,
    svgBytes: buffer.length,
  }
}

async function savePngAsset(user, buffer, mime, baseName) {
  const safeMime = /^image\/(png|jpeg|jpg|webp)$/i.test(str(mime)) ? str(mime).toLowerCase() : 'image/png'
  const ext = safeMime.includes('jpeg') || safeMime.includes('jpg') ? '.jpg' : safeMime.includes('webp') ? '.webp' : '.png'
  const safeName = str(baseName || 'layer').replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 60) || 'layer'
  const fileName = safeName.toLowerCase().endsWith(ext) ? safeName : `${safeName}${ext}`
  let width = 0
  let height = 0
  if (sharp) {
    try {
      const meta = await sharp(buffer).metadata()
      width = Number(meta.width) || 0
      height = Number(meta.height) || 0
    } catch { /* 非关键元信息失败不阻断 */ }
  }
  const node = fsStore.createNode({
    name: fileName,
    type: 'file',
    parentId: gatewayAssetsFolder(user),
    mime: safeMime,
    size: buffer.length,
    ownerId: user.id,
  })
  fsStore.saveBlob(node.id, buffer)
  return {
    serverNodeId: node.id,
    serverUrl: `/api/fs/raw/${node.id}`,
    width,
    height,
    bytes: buffer.length,
    mimeType: safeMime,
  }
}

function buildMultiLayerPrompt(layers, targetCount) {
  const lines = [
    `Decompose the main input image into exactly ${targetCount} separate, pixel-aligned full-canvas RGBA PNG layers ordered from back to front:`,
  ]
  for (let i = 0; i < targetCount; i += 1) {
    const layer = Array.isArray(layers) ? layers[i] : null
    const name = str((layer && layer.name) || (i === 0 ? 'Background' : `Layer ${i + 1}`)).trim()
    const elems = layer && Array.isArray(layer.elements)
      ? layer.elements.map((e) => str(e).trim()).filter(Boolean).join(', ')
      : ''
    const note = str(layer && layer.description).trim()
    const detail = [elems, note].filter(Boolean).join('; ')
    if (i === 0) {
      lines.push(`1) Background plate (${name}): complete clean background${detail ? ` containing: ${detail}` : ''}, with all foreground subjects removed and seamlessly inpainted.`)
    } else {
      lines.push(`${i + 1}) Foreground layer (${name}):${detail ? ` isolate ONLY ${detail}` : ` isolate the distinct "${name}" elements`} on a fully transparent RGBA background (alpha=0) at exact original pixel position, scale, and framing.`)
    }
  }
  lines.push(
    'CRITICAL ALIGNMENT: Every layer MUST share the exact same canvas size, perspective, framing, scale, and lighting as the input image so stacking them reproduces the original image. Do NOT recenter, rescale, or crop.',
    'Output each layer as a separate full-canvas PNG image part in strict back-to-front order (Background first, then foreground layers). Also list a short numbered name for each layer in plain text.',
  )
  return lines.join('\n')
}

// ── 能力探测：前端据此决定是否启用「SVG 分层」及「智能分层」单次多图快路径 ──
router.get('/api/v1/tools/capabilities', (req, res) => {
  try {
    const user = req.auth && req.auth.user
    const candidates = findSvgLayeringCandidates(user, '')
    const channels = candidates.map((c) => publicChannelInfo(user, c.provider, c.model))
    res.json({
      ok: true,
      svgLayering: { available: channels.length > 0, channels },
      multiLayerSplit: { available: channels.length > 0, channels },
    })
  } catch (e) {
    sendError(res, e, 500)
  }
})

const ALLOWED_SVG_RESOLUTIONS = new Set(['1K', '2K', '4K', '8K'])

function normalizeSvgResolution(raw) {
  const upper = str(raw || '1K').trim().toUpperCase()
  return ALLOWED_SVG_RESOLUTIONS.has(upper) ? upper : '1K'
}

// ── 原生 SVG 分层生成：POST /api/v1/tools/svg-layering ──
router.post('/api/v1/tools/svg-layering', jsonBody, async (req, res) => {
  const user = req.auth && req.auth.user
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const candidates = findSvgLayeringCandidates(user, body.model)
  if (!candidates.length) {
    return sendError(res, { status: 400, message: '未找到支持原生 SVG 分层的 Gemini Nano Banana 3 通道' })
  }
  const { provider, model } = candidates[0]
  const stopHeartbeat = startHeartbeat(res)
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  try {
    const input = body.image ? await resolveInputImage(body.image, user) : null
    if (!input && !str(body.prompt).trim()) {
      stopHeartbeat()
      return sendError(res, { status: 400, message: '请提供原图或生成提示词' })
    }
    const resolution = normalizeSvgResolution(body.resolution)
    const size = str(body.size || 'auto').trim()
    const statModel = `${model}（${provider.name || provider.id}）`
    const channelRefs = providerPriceRefs(provider)
    const result = await withImageCharge(
      user,
      model,
      resolution,
      { reason: 'svg-layering', quantity: 1, statModel, channelRefs },
      async () => {
        return geminiSvgLayering(
          provider,
          model,
          {
            prompt: str(body.prompt).trim(),
            size,
            resolution,
            signal: controller.signal,
          },
          input ? [input] : [],
        )
      },
    )
    const sanitizedSvg = sanitizeSvg(result.svgText)
    const meta = inspectSvgDocument(sanitizedSvg)
    const persisted = saveSvgAsset(user, sanitizedSvg, body.name || 'svg-layered')
    const previewDataUrl = result.previewImage && result.previewImage.type === 'b64'
      ? `data:${result.previewImage.mime || 'image/png'};base64,${result.previewImage.value}`
      : null
    stopHeartbeat()
    sendJson(res, stopHeartbeat, {
      ok: true,
      ...persisted,
      previewDataUrl,
      meta,
      textNote: result.textNote || '',
      model,
      providerName: modelAccess.isAdminUser(user) ? (provider.name || provider.id) : engineCatalog.aliasIdFor(provider),
    })
  } catch (e) {
    stopHeartbeat()
    sendError(res, e)
  }
})

// ── 二次编辑后保存 SVG：POST /api/v1/tools/svg-save ──
router.post('/api/v1/tools/svg-save', jsonBody, (req, res) => {
  try {
    const user = req.auth && req.auth.user
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const rawSvg = str(body.svgText)
    if (!rawSvg.trim()) return sendError(res, { status: 400, message: 'SVG 内容不能为空' })
    const sanitizedSvg = sanitizeSvg(rawSvg)
    const meta = inspectSvgDocument(sanitizedSvg)
    const persisted = saveSvgAsset(user, sanitizedSvg, body.name || 'svg-edited')
    res.json({ ok: true, ...persisted, meta })
  } catch (e) {
    sendError(res, e, 400)
  }
})

// ── 智能分层单次多图快路径：POST /api/v1/tools/layer-split-multi ──
router.post('/api/v1/tools/layer-split-multi', jsonBody, async (req, res) => {
  const user = req.auth && req.auth.user
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const requestedModel = str(body.model).trim()
  const matched = requestedModel
    ? providersForModel(requestedModel, 'image', user && user.id)
    : findNativeNanoBananaCandidates(user, '')
  const first = matched[0]
  if (!first || !isGeminiProvider(first.provider) || !isNanoBanana3Model(first.model) || !userCanUse(user, first.provider, first.model)) {
    // 返回 fallback:true，前端无感回落现有逐层生成逻辑
    return res.json({ ok: false, fallback: true, error: '当前模型不支持原生单次多图拆层' })
  }
  const count = Math.max(2, Math.min(6, Math.round(Number(body.count) || 3)))
  const stopHeartbeat = startHeartbeat(res)
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  try {
    const input = await resolveInputImage(body.image, user)
    if (!input) {
      stopHeartbeat()
      return sendError(res, { status: 400, message: '缺少原图' })
    }
    const resolution = str(body.resolution || 'auto').trim()
    const size = str(body.size || 'auto').trim()
    // 「自动」时按尺寸推导与生成 imageSize 同档的计费档位（不传 resolution 时 upstream 按 size 长边分档）。
    const autoTier = (() => {
      const match = size.match(/^(\d+)\s*[x×]\s*(\d+)$/i)
      if (!match) return '1K'
      const edge = Math.max(Number(match[1]), Number(match[2]))
      if (edge <= 1536) return '1K'
      if (edge <= 3072) return '2K'
      if (edge <= 4096) return '4K'
      return '8K'
    })()
    const billingResolution = resolution === 'auto' ? autoTier : resolution
    const prompt = str(body.prompt).trim() || buildMultiLayerPrompt(body.layers, count)
    const statModel = `${first.model}（${first.provider.name || first.provider.id}）`
    const channelRefs = providerPriceRefs(first.provider)
    const result = await withImageCharge(
      user,
      first.model,
      billingResolution,
      { reason: 'layer-split-multi', quantity: count, statModel, channelRefs },
      async () => {
        return geminiMultiLayerSplit(
          first.provider,
          first.model,
          {
            prompt,
            size,
            resolution: resolution === 'auto' ? undefined : resolution,
            timeoutMs: 900_000,
            signal: controller.signal,
          },
          [input],
        )
      },
    )
    const wantPersist = Boolean(body.persist)
    const data = []
    for (let i = 0; i < result.images.length; i += 1) {
      const img = result.images[i]
      const mime = img.mime || 'image/png'
      const buffer = img.type === 'b64' ? Buffer.from(img.value, 'base64') : await fetchToBuffer(img.value)
      if (wantPersist) {
        const persisted = await savePngAsset(user, buffer, mime, `layer-${i + 1}`)
        data.push({ index: i + 1, serverPersisted: persisted })
      } else {
        data.push({
          index: i + 1,
          b64_json: buffer.toString('base64'),
          mime,
        })
      }
    }
    stopHeartbeat()
    sendJson(res, stopHeartbeat, {
      ok: true,
      requestedCount: count,
      returnedCount: data.length,
      textNote: result.textNote || '',
      data,
    })
  } catch (e) {
    stopHeartbeat()
    sendError(res, e)
  }
})

module.exports = { router, findNativeNanoBananaCandidates }
