'use strict'
// Open Edition shim: vendor-specific image adapter excluded from open edition.
const PROTOCOL = 'disabled-vendor'
async function unavailable() {
  throw Object.assign(new Error('This provider protocol is not included in the open edition'), { status: 400 })
}

module.exports = {
  PROTOCOL,
  xhImageGenerate: unavailable,
  xhImageEdit: unavailable,
}
