'use strict'
// Open Edition shim: all locally configured models are visible and usable.
const LOCAL_PROVIDER_ID = 'local'
const LOCAL_CHANNEL_LABEL = 'Local'
const LOCAL_MODEL_CATALOG = []

function isAdminUser(user) {
  const role = String(user?.role || '').toLowerCase()
  return role === 'admin' || role === 'superadmin'
}
function entryKeyOf(providerId, model) { return `${String(providerId || '')}::${String(model || '')}` }
function normalizeEntryKey(key) { return String(key || '').trim() }
function readContext() { return { rules: {}, userRules: {} } }
function resolveRule() { return { hidden: false, denied: false } }
function getRule() { return { hidden: false, denied: false } }
function isModelVisibleToUser() { return true }
function canUserUseModel() { return true }
function getDeniedLocalModelsForUser() { return [] }
function noop() { return { ok: true } }
function buildAccessSnapshot() { return { rules: {}, users: {} } }

module.exports = {
  LOCAL_PROVIDER_ID,
  LOCAL_CHANNEL_LABEL,
  LOCAL_MODEL_CATALOG,
  isAdminUser,
  entryKeyOf,
  normalizeEntryKey,
  readContext,
  resolveRule,
  getRule,
  isModelVisibleToUser,
  canUserUseModel,
  getDeniedLocalModelsForUser,
  setModelAccess: noop,
  syncFromLegacyHidden: noop,
  setUserModelAccess: noop,
  resetUserModelAccess: noop,
  copyUserModelAccess: noop,
  buildAccessSnapshot,
}
