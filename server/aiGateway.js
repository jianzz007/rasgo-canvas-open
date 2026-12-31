'use strict'
// Open Edition local BYOK gateway.
// Supports user-configured OpenAI-compatible providers in data/providers.json
// without commercial failover pools, vendor-specific routes, or credit billing.
const fs = require('node:fs')
const express = require('express')
const { dataPath } = require('./dataDir')
const usageStats = require('./usageStats')

const router = express.Router()
const PROVIDERS_FILE = dataPath('providers.json')
const jsonBody = express.json({ limit: '45mb' })

function readProviders() {
  try {
    if (!fs.existsSync(PROVIDERS_FILE)) return []
    const raw = JSON.parse(fs.readFileSync(PROVIDERS_FILE, 'utf8'))
    if (Array.isArray(raw)) return raw
    if (Array.isArray(raw?.providers)) return raw.providers
    return []
  } catch {
    return []
  }
}

function splitModelRef(raw) {
  const s = String(raw || '').trim()
  const idx = s.indexOf('::')
  if (idx === -1) return { providerId: '', model: s }
  return { providerId: s.slice(0, idx), model: s.slice(idx + 2) }
}

function normalizeBase(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

function providerModels(p) {
  if (Array.isArray(p?.models)) return p.models.map((m) => (typeof m === 'string' ? m : String(m?.id || m?.name || ''))).filter(Boolean)
  return []
}

function imageProviders() {
  return readProviders().filter((p) => normalizeBase(p?.baseUrl || p?.base_url))
}

function providersForModel(modelRef) {
  const { providerId, model } = splitModelRef(modelRef)
  const list = readProviders().filter((p) => normalizeBase(p?.baseUrl || p?.base_url))
  if (providerId) {
    const exact = list.filter((p) => String(p.id || '') === providerId)
    if (exact.length) return exact
  }
  return list.filter((p) => providerModels(p).includes(model))
}

function gatewayImageCandidates(modelRef) {
  const { model } = splitModelRef(modelRef)
  return providersForModel(modelRef).map((provider) => ({ provider, model }))
}

function providerPriceRefs() { return [] }
function gatewayAssetsFolder() { return 'canvas-assets' }
function prechargeImage() { return null }
async function withImageCharge(_req, _res, _opts, fn) { return fn(null) }
function getRecoverableVideoChargeIds() { return [] }
function resumePendingVideoTasks() {}

function publicModelEntries() {
  const entries = []
  for (const p of readProviders()) {
    const id = String(p.id || p.name || '')
    const label = String(p.name || p.id || 'Custom')
    const caps = Array.isArray(p.caps) && p.caps.length ? p.caps : ['text', 'image', 'video']
    for (const model of providerModels(p)) {
      entries.push({
        name: model,
        label: model,
        caps,
        channel: label,
        providerId: id,
        ref: id || label,
      })
    }
  }
  return entries
}

function handleSettings(_req, res) {
  const entries = publicModelEntries()
  const cloudUrl = String(process.env.RASGO_CLOUD_URL || 'https://rasgoai.top').trim().replace(/\/+$/, '')
  let cloudLoggedIn = false
  try {
    const cloudClient = require('./cloudClient')
    cloudLoggedIn = !!cloudClient.getStatus().loggedIn
  } catch {}
  res.json({
    edition: 'open',
    creditsEnabled: false,
    allowPublicRegister: false,
    turnstileSiteKey: '',
    cloudUrl,
    cloudLoggedIn,
    modelChannel: {
      availableModels: entries.map((e) => e.name),
      availableModelEntries: entries,
      allModelEntries: entries,
      deniedLocalModels: [],
      localModelLabels: {},
      localModelRanks: {},
      modelCosts: [],
      defaultModel: '',
      defaultImageModel: '',
      defaultVideoModel: '',
      defaultTextModel: '',
      systemPrompt: '',
      allowCustomChannel: true,
    },
    auth: {
      allowRegister: false,
    },
  })
}

async function forwardJson(req, res, apiPath) {
  const modelRef = String(req.body?.model || '').trim()
  const { model } = splitModelRef(modelRef)
  const candidates = providersForModel(modelRef)
  const provider = candidates[0] || readProviders()[0]
  if (!provider) {
    res.status(400).json({
      ok: false,
      error: 'No API channel configured yet. Add your own API Key in Settings → My Channels, or sign in to Rasgo Cloud.',
    })
    return
  }
  const base = normalizeBase(provider.baseUrl || provider.base_url)
  const apiKey = String(provider.apiKey || provider.api_key || '').trim()
  const targetUrl = base.endsWith('/v1') ? `${base}${apiPath.replace(/^\/v1/, '')}` : `${base}${apiPath}`
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const body = { ...(req.body || {}), ...(model ? { model } : {}) }
  const startedAt = Date.now()
  const kind = apiPath.includes('/images/') ? 'image' : apiPath.includes('/videos') ? 'video' : 'llm'
  const channelLabel = String(provider.name || provider.id || 'custom')
  let upstream
  try {
    upstream = await fetch(targetUrl, { method: 'POST', headers, body: JSON.stringify(body) })
  } catch (err) {
    try { usageStats.record({ userId: req.auth?.user?.id || 'local', kind, model: model || modelRef, channel: channelLabel, outcome: 'error', durationMs: Date.now() - startedAt }) } catch {}
    throw err
  }
  const ct = upstream.headers.get('content-type') || 'application/json'
  try { usageStats.record({ userId: req.auth?.user?.id || 'local', kind, model: model || modelRef, channel: channelLabel, outcome: upstream.ok ? 'done' : 'error', durationMs: Date.now() - startedAt }) } catch {}
  res.status(upstream.status)
  res.setHeader('Content-Type', ct)
  if (ct.includes('text/event-stream') && upstream.body) {
    const reader = upstream.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      res.write(Buffer.from(value))
    }
    res.end()
    return
  }
  const buf = Buffer.from(await upstream.arrayBuffer())
  res.send(buf)
}

for (const route of ['/api/v1/chat/completions', '/api/v1/images/generations', '/api/v1/images/edits', '/api/v1/videos', '/api/v1/videos/generations']) {
  router.post(route, jsonBody, (req, res) => {
    const apiPath = route.replace(/^\/api/, '')
    forwardJson(req, res, apiPath).catch((err) => {
      if (!res.headersSent) res.status(502).json({ ok: false, error: String(err?.message || 'Upstream request failed') })
    })
  })
}

router.get('/api/v1/models', (_req, res) => {
  const data = publicModelEntries().map((e) => ({ id: e.name, object: 'model', owned_by: e.channel }))
  res.json({ object: 'list', data })
})

module.exports = {
  router,
  prechargeImage,
  handleSettings,
  imageProviders,
  providersForModel,
  gatewayImageCandidates,
  withImageCharge,
  providerPriceRefs,
  gatewayAssetsFolder,
  splitModelRef,
  getRecoverableVideoChargeIds,
  resumePendingVideoTasks,
}
