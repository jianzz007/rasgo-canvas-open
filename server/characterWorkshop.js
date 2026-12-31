'use strict'
/**
 * 角色替换工坊核心逻辑（借鉴 OpenDirector character-workshop 的核心技巧）：
 *   1. computeSpeedAlignment：短于模型最小时长（如 4s）的片段先慢放到合法时长送模生成，
 *      完成后快放回原时长并恢复原音轨，绝不粗暴截开头。
 *   2. prepare-clip：从原视频抽取 [start, end) 片段并按需要慢放，落画布资产。
 *   3. restore-clip：把生成后的视频按 fastBackFactor 快放回原时长，并重新合入原片段音轨，落画布资产。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { randomUUID } = require('crypto')

const mediaFfmpeg = require('./mediaFfmpeg')

const DEFAULT_MIN_MODEL_SEC = 4
const MAX_SLOW_FACTOR = 8

/**
 * 纯函数：计算短片段变速对齐参数（可直接 node 单测）。
 */
function computeSpeedAlignment(segmentDurationSec, minModelSec = DEFAULT_MIN_MODEL_SEC, maxModelSec = 15) {
  const src = Number(segmentDurationSec)
  const minD = Math.max(1, Number(minModelSec) || DEFAULT_MIN_MODEL_SEC)
  const maxD = Math.max(minD, Number(maxModelSec) || 15)
  if (!Number.isFinite(src) || src <= 0) {
    throw new Error('片段时长必须大于 0')
  }
  if (src < minD) {
    const rawFactor = minD / src
    const slowFactor = Math.min(MAX_SLOW_FACTOR, Number(rawFactor.toFixed(4)))
    const targetModelDuration = Number((src * slowFactor).toFixed(3))
    return {
      sourceDuration: Number(src.toFixed(3)),
      targetModelDuration,
      slowFactor,
      fastBackFactor: Number((1 / slowFactor).toFixed(6)),
      needsSlowdown: true,
      needsTrim: false,
    }
  }
  if (src > maxD) {
    return {
      sourceDuration: Number(src.toFixed(3)),
      targetModelDuration: maxD,
      slowFactor: 1,
      fastBackFactor: 1,
      needsSlowdown: false,
      needsTrim: true,
    }
  }
  return {
    sourceDuration: Number(src.toFixed(3)),
    targetModelDuration: Number(src.toFixed(3)),
    slowFactor: 1,
    fastBackFactor: 1,
    needsSlowdown: false,
    needsTrim: false,
  }
}

/** 构造音频 atempo 链（ffmpeg 单级 atempo 限制 0.5–2.0）。 */
function buildAtempoChain(speedMultiplier) {
  let rem = Number(speedMultiplier)
  if (!Number.isFinite(rem) || rem <= 0 || Math.abs(rem - 1) < 0.001) return ''
  const parts = []
  while (rem < 0.5) {
    parts.push('atempo=0.5')
    rem /= 0.5
  }
  while (rem > 2.0) {
    parts.push('atempo=2.0')
    rem /= 2.0
  }
  if (Math.abs(rem - 1) >= 0.001) parts.push(`atempo=${rem.toFixed(4)}`)
  return parts.join(',')
}

function resolveVideoBuffer(nodeId, user, fsStore) {
  const id = String(nodeId || '').replace(/^video:/i, '').trim()
  if (!id) throw new Error('缺少视频节点 id')
  const node = fsStore.getNode(id)
  if (!node || node.type !== 'file') throw new Error('视频节点不存在')
  if (!fsStore.canReadNode(user, node)) throw new Error('无权访问该视频节点')
  const buffer = fsStore.readBlob(node.id)
  if (!buffer || !buffer.length) throw new Error('视频内容为空')
  return { node, buffer }
}

function tempFile(prefix, ext = '.mp4') {
  return path.join(os.tmpdir(), `rasgo-cw-${prefix}-${randomUUID().slice(0, 8)}${ext}`)
}

function safeUnlink(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p) } catch { /* ignore */ }
}

async function handlePrepareClip(req, res, { fsStore }) {
  const srcPath = tempFile('src')
  const outPath = tempFile('prep')
  try {
    const body = req.body || {}
    const { buffer } = resolveVideoBuffer(body.videoNodeId, req.auth.user, fsStore)
    const start = Math.max(0, Number(body.startSec) || 0)
    const end = Number(body.endSec)
    if (!Number.isFinite(end) || end <= start) {
      return res.status(400).json({ error: { message: '片段区间无效' } })
    }
    const minModelSec = Math.max(1, Number(body.minModelSec) || DEFAULT_MIN_MODEL_SEC)
    const maxModelSec = Math.max(minModelSec, Number(body.maxModelSec) || 15)
    const duration = end - start
    const alignment = computeSpeedAlignment(duration, minModelSec, maxModelSec)

    fs.writeFileSync(srcPath, buffer)
    const probe = await mediaFfmpeg.probeMediaFile(srcPath)
    const hasAudio = Boolean(probe && probe.hasAudio)
    const clipDur = Math.min(duration, alignment.targetModelDuration)

    const args = ['-y', '-ss', start.toFixed(3), '-i', srcPath, '-t', (alignment.needsSlowdown ? duration : clipDur).toFixed(3)]
    if (alignment.needsSlowdown) {
      args.push('-vf', `setpts=${alignment.slowFactor.toFixed(4)}*PTS`)
      if (hasAudio) {
        const atempo = buildAtempoChain(1 / alignment.slowFactor)
        if (atempo) args.push('-af', atempo)
      }
    }
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p')
    if (hasAudio) args.push('-c:a', 'aac', '-b:a', '128k')
    else args.push('-an')
    args.push('-movflags', '+faststart', outPath)

    await mediaFfmpeg.runFfmpeg(args)
    const outBuf = fs.readFileSync(outPath)
    const { persistGeneratedMedia } = require('./generate')
    const saved = await persistGeneratedMedia({
      user: req.auth.user,
      buffer: outBuf,
      mime: 'video/mp4',
      prompt: `cw-prep ${start.toFixed(1)}s-${end.toFixed(1)}s`,
      canvasProjectId: body.canvasProjectId || null,
      prefix: 'cw-prep',
    })
    res.json({ ok: true, ...saved, alignment, hasAudio })
  } catch (e) {
    res.status(400).json({ error: { message: String(e.message || e) } })
  } finally {
    safeUnlink(srcPath)
    safeUnlink(outPath)
  }
}

async function handleRestoreClip(req, res, { fsStore }) {
  const genPath = tempFile('gen')
  const origPath = tempFile('orig')
  const outPath = tempFile('restore')
  try {
    const body = req.body || {}
    const { buffer: genBuf } = resolveVideoBuffer(body.generatedNodeId, req.auth.user, fsStore)
    const { buffer: origBuf } = resolveVideoBuffer(body.originalVideoNodeId, req.auth.user, fsStore)
    const start = Math.max(0, Number(body.startSec) || 0)
    const end = Number(body.endSec)
    if (!Number.isFinite(end) || end <= start) {
      return res.status(400).json({ error: { message: '原片段区间无效' } })
    }
    const targetDuration = end - start
    const genDuration = Number(body.generatedDurationSec) || 0

    fs.writeFileSync(genPath, genBuf)
    fs.writeFileSync(origPath, origBuf)
    const genProbe = await mediaFfmpeg.probeMediaFile(genPath)
    const origProbe = await mediaFfmpeg.probeMediaFile(origPath)
    const actualGenDur = genDuration > 0 ? genDuration : Number(genProbe?.duration || targetDuration)
    const ptsFactor = Math.max(0.125, Math.min(8, targetDuration / Math.max(0.1, actualGenDur)))
    const hasOrigAudio = Boolean(origProbe && origProbe.hasAudio)

    const args = ['-y', '-i', genPath]
    if (hasOrigAudio) {
      args.push('-ss', start.toFixed(3), '-t', targetDuration.toFixed(3), '-i', origPath)
    }
    args.push('-filter_complex', `[0:v]setpts=${ptsFactor.toFixed(6)}*PTS[v]`)
    args.push('-map', '[v]')
    if (hasOrigAudio) args.push('-map', '1:a:0?')
    args.push('-t', targetDuration.toFixed(3))
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p')
    if (hasOrigAudio) args.push('-c:a', 'aac', '-b:a', '128k', '-shortest')
    else args.push('-an')
    args.push('-movflags', '+faststart', outPath)

    await mediaFfmpeg.runFfmpeg(args)
    const outBuf = fs.readFileSync(outPath)
    const { persistGeneratedMedia } = require('./generate')
    const saved = await persistGeneratedMedia({
      user: req.auth.user,
      buffer: outBuf,
      mime: 'video/mp4',
      prompt: `cw-restore ${start.toFixed(1)}s-${end.toFixed(1)}s`,
      canvasProjectId: body.canvasProjectId || null,
      prefix: 'cw-restore',
    })
    res.json({ ok: true, ...saved, targetDuration: Number(targetDuration.toFixed(3)), ptsFactor: Number(ptsFactor.toFixed(4)), audioRestored: hasOrigAudio })
  } catch (e) {
    res.status(400).json({ error: { message: String(e.message || e) } })
  } finally {
    safeUnlink(genPath)
    safeUnlink(origPath)
    safeUnlink(outPath)
  }
}

module.exports = {
  computeSpeedAlignment,
  buildAtempoChain,
  handlePrepareClip,
  handleRestoreClip,
}
