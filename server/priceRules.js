'use strict'
// Open Edition shim: local BYOK usage is free (0 credits).
const SEED_RULES = []
function normalizeTier(v) { return String(v || '').trim().toLowerCase() }
function normalizeVideoTier(v) { return String(v || '').trim().toLowerCase() }
function parseModelRef(ref) {
  const s = String(ref || '').trim()
  const idx = s.indexOf('::')
  if (idx === -1) return { providerId: '', model: s }
  return { providerId: s.slice(0, idx), model: s.slice(idx + 2) }
}
function zero() { return { points: 0, matched: false, source: 'open-free' } }
function resolvePrice() { return zero() }
function resolveVideoPrice() { return zero() }
function resolveTextPrice() { return zero() }
function resolveAudioPrice() { return zero() }
function resolveToolPrice() { return zero() }
function listPriceRules() { return [] }
function projectPriceRulesForUser() { return [] }
function upsertPriceRule() { throw Object.assign(new Error('Pricing rules are managed in Rasgo Cloud'), { status: 404 }) }
function deletePriceRule() { throw Object.assign(new Error('Pricing rules are managed in Rasgo Cloud'), { status: 404 }) }

module.exports = {
  resolvePrice,
  resolveVideoPrice,
  resolveTextPrice,
  resolveAudioPrice,
  resolveToolPrice,
  listPriceRules,
  projectPriceRulesForUser,
  upsertPriceRule,
  deletePriceRule,
  normalizeTier,
  normalizeVideoTier,
  parseModelRef,
  SEED_RULES,
}
