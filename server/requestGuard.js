'use strict'
// Open Edition shim: permissive local guard (no strict pricing gate).
function isStrictPricingEnabled() { return false }
function assertPricingRuleOrSkip() { return null }
function createRequestGuard() {
  return {
    checkRateLimit() { return { ok: true } },
    acquireSlot() { return () => {} },
    assertVideoParams() {},
    assertImageParams() {},
    assertAudioParams() {},
    getGuardStats() { return { active: 0, limits: {} } },
  }
}
const defaultGuard = createRequestGuard()

module.exports = {
  isStrictPricingEnabled,
  assertPricingRuleOrSkip,
  createRequestGuard,
  checkRateLimit: defaultGuard.checkRateLimit,
  acquireSlot: defaultGuard.acquireSlot,
  assertVideoParams: defaultGuard.assertVideoParams,
  assertImageParams: defaultGuard.assertImageParams,
  assertAudioParams: defaultGuard.assertAudioParams,
  getGuardStats: defaultGuard.getGuardStats,
}
