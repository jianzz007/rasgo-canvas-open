'use strict'

// 音视频媒体任务：探测 / 视频裁剪 / 音频裁剪 / 提取音轨 / 逐帧拉片。
// 全部走 generationJobs（提交 → 轮询 POST /api/canvas/query-generation，复用同一张任务表：
// 属主校验、取消、10 分钟看门狗都是现成的），产物一律服务端直落画布资产、只回引用。
//
// 惰性 require fsStore / generate：本模块在 index.js 启动时加载没问题，但校验脚本也会
// require 它 —— fsStore 链上会打开 data/ccs.db，3230 常驻时并发打开必撞 `database is locked`
//（server/h3Sizes.js 拆分的同一教训）。mediaFfmpeg 本身就不依赖库层，顶层 require 无妨。

const mediaFfmpeg = require('./mediaFfmpeg')
const shotDetector = require('./shotDetector')

function str(value) {
  return typeof value === 'string' ? value : String(value || '')
}

function fail(res, error, code = 400) {
  res.status(code).json({ ok: false, error: str(error && error.message ? error.message : error) })
}

function ok(res, data) {
  res.json({ ok: true, ...data })
}

const VIDEO_EXT_BY_MIME = [
  [/webm/i, '.webm'],
  [/mp4|octet-stream/i, '.mp4'],
]
const AUDIO_EXT_BY_CODEC = [
  { pattern: /^aac$/i, ext: '.m4a', mime: 'audio/mp4' },
  { pattern: /^mp3$/i, ext: '.mp3', mime: 'audio/mpeg' },
  { pattern: /^opus$/i, ext: '.opus', mime: 'audio/ogg' },
]

function audioTargetFor(codec) {
  return AUDIO_EXT_BY_CODEC.find((item) => item.pattern.test(String(codec || ''))) || { ext: '.m4a', mime: 'audio/mp4' }
}

function extForMime(mime, fallback = '.mp4') {
  const hit = VIDEO_EXT_BY_MIME.find(([pattern]) => pattern.test(String(mime || '')))
  return hit ? hit[1] : fallback
}

/** 读源媒体节点：属主校验照抄参考图解析的口径（getNode + canReadNode，缺一不可）。 */
function resolveSourceMedia(nodeId, user) {
  const fsStore = require('./fsStore')
  // 兼容前端传 storageKey 全串（video:<id>）——剥前缀后才是 fs_nodes 的 id。
  const normalizedId = String(nodeId || '').replace(/^(video|audio|image):/i, '').trim()
  const node = fsStore.getNode(normalizedId)
  if (!node || node.type !== 'file') throw new Error('媒体节点不存在')
  if (!fsStore.canReadNode(user, node)) throw new Error('没有该媒体的访问权限')
  const buffer = fsStore.readBlob(node.id)
  if (!buffer || !buffer.length) throw new Error('媒体内容缺失')
  return { node, buffer, ext: extForMime(node.mime) }
}

/** 产物落盘：直接复用 generate.js 的 persist 家族（目录、命名、探测尺寸同一套口径）。 */
async function persistOutput({ user, canvasProjectId, buffer, mime, kind, prompt = null }) {
  const { persistGeneratedMedia } = require('./generate')
  return persistGeneratedMedia({ user, buffer, mime, prompt, canvasProjectId, prefix: kind })
}

/** 提交任务前的预检：ffmpeg 缺失要在提交时就报错，不能让用户领到一个注定失败的任务。 */
function assertFfmpegReady() {
  mediaFfmpeg.assertFfmpegAvailable()
}

function parseRange(body) {
  const startMs = Math.max(0, Math.round(Number(body.startMs) || 0))
  const endMs = Math.round(Number(body.endMs) || 0)
  if (endMs - startMs < 200) throw new Error('裁剪区间太短（至少 0.2 秒）')
  if (endMs - startMs > 6 * 60 * 60 * 1000) throw new Error('裁剪区间过长')
  return { startMs, durationSec: (endMs - startMs) / 1000 }
}

// ─── 探测 ──────────────────────────────────────────────────────────────────

async function handleProbe(req, res) {
  try {
    const user = req.auth.user
    const { node, buffer, ext } = resolveSourceMedia(req.body && req.body.nodeId, user)
    if (!mediaFfmpeg.ffprobeAvailable()) {
      // 前端裁剪弹窗靠它区分「没探测到」与「服务端没装」。
      return fail(res, '服务端未安装 ffprobe（node scripts/ensure-ffmpeg.cjs 可安装）', 501)
    }
    const inputPath = mediaFfmpeg.writeTempFile(buffer, ext)
    try {
      const probed = await mediaFfmpeg.probeMediaFile(inputPath)
      if (!probed) return fail(res, '无法从该文件读到媒体信息（可能不是音视频）', 400)
      ok(res, { ...probed, mime: node.mime, bytes: buffer.length })
    } finally {
      mediaFfmpeg.cleanupTempFile(inputPath)
    }
  } catch (error) {
    fail(res, error, 400)
  }
}

// ─── 裁剪 / 提取音轨 ───────────────────────────────────────────────────────

function submitMediaJob(req, res, run, timeoutMs = 10 * 60 * 1000, meta = null) {
  try {
    const user = req.auth.user
    const body = req.body || {}
    // 预检放在提交前：节点不存在 / 无权限 / ffmpeg 缺失 / 区间非法，都应该是同步 HTTP 错误，
    // 不该变成一个「注定失败的已登记任务」（与 comfyGeneratePreflight 同一原则）。
    resolveSourceMedia(body.nodeId, user)
    assertFfmpegReady()
    const generationJobs = require('./generationJobs')
    // meta：使用统计事件（2026-11-14），随任务终态记 usage_events —— 成败都记。
    const job = generationJobs.submitGenerationJob(user, run, timeoutMs, { meta })
    ok(res, { created: Date.now(), taskId: job.id, pollIntervalMs: 3000 })
  } catch (error) {
    fail(res, error, 400)
  }
}

/** 视频裁剪：精确到帧的重编码切（libx264 crf18 veryfast）。-c copy 会按关键帧对齐，切出来内容不对。 */
async function runTrimVideo(body, user, signal) {
  const { nodeId, canvasProjectId } = body
  const { startMs, durationSec } = parseRange(body)
  const { buffer, ext } = resolveSourceMedia(nodeId, user)
  const inputPath = mediaFfmpeg.writeTempFile(buffer, ext)
  const outputPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
  try {
    await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(
      ['-ss', (startMs / 1000).toFixed(3), '-i', inputPath, '-t', durationSec.toFixed(3),
        '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-y', outputPath],
      { signal },
    ))
    const fs = require('fs')
    const output = fs.readFileSync(outputPath)
    if (!output.length) throw new Error('裁剪产物为空')
    const persisted = await persistOutput({ user, canvasProjectId, buffer: output, mime: 'video/mp4', kind: 'clip' })
    if (!persisted) throw new Error('裁剪产物落盘失败')
    return { kind: 'video', serverMedia: persisted }
  } finally {
    mediaFfmpeg.cleanupTempFile(inputPath)
    mediaFfmpeg.cleanupTempFile(outputPath)
  }
}

/** 音频裁剪：优先流复制（保真，逐位不动原字节），容器不认再退 AAC 重编码。 */
async function runTrimAudio(body, user, signal) {
  const { nodeId, canvasProjectId } = body
  const { startMs, durationSec } = parseRange(body)
  const { buffer, ext } = resolveSourceMedia(nodeId, user)
  const inputPath = mediaFfmpeg.writeTempFile(buffer, ext)
  try {
    const probed = await mediaFfmpeg.probeMediaFile(inputPath)
    const target = audioTargetFor(probed && probed.audioCodec)
    const outputPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), target.ext)
    try {
      const copyArgs = ['-i', inputPath, '-ss', (startMs / 1000).toFixed(3), '-t', durationSec.toFixed(3), '-c', 'copy', '-y', outputPath]
      try {
        await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(copyArgs, { signal }))
      } catch (copyError) {
        // 流复制对部分容器/编码组合会失败（如 mp4 里的 opus），退重编码而不是让用户失败。
        await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(
          ['-i', inputPath, '-ss', (startMs / 1000).toFixed(3), '-t', durationSec.toFixed(3), '-c:a', 'aac', '-b:a', '192k', '-y', outputPath],
          { signal },
        ))
      }
      const output = require('fs').readFileSync(outputPath)
      if (!output.length) throw new Error('裁剪产物为空')
      const persisted = await persistOutput({ user, canvasProjectId, buffer: output, mime: target.mime, kind: 'audclip' })
      if (!persisted) throw new Error('裁剪产物落盘失败')
      return { kind: 'audio', serverMedia: persisted }
    } finally {
      mediaFfmpeg.cleanupTempFile(outputPath)
    }
  } finally {
    mediaFfmpeg.cleanupTempFile(inputPath)
  }
}

/**
 * 提取音轨：整条（不裁剪）。无音轨是显式错误，不静默产出空文件。
 * format：original=按源编码流复制（默认，不重编码）；mp3=libmp3lame VBR；wav=PCM 16bit（体积约 11MB/分钟）。
 */
async function runExtractAudio(body, user, signal) {
  const { nodeId, canvasProjectId } = body
  const format = String(body.format || 'original').toLowerCase()
  const { buffer, ext } = resolveSourceMedia(nodeId, user)
  const inputPath = mediaFfmpeg.writeTempFile(buffer, ext)
  try {
    const probed = await mediaFfmpeg.probeMediaFile(inputPath)
    if (!probed) throw new Error('无法读取该视频的媒体信息')
    if (!probed.hasAudio) throw new Error('这条视频没有音轨')
    let target
    let audioArgs
    if (format === 'mp3') {
      target = { ext: '.mp3', mime: 'audio/mpeg' }
      audioArgs = ['-c:a', 'libmp3lame', '-q:a', '2']
    } else if (format === 'wav') {
      target = { ext: '.wav', mime: 'audio/wav' }
      audioArgs = ['-c:a', 'pcm_s16le']
    } else {
      target = audioTargetFor(probed.audioCodec)
    }
    const outputPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), target.ext)
    try {
      try {
        await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(['-i', inputPath, '-vn', ...(audioArgs || ['-c:a', 'copy']), '-y', outputPath], { signal }))
      } catch {
        // 流复制失败才兜底重编码；容器跟着 target 走（mp3/wav 容器装不下 aac）。
        const fallbackArgs = format === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', '192k'] : format === 'wav' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'aac', '-b:a', '192k']
        await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(['-i', inputPath, '-vn', ...fallbackArgs, '-y', outputPath], { signal }))
      }
      const fsStore = require('./fsStore')
      const output = require('fs').readFileSync(outputPath)
      if (!output.length) throw new Error('音轨提取产物为空')
      const persisted = await persistOutput({ user, canvasProjectId, buffer: output, mime: target.mime, kind: 'audio' })
      if (!persisted) throw new Error('音轨落盘失败')
      return { kind: 'audio', serverMedia: persisted }
    } finally {
      mediaFfmpeg.cleanupTempFile(outputPath)
    }
  } finally {
    mediaFfmpeg.cleanupTempFile(inputPath)
  }
}

// ─── 逐帧拉片 ──────────────────────────────────────────────────────────────

const SENSITIVITY_MULTIPLIER = { loose: 4.5, standard: 3, strict: 1.8 }

/**
 * 一次拉片任务：低清流式解码 → 切镜检测 → 每镜头「原分辨率代表帧 + 精确切片段」→ 整条音轨。
 * 检测用 5fps/256px 的低清流（快、够定位切点），交付物（帧/片段）用原分辨率另切。
 */
async function runAnalyzeShots(body, user, signal) {
  const { nodeId, canvasProjectId } = body
  const sensitivity = SENSITIVITY_MULTIPLIER[body.sensitivity] || SENSITIVITY_MULTIPLIER.standard
  const minShotSeconds = Math.max(0.4, Number(body.minShotSeconds) || 1)
  const maxShots = Math.min(120, Math.max(2, Number(body.maxShots) || 60))
  const { buffer, ext } = resolveSourceMedia(nodeId, user)
  const inputPath = mediaFfmpeg.writeTempFile(buffer, ext)
  try {
    const probed = await mediaFfmpeg.probeMediaFile(inputPath)
    if (!probed || !probed.width) throw new Error('无法读取该视频的画面（可能不是视频）')
    const durationMs = probed.durationMs || 0
    // 解码尺寸：最长边压到 256、保持纵横比（rgb24 不要求偶数，但顺手对齐）。
    const scale = Math.max(1, Math.max(probed.width, probed.height) / shotDetector.SAMPLING.targetHeight)
    const frameWidth = Math.max(2, Math.round(probed.width / scale))
    const frameHeight = Math.max(2, Math.round(probed.height / scale))
    const frameBytes = frameWidth * frameHeight * 3
    const fps = shotDetector.SAMPLING.fps

    // 边解码边算差分：不落帧文件、不整段驻留内存（滚动缓冲只留当前帧）。
    // 每帧顺手收一份 48 bin 直方图签名（每帧 ~0.4KB）—— detectCuts 的反闪帧判定要靠它
    // 区分「闪一下回到原画面」与「真的切走了」。
    const scores = [0]
    const histograms = []
    let pending = Buffer.alloc(0)
    let previousFrame = null
    let decodedFrames = 0
    await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(
      ['-i', inputPath, '-vf', `fps=${fps},scale=${frameWidth}:${frameHeight}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      {
        signal,
        onStdout: (chunk) => {
          pending = Buffer.concat([pending, chunk])
          while (pending.length >= frameBytes) {
            const frame = pending.subarray(0, frameBytes)
            pending = pending.subarray(frameBytes)
            histograms.push(shotDetector.frameHistogram(frame, frameWidth, frameHeight))
            if (previousFrame) scores.push(shotDetector.frameDiffScore(previousFrame, frame, frameWidth, frameHeight))
            previousFrame = Buffer.from(frame)
            decodedFrames += 1
          }
        },
      },
    ))
    if (decodedFrames < 2) throw new Error('解码出的帧太少，无法拉片')
    const cuts = shotDetector.detectCuts(scores, { mode: 'adaptive', sensitivity, minShotSeconds, fps, maxShots, histograms, width: frameWidth, height: frameHeight })
    const shots = shotDetector.cutsToShots(cuts, decodedFrames, durationMs / 1000)
    if (!shots.length) throw new Error('没有切出任何镜头')

    const manifest = await mediaFfmpeg.withFfmpegSlot(async () => {
      const shotEntries = []
      for (const shot of shots) {
        const midSec = Math.min(((shot.startMs + shot.endMs) / 2) / 1000, Math.max(0, durationMs / 1000 - 0.05))
        const framePath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.jpg')
        try {
          await mediaFfmpeg.runFfmpeg(['-ss', midSec.toFixed(3), '-i', inputPath, '-frames:v', '1', '-q:v', '2', '-y', framePath], { signal })
          const fsStore = require('./fsStore')
          const frameBuffer = require('fs').readFileSync(framePath)
          if (!frameBuffer.length) throw new Error(`镜头 ${shot.index} 的代表帧为空`)
          const frameNode = await persistOutput({ user, canvasProjectId, buffer: frameBuffer, mime: 'image/jpeg', kind: `shot${String(shot.index).padStart(2, '0')}` })
          if (frameNode) {
            // persist 的图片分支不探测尺寸（那是 sharp/ffprobe 的图片口径），而代表帧与源视频同分辨率
            // —— 直接用已探测的源尺寸覆写，前端 fitNodeSize 就能按真实比例落格子。
            frameNode.width = probed.width
            frameNode.height = probed.height
          }
          const clipPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
          try {
            await mediaFfmpeg.runFfmpeg(
              ['-ss', (shot.startMs / 1000).toFixed(3), '-i', inputPath, '-t', ((shot.endMs - shot.startMs) / 1000).toFixed(3),
                '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-y', clipPath],
              { signal },
            )
            const clipBuffer = require('fs').readFileSync(clipPath)
            if (!clipBuffer.length) throw new Error(`镜头 ${shot.index} 的切片段为空`)
            const clipNode = await persistOutput({ user, canvasProjectId, buffer: clipBuffer, mime: 'video/mp4', kind: `shotclip${String(shot.index).padStart(2, '0')}` })
            shotEntries.push({
              index: shot.index,
              startMs: shot.startMs,
              endMs: shot.endMs,
              frame: frameNode,
              clip: clipNode,
            })
          } finally {
            mediaFfmpeg.cleanupTempFile(clipPath)
          }
        } finally {
          mediaFfmpeg.cleanupTempFile(framePath)
        }
      }
      return shotEntries
    })

    let audioNode = null
    if (probed.hasAudio) {
      const target = audioTargetFor(probed.audioCodec)
      const audioPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), target.ext)
      try {
        try {
          await mediaFfmpeg.runFfmpeg(['-i', inputPath, '-vn', '-c:a', 'copy', '-y', audioPath], { signal })
        } catch {
          await mediaFfmpeg.runFfmpeg(['-i', inputPath, '-vn', '-c:a', 'aac', '-b:a', '192k', '-y', audioPath], { signal })
        }
        const audioBuffer = require('fs').readFileSync(audioPath)
        if (audioBuffer.length) {
          audioNode = await persistOutput({ user, canvasProjectId, buffer: audioBuffer, mime: target.mime, kind: 'soundtrack' })
        }
      } finally {
        mediaFfmpeg.cleanupTempFile(audioPath)
      }
    }

    return {
      kind: 'shotAnalysis',
      durationMs,
      videoWidth: probed.width,
      videoHeight: probed.height,
      shots: manifest,
      audioNode,
    }
  } finally {
    mediaFfmpeg.cleanupTempFile(inputPath)
  }
}

// ─── 裁剪预览资源（波形 / 胶片条）──────────────────────────────────────────
// 裁剪弹窗的时间轴背景：音频出整条波形 PNG（showwavespic），视频出胶片缩略条（tile）。
// 按「节点 id + 字节数 + 时长 + 类型」做缓存键落 data/cache/trim-assets/ —— 内容一变键就变，
// 不会串；同一内容只跑一次 ffmpeg。生成失败让前端退回纯色时间轴（增强项，不当错误弹）。

const TRIM_ASSET_KINDS = new Set(['waveform', 'filmstrip'])

function trimAssetCachePath(key) {
  const path = require('path')
  return require('./dataDir.js').dataPath('cache', 'trim-assets', `${key}.png`)
}

function waveformFfmpegArgs(inputPath, outPath) {
  // 先并到单声道再画；蓝色（产品已在用的强调色 #2f80ff 一族）波形在深色时间轴上
  // 做彩色背景层，区间外靠压暗遮罩降亮度。
  return ['-i', inputPath, '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=1600x256:colors=#60a5fa', '-frames:v', '1', '-y', outPath]
}

function filmstripFfmpegArgs(durationMs, inputPath, outPath) {
  const durationSec = Math.max(1, durationMs / 1000)
  // 每格约 2s、至少 6 格（短片才有东西可看）、封顶 16 格（长图别太夸张）。
  const tiles = Math.min(16, Math.max(6, Math.round(durationSec / 2)))
  const fps = (tiles / durationSec).toFixed(4)
  return ['-i', inputPath, '-vf', `fps=${fps},scale=160:90:force_original_aspect_ratio=increase,crop=160:90,tile=${tiles}x1`, '-frames:v', '1', '-y', outPath]
}

async function handleTrimAssets(req, res) {
  try {
    const user = req.auth.user
    const kind = String((req.body && req.body.kind) || '')
    if (!TRIM_ASSET_KINDS.has(kind)) return fail(res, '未知的预览资源类型', 400)
    const { node, buffer, ext } = resolveSourceMedia(req.body && req.body.nodeId, user)
    if (!mediaFfmpeg.ffmpegAvailable()) return fail(res, '服务端未安装 ffmpeg（node scripts/ensure-ffmpeg.cjs 可安装）', 501)
    const inputPath = mediaFfmpeg.writeTempFile(buffer, ext)
    try {
      const probed = await mediaFfmpeg.probeMediaFile(inputPath)
      if (!probed) return fail(res, '无法从该文件读到媒体信息（可能不是音视频）', 400)
      if (kind === 'waveform' && !probed.hasAudio) return fail(res, '这条媒体没有音轨，画不了波形', 400)
      if (kind === 'filmstrip' && !probed.width) return fail(res, '这条媒体没有画面，切不了缩略条', 400)
      const crypto = require('crypto')
      // v4：波形从琥珀改蓝后的版本号——键里不带版本，旧配色缓存会一直命中。
      const cacheKey = crypto.createHash('sha1').update(`v4|${node.id}|${buffer.length}|${probed.durationMs}|${kind}`).digest('hex')
      const cachePath = trimAssetCachePath(cacheKey)
      let png = null
      try { png = require('fs').readFileSync(cachePath) } catch { /* 未缓存 */ }
      if (!png || !png.length) {
        const outPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.png')
        try {
          const args = kind === 'waveform' ? waveformFfmpegArgs(inputPath, outPath) : filmstripFfmpegArgs(probed.durationMs, inputPath, outPath)
          await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(args, {}))
          png = require('fs').readFileSync(outPath)
          if (!png.length) throw new Error('预览资源生成为空')
          require('fs').mkdirSync(require('path').dirname(cachePath), { recursive: true })
          require('fs').writeFileSync(cachePath, png)
        } finally {
          mediaFfmpeg.cleanupTempFile(outPath)
        }
      }
      res.type('image/png').send(png)
    } finally {
      mediaFfmpeg.cleanupTempFile(inputPath)
    }
  } catch (error) {
    fail(res, error, 400)
  }
}

function handleTrimVideo(req, res) {
  const body = req.body || {}
  submitMediaJob(req, res, (signal) => runTrimVideo(body, req.auth.user, signal), undefined, { kind: 'tool', detail: 'trim-video' })
}

function handleTrimAudio(req, res) {
  const body = req.body || {}
  submitMediaJob(req, res, (signal) => runTrimAudio(body, req.auth.user, signal), undefined, { kind: 'tool', detail: 'trim-audio' })
}

function handleExtractAudio(req, res) {
  const body = req.body || {}
  submitMediaJob(req, res, (signal) => runExtractAudio(body, req.auth.user, signal), undefined, { kind: 'tool', detail: 'extract-audio' })
}

function handleAnalyzeShots(req, res) {
  const body = req.body || {}
  submitMediaJob(req, res, (signal) => runAnalyzeShots(body, req.auth.user, signal), 15 * 60 * 1000, { kind: 'tool', detail: 'analyze-shots' })
}

module.exports = { handleProbe, handleTrimVideo, handleTrimAudio, handleExtractAudio, handleAnalyzeShots, handleTrimAssets }
