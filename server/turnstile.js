'use strict'
// Open Edition shim: CAPTCHA disabled for local single-user workspace.
function siteKey() { return '' }
function isEnabled() { return false }
async function verifyToken() { return true }

module.exports = { siteKey, isEnabled, verifyToken }
