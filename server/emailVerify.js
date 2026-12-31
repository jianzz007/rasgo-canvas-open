'use strict'
// Open Edition shim: public email registration is handled on Rasgo Cloud only.
function isPublicRegisterEnabled() { return false }
function normalizeEmail(e) { return String(e || '').trim().toLowerCase() }
async function disabled() { throw Object.assign(new Error('Public registration is only available on Rasgo Cloud'), { status: 404 }) }

module.exports = {
  isPublicRegisterEnabled,
  normalizeEmail,
  sendRegisterCode: disabled,
  sendResetCode: disabled,
  verifyAndConsumeRegisterCode: disabled,
  verifyAndConsumeResetCode: disabled,
}
