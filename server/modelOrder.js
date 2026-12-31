'use strict'
// Open Edition shim: preserve provider order as configured.
const ORDER_PATH = ''
function entryKey(providerId, model) { return `${String(providerId || '')}::${String(model || '')}` }
function sanitizeOrder(list) { return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [] }
function readModelOrder() { return [] }
function writeModelOrder() { return { ok: true } }
function readRankMap() { return new Map() }
function sortProviders(providers) { return Array.isArray(providers) ? providers : [] }

module.exports = { ORDER_PATH, entryKey, sanitizeOrder, readModelOrder, writeModelOrder, readRankMap, sortProviders }
