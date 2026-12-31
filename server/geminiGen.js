'use strict'
// Google Gemini 原生 REST（v1beta/models/{model}:generateContent）生图适配层。
//
// 为什么不走 Google 的 OpenAI 兼容层：
//   · 官方 /v1beta/openai/images/generations 会静默忽略 resolution/quality/background 等参数；
//   · Nano Banana 3（gemini-nano-banana-3）的 1K/2K/4K/8K imageSize、原生透明背景
//     imageConfig.background="transparent"、全套宽高比均只在原生 generateContent 上完整支持。
//
// 本模块仅处理原生图像生成与编辑，不传 google_search 等 tools（默认关闭联网检索）。

const PROTOCOL = 'gemini'

// 内层兜底需晚于外层 12 分钟出站超时，避免先于外层报错。
const IMAGE_FETCH_TIMEOUT_MS = Math.max(60_000, Number(process.env.IMAGE_FETCH_TIMEOUT_MS || 780_000) || 780_000)

const GEMINI_SUPPORTED_RATIOS = [
  '1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9',
]

const GEMINI_IMAGE_SIZE_BY_QUALITY = {
  low: '1K',
  standard: '1K',
  medium: '2K',
  hd: '2K',
  high: '4K',
}

function str(value) {
  return typeof value === 'string' ? value : String(value || '')
}

function isGeminiProvider(provider) {
  return str(provider && provider.protocol).trim().toLowerCase() === PROTOCOL
}

function isNanoBanana3Model(model) {
  return str(model).toLowerCase().includes('nano-banana-3')
}

function supportsGeminiImageSize(model) {
  const value = str(model).toLowerCase()
  return (
    value.includes('nano-banana')
    || value.includes('gemini-3')
    || value.includes('3.1')
    || value.includes('3-pro')
  )
}

function geminiBaseUrl(provider) {
  const raw = str(provider && provider.base_url).trim().replace(/\/+$/, '') || 'https://generativelanguage.googleapis.com'
  const lower = raw.toLowerCase()
  if (lower.endsWith('/openai')) return raw.replace(/\/openai$/i, '')
  return lower.endsWith('/v1') || lower.endsWith('/v1beta') ? raw : `${raw}/v1beta`
}

function geminiOpenAIChatUrl(provider) {
  return `${geminiBaseUrl(provider)}/openai/chat/completions`
}

function geminiModelName(model) {
  return str(model).trim().replace(/^models\//, '')
}

function geminiEndpoint(provider, model, action = 'generateContent') {
  return `${geminiBaseUrl(provider)}/models/${encodeURIComponent(geminiModelName(model))}:${action}`
}

function geminiHeaders(provider) {
  return {
    'Content-Type': 'application/json',
    'x-goog-api-key': str(provider && provider.api_key).trim(),
  }
}

function parseRatioValue(value) {
  const parts = str(value).split(':')
  if (parts.length !== 2) return null
  const w = Number(parts[0])
  const h = Number(parts[1])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return { width: w, height: h }
}

function closestGeminiAspectRatio(value) {
  const match = str(value).trim().match(/^(\d+)\s*[x×]\s*(\d+)$/i)
  const ratio = match ? { width: Number(match[1]), height: Number(match[2]) } : parseRatioValue(value)
  if (!ratio || !ratio.width || !ratio.height) return undefined
  const target = ratio.width / ratio.height
  return GEMINI_SUPPORTED_RATIOS.reduce((best, item) => {
    const current = parseRatioValue(item)
    const bestRatio = parseRatioValue(best)
    if (!current || !bestRatio) return best
    return Math.abs(current.width / current.height - target) < Math.abs(bestRatio.width / bestRatio.height - target) ? item : best
  })
}

function resolveGeminiImageSize(model, { resolution, quality, size }) {
  if (!supportsGeminiImageSize(model)) return undefined
  const allow8k = isNanoBanana3Model(model)
  const res = str(resolution).trim().toLowerCase()
  if (res === '512') return '512'
  if (res === '1k') return '1K'
  if (res === '2k') return '2K'
  if (res === '4k') return '4K'
  if (res === '8k') return allow8k ? '8K' : '4K'

  const q = str(quality).trim().toLowerCase()
  if (q && GEMINI_IMAGE_SIZE_BY_QUALITY[q]) return GEMINI_IMAGE_SIZE_BY_QUALITY[q]

  const match = str(size).trim().match(/^(\d+)\s*[x×]\s*(\d+)$/i)
  if (!match) return undefined
  const edge = Math.max(Number(match[1]), Number(match[2]))
  if (edge <= 768) return '512'
  if (edge <= 1536) return '1K'
  if (edge <= 3072) return '2K'
  if (edge > 4096 && allow8k) return '8K'
  return '4K'
}

function buildGeminiImageConfig(model, { size, resolution, quality, background, task } = {}) {
  const sizeStr = str(size).trim()
  const aspectRatio = sizeStr && sizeStr.toLowerCase() !== 'auto' ? closestGeminiAspectRatio(sizeStr) : undefined
  const imageSize = resolveGeminiImageSize(model, { resolution, quality, size: sizeStr })
  const bg = str(background).trim().toLowerCase()
  const taskStr = str(task).trim().toUpperCase()
  const config = {
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(imageSize ? { imageSize } : {}),
    ...(bg === 'transparent' && isNanoBanana3Model(model) ? { background: 'transparent' } : {}),
    ...(taskStr === 'SVG_LAYERING' && isNanoBanana3Model(model) ? { task: 'SVG_LAYERING' } : {}),
  }
  return Object.keys(config).length ? config : undefined
}

function buildGeminiGenerationPayload(model, parts, options = {}) {
  const imageConfig = buildGeminiImageConfig(model, options)
  const taskStr = str(options.task).trim().toUpperCase()
  const modalities = Array.isArray(options.responseModalities) && options.responseModalities.length
    ? options.responseModalities
    : taskStr === 'SVG_LAYERING'
      ? ['TEXT', 'IMAGE']
      : ['IMAGE']
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: modalities,
      ...(imageConfig ? { imageConfig } : {}),
    },
  }
}

function normalizeImageMime(mime) {
  const raw = str(mime).trim().toLowerCase()
  if (raw === 'image/jpeg' || raw === 'image/jpg') return 'image/jpeg'
  if (raw === 'image/webp') return 'image/webp'
  return 'image/png'
}

function parseGeminiMediaPayload(payload) {
  if (payload && payload.error && payload.error.message) {
    const err = new Error(str(payload.error.message))
    err.status = Number(payload.error.code) || 502
    err.upstreamError = true
    throw err
  }
  const blockReason = payload && payload.promptFeedback && payload.promptFeedback.blockReason
  if (blockReason) {
    const err = new Error(`生成请求被模型安全策略拦截：${blockReason}`)
    err.status = 400
    throw err
  }
  const images = []
  const svgs = []
  const texts = []
  const cand = (payload && payload.candidates && payload.candidates[0]) || null
  for (const candidate of (payload && payload.candidates) || []) {
    const parts = (candidate && candidate.content && candidate.content.parts) || []
    for (const part of parts) {
      if (typeof part.text === 'string' && !part.thought && part.text.trim()) {
        texts.push(part.text)
      }
      const inlineData = part.inlineData || (part.inline_data ? { mimeType: part.inline_data.mimeType || part.inline_data.mime_type, data: part.inline_data.data } : null)
      if (inlineData && inlineData.data) {
        const mimeType = str(inlineData.mimeType || 'image/png').trim().toLowerCase()
        if (mimeType === 'image/svg+xml') {
          const buffer = Buffer.from(inlineData.data, 'base64')
          svgs.push({ mime: 'image/svg+xml', b64: inlineData.data, svgText: buffer.toString('utf8') })
        } else if (mimeType.startsWith('image/')) {
          images.push({ type: 'b64', value: inlineData.data, mime: inlineData.mimeType || 'image/png' })
        }
        continue
      }
      if (part.fileData && part.fileData.fileUri) {
        images.push({ type: 'url', value: part.fileData.fileUri, mime: part.fileData.mimeType || 'image/png' })
      }
    }
  }
  return {
    images,
    svgs,
    text: texts.join('\n').trim(),
    finishReason: (cand && cand.finishReason) || 'STOP',
    usage: (payload && payload.usageMetadata) || null,
  }
}

function parseGeminiImagePayload(payload) {
  const { images } = parseGeminiMediaPayload(payload)
  if (!images.length) {
    const err = new Error('Gemini 接口没有返回图像')
    err.status = 502
    err.upstreamError = true
    throw err
  }
  return images
}

function withCancelSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return signal
}

async function requestGeminiRaw(provider, model, parts, options = {}) {
  const url = geminiEndpoint(provider, model, 'generateContent')
  const body = buildGeminiGenerationPayload(model, parts, options)
  const label = (provider && (provider.name || provider.id)) || 'Gemini'
  const imageCfg = body.generationConfig && body.generationConfig.imageConfig
  const timeoutMs = Math.max(60_000, Number(options.timeoutMs) || IMAGE_FETCH_TIMEOUT_MS)
  console.log(
    `[geminiGen] ${label} model=${geminiModelName(model)} task=${(imageCfg && imageCfg.task) || '-'} aspectRatio=${(imageCfg && imageCfg.aspectRatio) || '-'} imageSize=${(imageCfg && imageCfg.imageSize) || '-'} bg=${(imageCfg && imageCfg.background) || '-'} refs=${Math.max(0, parts.length - 1)}`,
  )
  const res = await fetch(url, {
    method: 'POST',
    headers: geminiHeaders(provider),
    body: JSON.stringify(body),
    signal: withCancelSignal(options.signal, timeoutMs),
  })
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    let message = text.slice(0, 400)
    try {
      const parsed = JSON.parse(text)
      message = (parsed && parsed.error && parsed.error.message) || message
    } catch {
      /* 保留原始响应文本 */
    }
    const err = new Error(message || `Gemini 上游错误(${res.status})`)
    err.status = res.status
    err.upstreamError = true
    throw err
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    const err = new Error('Gemini 返回了非 JSON 响应')
    err.status = 502
    err.upstreamError = true
    throw err
  }
  return payload
}

async function requestGeminiOnce(provider, model, parts, options = {}) {
  const payload = await requestGeminiRaw(provider, model, parts, options)
  return parseGeminiImagePayload(payload)
}

async function geminiSvgLayering(provider, model, options = {}, inputs = []) {
  const parts = []
  for (const input of inputs) {
    if (!input || !input.buffer) continue
    parts.push({
      inlineData: {
        mimeType: normalizeImageMime(input.mime),
        data: input.buffer.toString('base64'),
      },
    })
  }
  const promptText = str(options.prompt).trim() || (
    inputs.length
      ? 'Convert this image into a clean, editable layered SVG with separate semantic <g> layers for the background, visual graphics/objects, and live editable <text> typography.'
      : ''
  )
  if (!promptText) {
    const err = new Error('请提供原图或生成提示词')
    err.status = 400
    throw err
  }
  parts.push({ text: promptText })
  const payload = await requestGeminiRaw(provider, model, parts, {
    ...options,
    task: 'SVG_LAYERING',
    responseModalities: ['TEXT', 'IMAGE'],
    resolution: options.resolution || '1K',
  })
  const parsed = parseGeminiMediaPayload(payload)
  const svgPart = parsed.svgs[0]
  if (!svgPart || !svgPart.svgText) {
    const err = new Error('模型未返回 image/svg+xml 数据，请确认上游支持原生 SVG_LAYERING 或简化提示词后重试')
    err.status = 502
    err.upstreamError = true
    throw err
  }
  return {
    svgText: svgPart.svgText,
    previewImage: parsed.images[0] || null,
    textNote: parsed.text,
    usage: parsed.usage,
    finishReason: parsed.finishReason,
  }
}

async function geminiMultiLayerSplit(provider, model, options = {}, inputs = []) {
  const parts = []
  for (const input of inputs) {
    if (!input || !input.buffer) continue
    parts.push({
      inlineData: {
        mimeType: normalizeImageMime(input.mime),
        data: input.buffer.toString('base64'),
      },
    })
  }
  const promptText = str(options.prompt).trim()
  if (!promptText) {
    const err = new Error('缺少拆层提示词')
    err.status = 400
    throw err
  }
  parts.push({ text: promptText })
  const payload = await requestGeminiRaw(provider, model, parts, {
    ...options,
    background: 'transparent',
    responseModalities: ['TEXT', 'IMAGE'],
  })
  const parsed = parseGeminiMediaPayload(payload)
  if (!parsed.images.length) {
    const err = new Error('Gemini 多层拆解未返回任何图层图像')
    err.status = 502
    err.upstreamError = true
    throw err
  }
  return {
    images: parsed.images,
    textNote: parsed.text,
    usage: parsed.usage,
    finishReason: parsed.finishReason,
  }
}

async function geminiImageGenerate(provider, model, options = {}) {
  const count = Math.max(1, Math.min(15, Math.floor(Math.abs(Number(options.n)) || 1)))
  const parts = [{ text: str(options.prompt) }]
  const results = await Promise.all(Array.from({ length: count }, () => requestGeminiOnce(provider, model, parts, options)))
  return results.flat()
}

async function geminiImageEdit(provider, model, options = {}, inputs = []) {
  const count = Math.max(1, Math.min(15, Math.floor(Math.abs(Number(options.n)) || 1)))
  const parts = [{ text: str(options.prompt) }]
  for (const input of inputs) {
    if (!input || !input.buffer) continue
    parts.push({
      inlineData: {
        mimeType: normalizeImageMime(input.mime),
        data: input.buffer.toString('base64'),
      },
    })
  }
  const results = await Promise.all(Array.from({ length: count }, () => requestGeminiOnce(provider, model, parts, options)))
  return results.flat()
}

function normalizeResponsesContentToChat(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return str(content)
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
      parts.push({ type: 'text', text: str(part.text) })
      continue
    }
    if (part.type === 'input_image' || part.type === 'image_url') {
      const url = typeof part.image_url === 'string'
        ? part.image_url
        : str((part.image_url && part.image_url.url) || part.url)
      if (url) parts.push({ type: 'image_url', image_url: { url } })
    }
  }
  if (!parts.length) return ''
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join('\n')
  return parts
}

function responsesBodyToGeminiChatBody(body, model) {
  const raw = body && typeof body === 'object' ? body : {}
  const messages = []
  if (raw.instructions && str(raw.instructions).trim()) {
    messages.push({ role: 'system', content: str(raw.instructions) })
  }
  if (typeof raw.input === 'string') {
    messages.push({ role: 'user', content: raw.input })
  } else if (Array.isArray(raw.input)) {
    for (const item of raw.input) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: str(item.call_id),
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        })
        continue
      }
      if (item.type === 'function_call') {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: str(item.call_id || item.id || 'call_1'),
            type: 'function',
            function: {
              name: str(item.name),
              arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
            },
          }],
        })
        continue
      }
      const role = str(item.role || 'user')
      messages.push({ role, content: normalizeResponsesContentToChat(item.content) })
    }
  } else if (Array.isArray(raw.messages)) {
    for (const item of raw.messages) messages.push(item)
  }

  const chatBody = {
    model: geminiModelName(model || raw.model),
    messages,
    ...(raw.stream ? { stream: true } : {}),
    ...(Number.isFinite(Number(raw.temperature)) ? { temperature: Number(raw.temperature) } : {}),
    ...(Number.isFinite(Number(raw.top_p)) ? { top_p: Number(raw.top_p) } : {}),
    ...(Number.isFinite(Number(raw.max_output_tokens)) ? { max_tokens: Number(raw.max_output_tokens) } : {}),
  }

  const effort = str(raw.reasoning && raw.reasoning.effort).trim().toLowerCase()
  if (['none', 'minimal', 'low', 'medium', 'high'].includes(effort)) {
    chatBody.reasoning_effort = effort
  }

  if (Array.isArray(raw.tools) && raw.tools.length) {
    const tools = raw.tools
      .map((tool) => {
        if (!tool || typeof tool !== 'object') return null
        if (tool.type === 'function' && tool.function) return tool
        if (tool.type === 'function' && tool.name) {
          return {
            type: 'function',
            function: {
              name: str(tool.name),
              ...(tool.description ? { description: str(tool.description) } : {}),
              ...(tool.parameters ? { parameters: tool.parameters } : {}),
            },
          }
        }
        return null
      })
      .filter(Boolean)
    if (tools.length) chatBody.tools = tools
  }
  if (raw.tool_choice !== undefined) chatBody.tool_choice = raw.tool_choice
  return chatBody
}

function chatPayloadToResponsesPayload(chatPayload, model) {
  const choice = Array.isArray(chatPayload && chatPayload.choices) ? chatPayload.choices[0] : null
  const msg = (choice && choice.message) || {}
  const text = typeof msg.content === 'string' ? msg.content : ''
  const output = []
  if (text) {
    output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    if (!tc || !tc.function) continue
    output.push({
      type: 'function_call',
      call_id: str(tc.id),
      name: str(tc.function.name),
      arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments || {}),
    })
  }
  return {
    id: str(chatPayload && chatPayload.id),
    object: 'response',
    model: geminiModelName(model || (chatPayload && chatPayload.model)),
    output_text: text,
    output,
  }
}

async function passthroughGeminiResponses(res, provider, model, body, sendError) {
  const chatBody = responsesBodyToGeminiChatBody(body, model)
  const upstream = await fetch(geminiOpenAIChatUrl(provider), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: chatBody.stream ? 'text/event-stream' : 'application/json',
      Authorization: `Bearer ${str(provider && provider.api_key).trim()}`,
    },
    body: JSON.stringify(chatBody),
  })
  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '')
    let message = text.slice(0, 400)
    try { message = JSON.parse(text).error?.message || message } catch { /* 保留原文 */ }
    sendError(res, message || `上游接口错误(${upstream.status})`, upstream.status)
    return false
  }
  const contentType = upstream.headers.get('content-type') || ''
  if (chatBody.stream && upstream.body && /text\/event-stream/i.test(contentType)) {
    res.status(upstream.status)
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders()
    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let fullText = ''
    let responseId = ''
    const toolCallsByIndex = new Map()
    const handleBlock = (block) => {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
        .trim()
      if (!data || data === '[DONE]') return
      let evt
      try { evt = JSON.parse(data) } catch { return }
      if (evt.id && !responseId) responseId = str(evt.id)
      const choice = Array.isArray(evt.choices) ? evt.choices[0] : null
      const delta = choice && choice.delta
      if (!delta) return
      if (typeof delta.content === 'string' && delta.content) {
        fullText += delta.content
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: delta.content })}\n\n`)
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number.isFinite(Number(tc.index)) ? Number(tc.index) : toolCallsByIndex.size
          const cur = toolCallsByIndex.get(idx) || { id: '', function: { name: '', arguments: '' } }
          if (tc.id) cur.id = str(tc.id)
          if (tc.function && tc.function.name) cur.function.name += str(tc.function.name)
          if (tc.function && tc.function.arguments) cur.function.arguments += str(tc.function.arguments)
          toolCallsByIndex.set(idx, cur)
        }
      }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const match = buffer.match(/\r?\n\r?\n/)
          if (!match) break
          const idx = match.index ?? 0
          handleBlock(buffer.slice(0, idx))
          buffer = buffer.slice(idx + match[0].length)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim()) handleBlock(buffer)
    } finally {
      const finalPayload = chatPayloadToResponsesPayload({
        id: responseId,
        choices: [{ message: { content: fullText, tool_calls: Array.from(toolCallsByIndex.values()) } }],
      }, model)
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'response.completed', response: finalPayload })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }
    return true
  }
  const chatPayload = await upstream.json().catch(() => ({}))
  res.status(upstream.status).json(chatPayloadToResponsesPayload(chatPayload, model))
  return true
}

async function geminiTextGenerate(provider, model, messages, { temperature } = {}) {
  const res = await fetch(geminiOpenAIChatUrl(provider), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${str(provider && provider.api_key).trim()}`,
    },
    body: JSON.stringify({
      model: geminiModelName(model),
      messages,
      temperature: Number.isFinite(temperature) ? temperature : 0.7,
    }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Gemini 文本生成接口错误(${res.status}): ${text.slice(0, 300)}`)
  }
  const payload = await res.json()
  return (payload && payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content) || ''
}

module.exports = {
  PROTOCOL,
  isGeminiProvider,
  isNanoBanana3Model,
  supportsGeminiImageSize,
  geminiBaseUrl,
  geminiOpenAIChatUrl,
  geminiModelName,
  buildGeminiImageConfig,
  buildGeminiGenerationPayload,
  parseGeminiImagePayload,
  parseGeminiMediaPayload,
  geminiImageGenerate,
  geminiImageEdit,
  geminiSvgLayering,
  geminiMultiLayerSplit,
  responsesBodyToGeminiChatBody,
  chatPayloadToResponsesPayload,
  passthroughGeminiResponses,
  geminiTextGenerate,
}
