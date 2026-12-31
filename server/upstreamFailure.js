'use strict'
// Open Edition shim: neutral error formatting for upstream API calls.
function isCloudflareOriginFailure(status) { return status === 520 || status === 522 || status === 524 }
function isOriginTimeout(err) { return err?.name === 'AbortError' || /timeout|ETIMEDOUT/i.test(String(err?.message || '')) }
function hostLabel(url) {
  try { return new URL(String(url || '')).host } catch { return 'upstream' }
}
function describeUpstreamFailure(err, fallbackStatus = 502) {
  const status = Number(err?.status || fallbackStatus) || 502
  return { status, message: String(err?.message || 'Upstream request failed') }
}

module.exports = { isCloudflareOriginFailure, isOriginTimeout, describeUpstreamFailure, hostLabel }
