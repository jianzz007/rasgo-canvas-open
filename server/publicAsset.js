'use strict'
// Open Edition shim: public signed asset URLs are only needed on cloud servers.
const express = require('express')
function createIssueRouter() { return express.Router() }
function createPublicRouter() { return express.Router() }
function signAsset() { return '' }
function configuredSecret() { return '' }
function ttlMinutes() { return 0 }

module.exports = { createIssueRouter, createPublicRouter, signAsset, configuredSecret, ttlMinutes }
