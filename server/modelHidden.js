'use strict'
// Open Edition shim: no hidden models by default.
const HIDDEN_PATH = ''
function baseModelName(model) { return String(model || '').trim() }
function readHidden() { return { providers: [], entries: [] } }
function writeHidden() { return { ok: true } }
function isEntryHidden() { return false }

module.exports = { HIDDEN_PATH, baseModelName, readHidden, writeHidden, isEntryHidden }
