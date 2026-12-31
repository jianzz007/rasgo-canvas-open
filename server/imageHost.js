'use strict'
// Open Edition shim: images are stored locally inside data/blobs/.
const express = require('express')
const router = express.Router()
async function uploadImage() {
  throw Object.assign(new Error('External image host is disabled in local open edition'), { status: 400 })
}

module.exports = { router, uploadImage }
