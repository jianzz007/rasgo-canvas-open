'use strict'
// Open Edition shim: no commercial rate/quota limits for local BYOK usage.
const FLOW_MODEL_KEY = ''
const FLOW_DAILY_LIMIT = 0
const FLOW_WINDOW_MS = 86_400_000
const SHORT_COOLDOWN_MS = 0
const STATE_PATH = ''
function assertFlowQuota() { return true }
function noteFailure() {}
function isFlowModel() { return false }
function classifyQuotaError() { return null }
function limitValue() { return 0 }
function getPending() { return 0 }

module.exports = {
  assertFlowQuota,
  noteFailure,
  isFlowModel,
  classifyQuotaError,
  limitValue,
  getPending,
  FLOW_MODEL_KEY,
  FLOW_DAILY_LIMIT,
  FLOW_WINDOW_MS,
  SHORT_COOLDOWN_MS,
  STATE_PATH,
}
