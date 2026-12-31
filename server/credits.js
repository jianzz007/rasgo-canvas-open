'use strict'
// Open Edition shim: credits are disabled for local self-hosted usage.
// Cloud credit billing runs exclusively on Rasgo Cloud (https://rasgoai.top).

const INITIAL_CREDITS = 0
const DEFAULT_FEATURES = Object.freeze({
  canvas: true,
  imageWorkbench: true,
  videoWorkbench: true,
  filmStudio: true,
  smartTools: true,
  prompts: true,
  skills: true,
  assets: true,
  agent: true,
  imageGen: true,
  videoGen: true,
  audioGen: true,
  textGen: true,
  matting: true,
  upscale: true,
  shortFilm: true,
  mcpAccess: true,
  psPlugin: true,
  usageStats: false,
  localEngine: true,
  cloudEngine: true,
  ownChannel: true,
  canRecharge: false,
})

function enabled() { return false }
function parseFeatures() { return { ...DEFAULT_FEATURES } }
function allows() { return true }
function ensureAccount(userId) { return { userId: String(userId || ''), balance: 0, frozen: 0 } }
function getBalance() { return { balance: 0, frozen: 0 } }
function reconcileOrphanedFrozen() { return 0 }
function chargeOrReject() { return null }
function settleCharge() { return { ok: true } }
function refundCharge() { return { ok: true } }
function grantCredits() { return { ok: false, error: 'Not available in open edition' } }
function listLedger() { return [] }
function buildLedgerModelLabelResolver() { return (m) => String(m || '') }
function disabledErr() { throw Object.assign(new Error('Credit management is only available in Rasgo Cloud'), { status: 404 }) }
function checkRedeemRateLimit() { return true }
function recordRedeemFailure() {}
function listRedeemCodes() { return [] }
function listAllAccounts() { return [] }
function listLedgerAdmin() { return [] }
function listCodeRedemptions() { return [] }
function redeemCode() { return { ok: false, error: 'Not available in open edition' } }
function getAccountStats() { return {} }

module.exports = {
  reconcileOrphanedFrozen,
  INITIAL_CREDITS,
  DEFAULT_FEATURES,
  enabled,
  parseFeatures,
  allows,
  ensureAccount,
  getBalance,
  chargeOrReject,
  settleCharge,
  refundCharge,
  grantCredits,
  listLedger,
  buildLedgerModelLabelResolver,
  createRedeemCode: disabledErr,
  createRedeemCodesBatch: disabledErr,
  updateRedeemCode: disabledErr,
  deleteRedeemCode: disabledErr,
  batchActionRedeemCodes: disabledErr,
  listCodeRedemptions,
  checkRedeemRateLimit,
  recordRedeemFailure,
  listRedeemCodes,
  listAllAccounts,
  listLedgerAdmin,
  redeemCode,
  getAccountStats,
}
