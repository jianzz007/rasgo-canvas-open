'use strict'
// Open Edition shim: replaces internal desktopCenter with Rasgo Cloud connector.
const cloudClient = require('./cloudClient')

function createDesktopCenterRouter() {
  return cloudClient.createCloudRouter()
}
function handleDesktopSettings(_req, _res, next) { next() }
function desktopCenterProxyMiddleware(req, res, next) {
  return cloudClient.createCloudProxyMiddleware()(req, res, next)
}
function getPublicStatus() { return cloudClient.getStatus() }
function hasCenterSession() { return cloudClient.getStatus().loggedIn }
function isNetworkFailure(err) { return /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed/i.test(String(err?.message || '')) }
function markCenterOnline() {}

module.exports = {
  createDesktopCenterRouter,
  handleDesktopSettings,
  desktopCenterProxyMiddleware,
  getPublicStatus,
  hasCenterSession,
  isNetworkFailure,
  markCenterOnline,
}
