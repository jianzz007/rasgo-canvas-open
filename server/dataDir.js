'use strict'
// 数据目录的**单一事实源**（2026-11-13 测试环境改造）。
//
// 为什么必须有这个文件：过去 `join(__dirname, '..', 'data')` 在 9 个模块里各写一份，
// 于是「起一个测试实例」根本做不到 —— 测试版会把数据库、图片、缩略图、token 映射、
// 日志、缓存全部写进**正式目录**，测试数据与真实用户数据混在一起，扣费也会扣到真实账号。
//
// 现在统一走这里：`process.env.DATA_DIR` 优先，否则回落到仓库根的 `data/`。
// 测试实例只需 `set DATA_DIR=...\data-test`，所有派生路径（blobs/thumbs/logs/cache/…）自动跟着走。
//
// ⚠️ 这是**进程级**配置：改了它只影响当前进程，正式实例（3230）与测试实例（3330）
// 各自持有自己的值，互不干扰。
const { join, isAbsolute, resolve } = require('node:path')
const { mkdirSync } = require('node:fs')

const ROOT_DIR = join(__dirname, '..')

/** 数据目录绝对路径。环境变量给了相对路径时按仓库根解析（避免相对 cwd 漂移）。 */
function resolveDataDir() {
  const configured = String(process.env.DATA_DIR || '').trim()
  if (!configured) return join(ROOT_DIR, 'data')
  return isAbsolute(configured) ? configured : resolve(ROOT_DIR, configured)
}

const DATA_DIR = resolveDataDir()

/** 数据目录下的子路径，如 dataPath('blobs')、dataPath('logs', 'media-content.jsonl')。 */
function dataPath(...segments) {
  return join(DATA_DIR, ...segments)
}

/** 确保某个子目录存在（幂等）。 */
function ensureDir(...segments) {
  const dir = segments.length ? dataPath(...segments) : DATA_DIR
  mkdirSync(dir, { recursive: true })
  return dir
}

module.exports = { ROOT_DIR, DATA_DIR, dataPath, ensureDir }
