'use strict'
// Open Edition shim: registration anti-abuse guard disabled locally.
function isDisposableEmail() { return false }
function assertNotDisposableEmail() {}
function checkSendCodeIpLimit() {}
function checkRegisterIpLimit() {}
function recordRegisterEvent() {}

module.exports = {
  isDisposableEmail,
  assertNotDisposableEmail,
  checkSendCodeIpLimit,
  checkRegisterIpLimit,
  recordRegisterEvent,
}
