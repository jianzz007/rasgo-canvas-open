'use strict'
// Open Edition shim: pass through raw model names without commercial renaming.
const LABELS_PATH = ''
const LOCAL_PROVIDER_ID = 'local'
function entryKey(providerId, model) { return `${String(providerId || '')}::${String(model || '')}` }
function normalizeLabel(label) { return String(label || '').trim() }
function readLabels() { return {} }
function labelFor(_providerId, model) { return String(model || '') }
function setLabel() { return { ok: true } }
function readLocalModelLabels() { return {} }

module.exports = { LABELS_PATH, LOCAL_PROVIDER_ID, entryKey, normalizeLabel, readLabels, labelFor, setLabel, readLocalModelLabels }
