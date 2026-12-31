'use strict'
// Open Edition shim: cloud project sync is disabled by default in v0.1.0.
const express = require('express')
function createDesktopSyncRouter() { return express.Router() }
async function runSync() { return { ok: false, error: 'Sync is not enabled in open edition' } }
async function resolveConflict() { return { ok: false, error: 'Sync is not enabled in open edition' } }
function getSyncStatus() { return { syncing: false, lastSyncAt: null, lastError: '', conflicts: [] } }

module.exports = { createDesktopSyncRouter, runSync, resolveConflict, getSyncStatus }
