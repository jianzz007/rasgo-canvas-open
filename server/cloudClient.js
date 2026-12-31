'use strict'
// Optional Rasgo Cloud connector for Open Edition.
// Default endpoint: https://rasgoai.top (override via RASGO_CLOUD_URL env var).
// Strict allow-list: only creator-facing endpoints are exposed; admin routes are never proxied.
const fs = require('node:fs')
const { URL } = require('node:url')
const express = require('express')
const { dataPath } = require('./dataDir')

const DEFAULT_CLOUD_URL = 'https://rasgoai.top'
const STATE_FILE = dataPath('rasgo-cloud.json')

const CLOUD_ALLOW_PREFIXES = [
  '/api/v1/',
  '/api/credits/me',
  '/api/credits/ledger',
  '/api/credits/redeem',
]

function normalizeUrl(raw) {
  const text = String(raw || '').trim().replace(/\/+$/, '')
  if (!text) return ''
  try {
    const u = new URL(text)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin + u.pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

function getCloudUrl() {
  return normalizeUrl(process.env.RASGO_CLOUD_URL) || DEFAULT_CLOUD_URL
}

function loadState() {
  const cloudUrl = getCloudUrl()
  const empty = { cloudUrl, cookie: '', user: null }
  try {
    if (!fs.existsSync(STATE_FILE)) return empty
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    if (normalizeUrl(raw?.cloudUrl) !== cloudUrl) return empty
    return {
      cloudUrl,
      cookie: typeof raw.cookie === 'string' ? raw.cookie : '',
      user: raw.user && typeof raw.user === 'object' ? raw.user : null,
    }
  } catch {
    return empty
  }
}

function saveState(next) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), 'utf8')
  } catch {}
}

let state = loadState()

function getStatus() {
  return {
    cloudUrl: getCloudUrl(),
    loggedIn: !!state.cookie && !!state.user,
    user: state.user,
  }
}

function isAllowedCloudPath(pathname) {
  return CLOUD_ALLOW_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

function createCloudRouter() {
  const router = express.Router()
  router.use(express.json({ limit: '1mb' }))

  router.get('/api/cloud/status', (_req, res) => {
    res.json({ ok: true, ...getStatus() })
  })

  router.post('/api/cloud/login', async (req, res) => {
    try {
      const cloudUrl = getCloudUrl()
      const upstream = await fetch(`${cloudUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: String(req.body?.username || '').trim(),
          password: String(req.body?.password || ''),
        }),
      })
      const data = await upstream.json().catch(() => ({}))
      if (!upstream.ok || !data?.ok) {
        res.status(upstream.status || 401).json({ ok: false, error: data?.error || 'Sign-in failed' })
        return
      }
      const setCookie = upstream.headers.get('set-cookie') || ''
      const cookiePair = setCookie.split(';')[0] || ''
      state = { cloudUrl, cookie: cookiePair, user: data.user || null }
      saveState(state)
      res.json({ ok: true, ...getStatus() })
    } catch (err) {
      res.status(502).json({ ok: false, error: String(err?.message || 'Cloud service unreachable') })
    }
  })

  router.post('/api/cloud/logout', (_req, res) => {
    state = { cloudUrl: getCloudUrl(), cookie: '', user: null }
    saveState(state)
    res.json({ ok: true, ...getStatus() })
  })

  return router
}

function createCloudProxyMiddleware() {
  return async (req, res, next) => {
    const pathname = req.path || ''
    if (!state.cookie || !isAllowedCloudPath(pathname)) {
      next()
      return
    }
    if (req.headers['x-rasgo-target'] !== 'cloud') {
      next()
      return
    }
    try {
      const cloudUrl = getCloudUrl()
      const target = `${cloudUrl}${req.originalUrl}`
      const headers = { cookie: state.cookie }
      if (req.headers['content-type']) headers['content-type'] = req.headers['content-type']
      const init = { method: req.method, headers }
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.body != null) {
        init.body = JSON.stringify(req.body)
      }
      const upstream = await fetch(target, init)
      res.status(upstream.status)
      const ct = upstream.headers.get('content-type')
      if (ct) res.setHeader('Content-Type', ct)
      const buf = Buffer.from(await upstream.arrayBuffer())
      res.send(buf)
    } catch (err) {
      res.status(502).json({ ok: false, error: String(err?.message || 'Cloud proxy error') })
    }
  }
}

module.exports = {
  DEFAULT_CLOUD_URL,
  getCloudUrl,
  getStatus,
  createCloudRouter,
  createCloudProxyMiddleware,
}
