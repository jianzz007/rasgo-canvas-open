'use strict'

// 本机 ffmpeg / ffprobe 的进程工具层。只管「找到二进制、跑起来、拿到结果」，
// 不 require fsStore / ccsDb —— 保持可脱离生产库加载（同 server/h3Sizes.js 的拆分理由：
// 3230 常驻时并发 require 会撞 `database is locked`，这层要能被校验脚本直接单测）。
//
// 二进制定位顺序：环境变量 FFMPEG_PATH / FFPROBE_PATH → tools/ffmpeg/（与超分、抠图同一目录约定，
// tools/ 在仓库外、不入 git）。二进制缺失时上层功能必须显式报错或回落旧口径，不许静默假装成功。
// 获取二进制用 scripts/ensure-ffmpeg.cjs（多源下载 + 运行自检），或手工放置。

const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const { randomUUID } = require('crypto')

const TOOLS_FFMPEG_DIR = process.env.FFMPEG_TOOL_DIR || path.join(__dirname, '..', 'tools', 'ffmpeg')
const FFMPEG_PATH = process.env.FFMPEG_PATH || path.join(TOOLS_FFMPEG_DIR, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const FFPROBE_PATH = process.env.FFPROBE_PATH || path.join(TOOLS_FFMPEG_DIR, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')

function fileExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function ffmpegAvailable() {
  return fileExecutable(FFMPEG_PATH)
}

function ffprobeAvailable() {
  return fileExecutable(FFPROBE_PATH)
}

function assertFfmpegAvailable() {
  if (!ffmpegAvailable()) {
    throw new Error('服务端未安装 ffmpeg（scripts/ensure-ffmpeg.cjs 可自动下载到 tools/ffmpeg/，或设 FFMPEG_PATH）')
  }
}

const activeChildren = new Set()
let MediaFfmpegTimeoutMs = Number(process.env.MEDIA_FFMPEG_TIMEOUT_MS ?? 10 * 60 * 1000) || 10 * 60 * 1000

/**
 * 跑一次 ffmpeg（或任意本地命令）。参数必须是数组、不经 shell —— 这是白名单之外的另一道保险。
 * 失败抛 Error（带 stderr 尾部，ffmpeg 的可读错误都在 stderr）；abort/超时同样抛错且进程被杀。
 */
function runMediaBinary(binPath, args, { signal, timeoutMs, onStdout } = {}) {
  assertFfmpegAvailable()
  const deadline = timeoutMs ?? MediaFfmpegTimeoutMs
  return new Promise((resolve, reject) => {
    // stdout 恒为 pipe：close 时要拿全量字节（ffprobe 的 JSON），且不能在 child.stdout 为 null
    // 的分支上挂监听（曾因这里用 'ignore' 直接 TypeError）。
    const child = spawn(binPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    activeChildren.add(child)
    let stderrTail = ''
    const stdoutChunks = []
    let stdoutLength = 0
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeChildren.delete(child)
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill() } catch { /* 已退出 */ }
      }
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error(`ffmpeg 执行超时（${Math.round(deadline / 1000)}s）`)), deadline)
    if (typeof timer.unref === 'function') timer.unref()
    if (signal) {
      if (signal.aborted) {
        finish(new Error('已取消'))
        return
      }
      signal.addEventListener('abort', () => finish(new Error('已取消')), { once: true })
    }
    child.stderr.on('data', (chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-2000)
    })
    child.stdout.on('data', (chunk) => {
      stdoutChunks.push(chunk)
      stdoutLength += chunk.length
      if (onStdout) {
        try { onStdout(chunk) } catch { /* 旁路消费者异常不影响主流程 */ }
      }
    })
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (code === 0) finish(null, { code, stdout: Buffer.concat(stdoutChunks, stdoutLength), stderrTail })
      else finish(new Error(String(stderrTail).trim().split('\n').filter(Boolean).pop() || `ffmpeg 退出码 ${code}`))
    })
  })
}

function runFfmpeg(args, options) {
  return runMediaBinary(FFMPEG_PATH, ['-hide_banner', '-nostdin', ...args], options)
}

function runFfprobe(args, options) {
  return runMediaBinary(FFPROBE_PATH, ['-v', 'error', ...args], options)
}

/** 解析 ffprobe 的 "30/1" 式帧率串；无效返回 0。avg 优先（r_frame_rate 可能是流的基线帧率）。 */
function parseFrameRate(text) {
  const [num, den] = String(text || '').split('/').map(Number)
  if (!Number.isFinite(num) || num <= 0) return 0
  const rate = den > 0 ? num / den : num
  return Number.isFinite(rate) && rate > 0 ? Math.round(rate * 1000) / 1000 : 0
}

/**
 * 探测一个媒体文件。返回 { durationMs, width, height, hasAudio, audioCodec, fps }，
 * 找不到 ffprobe / 文件不是媒体时返回 null —— 调用方回落旧口径（宽高给 0），不许编值。
 * （mime 不在这里判：codec_name 不是容器名，判了就是编值；调用方本来就有自己的 mime 来源。）
 */
async function probeMediaFile(filePath) {
  if (!ffprobeAvailable()) return null
  try {
    const { stdout } = await runFfprobe(['-print_format', 'json', '-show_format', '-show_streams', filePath])
    const parsed = JSON.parse(stdout.toString('utf8'))
    const streams = Array.isArray(parsed.streams) ? parsed.streams : []
    const video = streams.find((item) => item.codec_type === 'video')
    const audio = streams.find((item) => item.codec_type === 'audio')
    const durationSec = Number(parsed.format && parsed.format.duration)
    if (!video && !audio) return null
    return {
      durationMs: Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0,
      width: video ? Number(video.width) || 0 : 0,
      height: video ? Number(video.height) || 0 : 0,
      hasAudio: Boolean(audio),
      audioCodec: audio ? String(audio.codec_name || '') : '',
      // fps 给裁剪弹窗做帧对齐步进（UI 粒度对齐服务端的帧精确切）；拿不到就是 0，前端回落 40ms。
      fps: video ? parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate) : 0,
    }
  } catch {
    return null
  }
}

// 并发闸：ffmpeg 解码/转码是 CPU 大户，画布一次触发一批（拉片 N 个镜头切片）时排队执行，
// 上限 2（MEDIA_FFMPEG_CONCURRENCY 可调）。
const MEDIA_FFMPEG_CONCURRENCY = Math.max(1, Number(process.env.MEDIA_FFMPEG_CONCURRENCY ?? 2) || 2)
let activeSlots = 0
const slotWaiters = []

async function withFfmpegSlot(fn) {
  if (activeSlots >= MEDIA_FFMPEG_CONCURRENCY) {
    await new Promise((resolve) => slotWaiters.push(resolve))
  }
  activeSlots += 1
  try {
    return await fn()
  } finally {
    activeSlots -= 1
    const next = slotWaiters.shift()
    if (next) next()
  }
}

// 临时文件：ffmpeg 只吃文件路径。写入 os.tmpdir()，用完即删；进程意外退出留下的垃圾
// 靠系统临时目录自洁，不值得为此加常驻清理。
function writeTempFile(buffer, ext) {
  const filePath = path.join(require('os').tmpdir(), `rasgo-media-${randomUUID().slice(0, 12)}${ext}`)
  fs.writeFileSync(filePath, buffer)
  return filePath
}

function cleanupTempFile(filePath) {
  if (!filePath) return
  try { fs.unlinkSync(filePath) } catch { /* 不存在/已删 */ }
}

function shutdownAll() {
  for (const child of activeChildren) {
    try { child.kill() } catch { /* 已退出 */ }
  }
}

module.exports = {
  FFMPEG_PATH,
  FFPROBE_PATH,
  ffmpegAvailable,
  ffprobeAvailable,
  assertFfmpegAvailable,
  runFfmpeg,
  runFfprobe,
  runMediaBinary,
  probeMediaFile,
  withFfmpegSlot,
  writeTempFile,
  cleanupTempFile,
  shutdownAll,
}
