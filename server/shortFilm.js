'use strict'
// 最小视频闭环 v2：
//   ① 幻灯片（纯本地 ffmpeg，零花费）：N 图 → 每段 Ken Burns 运镜 → xfade 转场 → 标题/字幕/配乐/比例 → MP4。
//   ② 真动态（i2v，会花钱）：前端逐张串行调用现有视频适配器生成 3s 段 → 本模块 compose 端点把 N 段拼成片。
// 本文件只做 ffmpeg 合成（本地、零上游费用）。真实 i2v 调用在前端（复用 services/api/video.ts），
// 由用户本人触发；实现/自测阶段只用本文件的「占位段」端点做 dryrun，绝不在此发起付费视频请求。
//
// 复用：mediaFfmpeg（runFfmpeg/probe/writeTempFile/withFfmpegSlot）、generationJobs（任务表/取消/看门狗）、
// generate.persistGeneratedMedia（落画布资产）。任务轮询复用 /api/canvas/query-generation。
const fs = require('fs')
const os = require('os')
const path = require('path')
const { randomUUID } = require('crypto')

const mediaFfmpeg = require('./mediaFfmpeg')
const generationJobs = require('./generationJobs')

const MAX_IMAGES = 12
const MAX_FILM_CLIPS = 36
const MIN_IMAGES = 2
const DEFAULT_SECONDS = 3
const MIN_SECONDS = 2
const MAX_SECONDS = 8
const MIN_CLIP_SECONDS = 0.3
const MAX_CLIP_SECONDS = 20
const MIN_SPEED = 0.5
const MAX_SPEED = 2
function clampSpeed(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  return Math.min(MAX_SPEED, Math.max(MIN_SPEED, n))
}
const FPS = 30
const XFADE_DURATION = 0.5
const TASK_TIMEOUT_MS = 8 * 60 * 1000

function fail(res, message, code = 400) { res.status(code).json({ error: { message: String(message || '') } }) }
function ok(res, obj) { res.json({ ok: true, ...obj }) }
function clampSeconds(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_SECONDS
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, n))
}
function clampClipSeconds(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_SECONDS
  return Math.min(MAX_CLIP_SECONDS, Math.max(MIN_CLIP_SECONDS, n))
}
function imageExt(mime) {
  const m = String(mime || '').toLowerCase()
  if (m.includes('png')) return '.png'
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg'
  if (m.includes('webp')) return '.webp'
  if (m.includes('gif')) return '.gif'
  return '.png'
}
function videoExt(mime) {
  const m = String(mime || '').toLowerCase()
  if (m.includes('webm')) return '.webm'
  if (m.includes('quicktime') || m.includes('mov')) return '.mov'
  return '.mp4'
}
function ratioToWH(ratio) {
  if (ratio === '9:16') return { width: 720, height: 1280 }
  if (ratio === '1:1') return { width: 960, height: 960 }
  return { width: 1280, height: 720 }
}

function resolveSource(nodeId, user, kind) {
  const fsStore = require('./fsStore')
  const id = String(nodeId || '').replace(/^(image|video|audio|file):/i, '').trim()
  if (!id) throw new Error('缺少节点 id')
  const node = fsStore.getNode(id)
  if (!node || node.type !== 'file') throw new Error('节点不存在')
  if (!fsStore.canReadNode(user, node)) throw new Error('没有该节点的访问权限')
  const mime = String(node.mime || '')
  if (kind === 'image' && !/^image\//i.test(mime)) throw new Error('所选节点不是图片')
  if (kind === 'video' && !/^video\//i.test(mime)) throw new Error('该节点不是视频')
  if (kind === 'audio' && !/^audio\//i.test(mime)) throw new Error('该节点不是音频')
  const buffer = fsStore.readBlob(node.id)
  if (!buffer || !buffer.length) throw new Error('节点内容缺失')
  const ext = kind === 'video' ? videoExt(mime) : kind === 'audio' ? (mime.includes('wav') ? '.wav' : mime.includes('mpeg') || mime.includes('mp3') ? '.mp3' : '.m4a') : imageExt(mime)
  return { node, buffer, ext }
}

async function persistOutput({ user, canvasProjectId, buffer, mime, prompt = null }) {
  const { persistGeneratedMedia } = require('./generate')
  return persistGeneratedMedia({ user, buffer, mime, prompt, canvasProjectId, prefix: 'film' })
}

function filterPath(p) { return String(p).replace(/\\/g, '/').replace(/:/g, '\\:') }
function findFont() {
  const candidates = [
    process.env.RASGO_FONT_PATH || '',
    // Windows
    'C:/Windows/Fonts/msyh.ttc',
    'C:/Windows/Fonts/msyhbd.ttc',
    'C:/Windows/Fonts/simhei.ttf',
    'C:/Windows/Fonts/simsun.ttc',
    'C:/Windows/Fonts/arial.ttf',
    // Linux (Debian / Ubuntu / CentOS)
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    // macOS
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/STHeiti Light.ttc',
  ].filter(Boolean)
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c } catch { /* ignore */ }
  }
  return ''
}
function writeTextFile(text) {
  const p = path.join(os.tmpdir(), `rasgo-film-txt-${randomUUID().slice(0, 8)}.txt`)
  fs.writeFileSync(p, String(text), 'utf8')
  return p
}
function drawtext({ textFile, fontFile, fontSize, yExpr, xExpr = '(w-text_w)/2', color = 'white', borderw = 4, borderColor = 'black@0.8', box = true, enable = '' }) {
  const parts = [
    `drawtext=fontfile='${filterPath(fontFile)}':textfile='${filterPath(textFile)}'`,
    `fontcolor=${color}`, `fontsize=${fontSize}`, `line_spacing=8`,
    `x=${xExpr}`, `y=${yExpr}`,
    `borderw=${borderw}`, `bordercolor=${borderColor}`,
  ]
  if (box) parts.push('box=1', 'boxcolor=black@0.35', 'boxborderw=14')
  if (enable) parts.push(`enable='${enable}'`)
  return parts.join(':')
}

/** 转场名映射（xfade 只认固定几种）；'none' 在这里按硬切近似为极短淡入由调用方兜底。 */
function xfadeName(transition) {
  if (transition === 'slide') return 'slideleft'
  if (transition === 'wipe') return 'wipeleft'
  return 'fade'
}

/** 逐段在时间轴上的起止（考虑每处接缝的 xfade 重叠），用于逐镜字幕精确对齐。 */
function segmentWindows(durations, transition, transitions) {
  const windows = []
  if (!durations.length) return windows
  let acc = 0
  for (let i = 0; i < durations.length; i += 1) {
    const start = acc
    const end = start + durations[i]
    windows.push({ start, end })
    const seamTrans = i < durations.length - 1 ? ((Array.isArray(transitions) && transitions[i]) || transition) : 'none'
    const overlap = seamTrans === 'none' ? 0 : Math.min(XFADE_DURATION, durations[i] * 0.45, (durations[i + 1] || durations[i]) * 0.45)
    acc = Math.max(0, end - overlap)
  }
  return windows
}

function clamp01(v) { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null }

/** 运镜：返回 zoompan 滤镜串（z/x/y 随推/拉/左右移变化）。 */
function zoompanFilter(motion, width, height, seconds) {
  const frames = Math.max(1, Math.round(seconds * FPS))
  const s = `s=${width}x${height}:fps=${FPS}`
  const cy = `y='ih/2-(ih/zoom/2)'`
  if (motion === 'out') return `zoompan=z='max(1.001,1.12-0.0009*on)':x='iw/2-(iw/zoom/2)':${cy}:d=${frames}:${s}`
  if (motion === 'left') return `zoompan=z='1.08':x='(iw-iw/zoom)*(1-on/${frames})':${cy}:d=${frames}:${s}`
  if (motion === 'right') return `zoompan=z='1.08':x='(iw-iw/zoom)*(on/${frames})':${cy}:d=${frames}:${s}`
  return `zoompan=z='min(1.12,1+0.0009*on)':x='iw/2-(iw/zoom/2)':${cy}:d=${frames}:${s}`
}

/** 单张图 → 一段无声、带运镜的 MP4（不做转场/文字，统一交给 composeClips）。 */
async function renderImageClip({ inputPath, outputPath, width, height, seconds, motion, signal }) {
  const vf = [
    `scale=${width}:${height}:force_original_aspect_ratio=increase`,
    `crop=${width}:${height}`,
    zoompanFilter(motion, width, height, seconds),
    'format=yuv420p',
  ].join(',')
  await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(
    ['-i', inputPath, '-vf', vf, '-r', String(FPS), '-t', seconds.toFixed(3), '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-an', '-y', outputPath],
    { signal },
  ))
}

/** 按画幅宽度均衡折行，避免末尾孤字与长行溢出（前后端同口径）。 */
function wrapSubtitleText(text, ratio) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const maxPerLine = ratio === '9:16' ? 12 : ratio === '1:1' ? 18 : 22
  if (clean.length <= maxPerLine) return clean
  const totalLines = Math.max(2, Math.ceil(clean.length / maxPerLine))
  const lines = []
  let rest = clean
  for (let li = 0; li < totalLines - 1 && rest.length > maxPerLine; li += 1) {
    const remainingLines = totalLines - li
    const ideal = Math.min(maxPerLine, Math.ceil(rest.length / remainingLines))
    let split = -1
    for (let d = 0; d <= 3; d += 1) {
      if (ideal + d <= maxPerLine && ideal + d < rest.length && /[，。！？、；：,\.!?;:]/.test(rest[ideal + d - 1])) { split = ideal + d; break }
      if (ideal - d >= 4 && /[，。！？、；：,\.!?;:]/.test(rest[ideal - d - 1])) { split = ideal - d; break }
    }
    if (split <= 0) split = ideal
    while (split < rest.length && /[，。！？、；：,\.!?;:]/.test(rest[split])) split += 1
    lines.push(rest.slice(0, split).trim())
    rest = rest.slice(split).trim()
  }
  if (rest) lines.push(rest)
  return lines.join('\n')
}

/**
 * 把 N 段视频按转场拼成一条成片，可选标题/字幕/画幅裁切构图/精确入出点裁剪/变速/原声与配乐音量。
 * clips: [{ path, duration, trimStart, trimDuration, speed, hasAudio, cropX, cropY, mute }]；transition: 'fade'|'slide'|'wipe'|'none'。
 */
async function composeClips({ clips, width, height, transition, transitions, title, subtitle, subtitleSegments, subtitleStyle, musicPath, keepAudio = true, videoVolume = 1, musicVolume = 0.25, outPath, signal }) {
  if (!clips.length) throw new Error('没有可合成的片段')
  const inputs = []
  for (const clip of clips) {
    const ts = Math.max(0, Number(clip.trimStart) || 0)
    const srcDur = Math.max(MIN_CLIP_SECONDS, Number(clip.trimDuration || clip.duration) || DEFAULT_SECONDS)
    if (ts > 0.01 || clip.applyTrim) {
      inputs.push('-ss', ts.toFixed(3), '-t', srcDur.toFixed(3))
    }
    inputs.push('-i', clip.path)
  }
  if (musicPath) inputs.push('-i', musicPath)

  const parts = []
  for (let i = 0; i < clips.length; i += 1) {
    const cx = clamp01(clips[i].cropX != null ? clips[i].cropX : 0.5)
    const cy = clamp01(clips[i].cropY != null ? clips[i].cropY : 0.5)
    const spd = clampSpeed(clips[i].speed)
    const ptsExpr = Math.abs(spd - 1) > 0.01 ? `,setpts=PTS/${spd.toFixed(4)}` : ''
    parts.push(`[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}:'(iw-${width})*${cx.toFixed(4)}':'(ih-${height})*${cy.toFixed(4)}',setsar=1${ptsExpr},fps=${FPS},format=yuv420p[v${i}]`)
  }
  let videoLabel
  const allNone = transition === 'none' && !(Array.isArray(transitions) && transitions.some((t) => t && t !== 'none'))
  if (clips.length === 1) {
    videoLabel = 'v0'
  } else if (allNone) {
    const labels = clips.map((_, i) => `[v${i}]`).join('')
    parts.push(`${labels}concat=n=${clips.length}:v=1:a=0[vc]`)
    videoLabel = 'vc'
  } else {
    const dur = XFADE_DURATION
    let prev = 'v0'
    let acc = clips[0].duration
    for (let i = 1; i < clips.length; i += 1) {
      const name = xfadeName((Array.isArray(transitions) && transitions[i - 1]) || transition)
      const offset = Math.max(0, acc - dur)
      const out = `x${i}`
      parts.push(`[${prev}][v${i}]xfade=transition=${name}:duration=${dur}:offset=${offset.toFixed(3)}[${out}]`)
      prev = out
      acc = acc + clips[i].duration - dur
    }
    videoLabel = prev
  }

  // 标题（居中偏上）+ 字幕（单条或逐段）；样式一次性算出，单条与逐段共用。
  const fontFile = findFont()
  const textFiles = []
  const textFilters = []
  const size = Number(subtitleStyle && subtitleStyle.size) || 30
  let color = String((subtitleStyle && subtitleStyle.color) || 'white')
  // 前端传 hex（#rrggbb）；ffmpeg drawtext 的 fontcolor 用 0xrrggbb 更稳，统一转换。
  if (/^#[0-9a-fA-F]{6}$/.test(color)) color = `0x${color.slice(1)}`
  const stroke = Number(subtitleStyle && subtitleStyle.stroke != null ? subtitleStyle.stroke : 4)
  const pos = String((subtitleStyle && subtitleStyle.position) || 'bottom')
  // 自由位置（归一化中心 0~1）优先；否则回退到 顶部/居中/底部 预设。
  const nx = subtitleStyle && subtitleStyle.x != null ? clamp01(subtitleStyle.x) : null
  const ny = subtitleStyle && subtitleStyle.y != null ? clamp01(subtitleStyle.y) : null
  let xExpr = '(w-text_w)/2'
  let yExpr = 'h-text_h-h*0.10'
  if (nx !== null && ny !== null) {
    xExpr = `w*${nx.toFixed(4)}-text_w/2`
    yExpr = `h*${ny.toFixed(4)}-text_h/2`
  } else if (pos === 'top') {
    yExpr = 'h*0.12'
  } else if (pos === 'center') {
    yExpr = '(h-text_h)/2'
  }
  if (fontFile && title) {
    const tf = writeTextFile(title)
    textFiles.push(tf)
    textFilters.push(drawtext({ textFile: tf, fontFile, fontSize: 46, yExpr: 'h*0.08', color: 'white', borderw: 5, borderColor: 'black@0.85' }))
  }
  if (fontFile && subtitle) {
    const tf = writeTextFile(subtitle)
    textFiles.push(tf)
    textFilters.push(drawtext({ textFile: tf, fontFile, fontSize: size, yExpr, xExpr, color, borderw: stroke, borderColor: 'black@0.85' }))
  }
  // 逐镜字幕：按画幅均衡折行后写入 textfile，按段起止 enable 显示
  const ratioKey = width < height ? '9:16' : width === height ? '1:1' : '16:9'
  if (fontFile && Array.isArray(subtitleSegments)) {
    for (const seg of subtitleSegments) {
      const text = wrapSubtitleText(String((seg && seg.text) || ''), ratioKey)
      if (!text) continue
      const tf = writeTextFile(text)
      textFiles.push(tf)
      const enable = `between(t,${Number(seg.start).toFixed(3)},${Number(seg.end).toFixed(3)})`
      textFilters.push(drawtext({ textFile: tf, fontFile, fontSize: size, yExpr, xExpr, color, borderw: stroke, borderColor: 'black@0.85', enable }))
    }
  }
  if (textFilters.length) {
    parts.push(`[${videoLabel}]${textFilters.join(',')}[vout]`)
    videoLabel = 'vout'
  }

  // 原声音轨处理：保留真实视频对白/音效（静音段或单镜静音补等长静音），支持音量与 BGM 混音
  const vVol = Math.max(0, Math.min(1.5, Number.isFinite(Number(videoVolume)) ? Number(videoVolume) : 1))
  const mVol = Math.max(0, Math.min(1.5, Number.isFinite(Number(musicVolume)) ? Number(musicVolume) : 0.25))
  const wantVideoAudio = keepAudio !== false && vVol > 0 && clips.some((c) => Boolean(c.hasAudio) && !c.mute)
  let audioLabel = ''
  if (wantVideoAudio) {
    for (let i = 0; i < clips.length; i += 1) {
      const dur = Math.max(0.1, Number(clips[i].duration) || 3)
      if (clips[i].hasAudio && !clips[i].mute) {
        const spd = clampSpeed(clips[i].speed)
        const tempoExpr = Math.abs(spd - 1) > 0.01 ? `,atempo=${spd.toFixed(4)}` : ''
        parts.push(`[${i}:a]aformat=sample_rates=44100:channel_layouts=stereo${tempoExpr},volume=${vVol.toFixed(2)},atrim=0:${dur.toFixed(3)},apad=whole_dur=${dur.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`)
      } else {
        parts.push(`anullsrc=r=44100:cl=stereo,atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`)
      }
    }
    if (clips.length === 1) {
      audioLabel = 'a0'
    } else if (allNone) {
      const aLabels = clips.map((_, i) => `[a${i}]`).join('')
      parts.push(`${aLabels}concat=n=${clips.length}:v=0:a=1[ac]`)
      audioLabel = 'ac'
    } else {
      const dur = XFADE_DURATION
      let prevA = 'a0'
      for (let i = 1; i < clips.length; i += 1) {
        const outA = `ax${i}`
        parts.push(`[${prevA}][a${i}]acrossfade=d=${dur}:c1=tri:c2=tri[${outA}]`)
        prevA = outA
      }
      audioLabel = prevA
    }
    if (musicPath && mVol > 0) {
      parts.push(`[${clips.length}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${mVol.toFixed(2)}[bgm]`)
      parts.push(`[${audioLabel}][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`)
      audioLabel = 'aout'
    }
  } else if (musicPath && mVol > 0) {
    parts.push(`[${clips.length}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${mVol.toFixed(2)}[bgm]`)
    audioLabel = 'bgm'
  }

  const args = [...inputs, '-filter_complex', parts.join(';'), '-map', `[${videoLabel}]`]
  if (audioLabel) {
    args.push('-map', `[${audioLabel}]`, '-c:a', 'aac', '-b:a', '192k', ...(wantVideoAudio ? [] : ['-shortest']))
  }
  args.push('-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-movflags', '+faststart', '-y', outPath)

  try {
    await mediaFfmpeg.withFfmpegSlot(() => mediaFfmpeg.runFfmpeg(args, { signal }))
  } finally {
    for (const tf of textFiles) { try { fs.unlinkSync(tf) } catch { /* ignore */ } }
  }
}

// ── ① 幻灯片：多图 → 成片 ───────────────────────────────────────────
async function runSlideshowJob({ images, canvasProjectId, prompt, style, signal, user }) {
  if (!mediaFfmpeg.ffmpegAvailable()) throw new Error('服务端未安装 ffmpeg（node scripts/ensure-ffmpeg.cjs 可安装）')
  const { width, height } = ratioToWH(style.ratio)
  const sources = images.map((item) => ({ ...resolveSource(item.nodeId, user, 'image'), seconds: item.seconds }))
  const temps = []
  const clips = []
  try {
    for (const src of sources) {
      const inputPath = mediaFfmpeg.writeTempFile(src.buffer, src.ext)
      const outputPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
      temps.push(inputPath, outputPath)
      await renderImageClip({ inputPath, outputPath, width, height, seconds: src.seconds, motion: style.motion, signal })
      clips.push({ path: outputPath, duration: src.seconds })
    }
    const musicPath = style.musicNodeId ? writeTempFile2(resolveSource(style.musicNodeId, user, 'audio'), temps) : ''
    const outPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
    temps.push(outPath)
    await composeClips({ clips, width, height, transition: style.transition, title: style.title, subtitle: style.subtitle, subtitleStyle: style.subtitleStyle, musicPath, outPath, signal })
    const output = fs.readFileSync(outPath)
    if (!output.length) throw new Error('短片合成产物为空')
    const persisted = await persistOutput({ user, canvasProjectId, buffer: output, mime: 'video/mp4', prompt })
    if (!persisted) throw new Error('短片落盘失败')
    return { kind: 'video', serverMedia: persisted }
  } finally {
    for (const p of temps) mediaFfmpeg.cleanupTempFile(p)
  }
}

function writeTempFile2(source, temps) {
  const p = mediaFfmpeg.writeTempFile(source.buffer, source.ext)
  temps.push(p)
  return p
}

// ── ② 占位段（dryrun）：单图 → 3s 段，落成视频节点（免费，仅用于验证串行编排）──
async function runSegmentPlaceholder({ nodeId, seconds, ratio, motion, canvasProjectId, prompt, signal, user }) {
  const src = resolveSource(nodeId, user, 'image')
  const { width, height } = ratioToWH(ratio)
  const temps = []
  try {
    const inputPath = mediaFfmpeg.writeTempFile(src.buffer, src.ext)
    const outputPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
    temps.push(inputPath, outputPath)
    await renderImageClip({ inputPath, outputPath, width, height, seconds, motion: motion || 'in', signal })
    const output = fs.readFileSync(outputPath)
    if (!output.length) throw new Error('占位段产物为空')
    const persisted = await persistOutput({ user, canvasProjectId, buffer: output, mime: 'video/mp4', prompt: prompt || '占位段' })
    if (!persisted) throw new Error('占位段落盘失败')
    return { kind: 'video', serverMedia: persisted }
  } finally {
    for (const p of temps) mediaFfmpeg.cleanupTempFile(p)
  }
}

async function runComposeJob({ clips, canvasProjectId, prompt, style, signal, user }) {
  if (!mediaFfmpeg.ffmpegAvailable()) throw new Error('服务端未安装 ffmpeg（node scripts/ensure-ffmpeg.cjs 可安装）')
  const temps = []
  try {
    const resolved = []
    for (const id of clips) {
      const src = resolveSource(id, user, 'video')
      const p = mediaFfmpeg.writeTempFile(src.buffer, src.ext)
      temps.push(p)
      const probed = await mediaFfmpeg.probeMediaFile(p)
      const duration = probed && probed.durationMs ? probed.durationMs / 1000 : 3
      resolved.push({ path: p, duration, hasAudio: Boolean(probed && probed.hasAudio) })
    }
    const { width, height } = style.ratio ? ratioToWH(style.ratio) : (resolved.length ? { width: 1280, height: 720 } : { width: 1280, height: 720 })
    const musicPath = style.musicNodeId ? writeTempFile2(resolveSource(style.musicNodeId, user, 'audio'), temps) : ''
    const outPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
    temps.push(outPath)
    await composeClips({ clips: resolved, width, height, transition: style.transition, title: style.title, subtitle: style.subtitle, subtitleStyle: style.subtitleStyle, musicPath, keepAudio: style.keepAudio, outPath, signal })
    const output = fs.readFileSync(outPath)
    if (!output.length) throw new Error('成片合成产物为空')
    const persisted = await persistOutput({ user, canvasProjectId, buffer: output, mime: 'video/mp4', prompt })
    if (!persisted) throw new Error('成片落盘失败')
    return { kind: 'video', serverMedia: persisted }
  } finally {
    for (const p of temps) mediaFfmpeg.cleanupTempFile(p)
  }
}

// ── ③ 成片导出（工作台）：逐镜图 + 逐镜字幕/运镜/转场 → MP4 ──
async function runFilmExportJob({ items, canvasProjectId, prompt, style, signal, user }) {
  if (!mediaFfmpeg.ffmpegAvailable()) throw new Error('服务端未安装 ffmpeg（node scripts/ensure-ffmpeg.cjs 可安装）')
  const { width, height } = ratioToWH(style.ratio)
  const temps = []
  const clips = []
  const metas = []
  try {
    for (const it of items) {
      const kind = it.kind === 'video' ? 'video' : 'image'
      const src = resolveSource(it.nodeId, user, kind)
      const transition = ['fade', 'slide', 'wipe', 'none'].includes(String(it.transition)) ? String(it.transition) : 'fade'
      const subtitle = String(it.subtitle || '').trim().slice(0, 200)
      if (kind === 'video') {
        // 真视频段：以 ffprobe 实测时长为上界，按前端 trimStart / trimEnd 精确裁剪
        const inputPath = mediaFfmpeg.writeTempFile(src.buffer, src.ext)
        temps.push(inputPath)
        const probed = await mediaFfmpeg.probeMediaFile(inputPath)
        const rawDuration = probed && probed.durationMs ? probed.durationMs / 1000 : clampClipSeconds(it.seconds)
        const trimStart = Math.min(Math.max(0, Number(it.trimStart) || 0), Math.max(0, rawDuration - MIN_CLIP_SECONDS))
        const rawEnd = it.trimEnd != null && Number(it.trimEnd) > 0 ? Number(it.trimEnd) : rawDuration
        const trimEnd = Math.min(rawDuration, Math.max(trimStart + MIN_CLIP_SECONDS, rawEnd))
        const trimDuration = Math.max(MIN_CLIP_SECONDS, trimEnd - trimStart)
        const speed = clampSpeed(it.speed)
        const duration = Math.max(MIN_CLIP_SECONDS, trimDuration / speed)
        const applyTrim = trimStart > 0.01 || trimEnd < rawDuration - 0.02
        clips.push({ path: inputPath, duration, trimStart, trimDuration, speed, applyTrim, hasAudio: Boolean(probed && probed.hasAudio), cropX: it.cropX, cropY: it.cropY, mute: Boolean(it.mute) })
        metas.push({ transition, subtitle, seconds: duration })
      } else {
        const seconds = clampClipSeconds(it.seconds)
        const inputPath = mediaFfmpeg.writeTempFile(src.buffer, src.ext)
        const outputPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
        temps.push(inputPath, outputPath)
        const motion = ['in', 'out', 'left', 'right'].includes(String(it.motion)) ? String(it.motion) : 'in'
        await renderImageClip({ inputPath, outputPath, width, height, seconds, motion, signal })
        clips.push({ path: outputPath, duration: seconds, trimStart: 0, applyTrim: false, hasAudio: false, cropX: it.cropX, cropY: it.cropY, mute: true })
        metas.push({ transition, subtitle, seconds })
      }
    }
    const musicPath = style.musicNodeId ? writeTempFile2(resolveSource(style.musicNodeId, user, 'audio'), temps) : ''
    const transitions = metas.slice(0, -1).map((m) => m.transition)
    const windows = segmentWindows(metas.map((m) => m.seconds), style.transition, transitions)
    const subtitleSegments = metas.map((m, i) => (m.subtitle ? { text: m.subtitle, start: windows[i].start, end: windows[i].end } : null)).filter(Boolean)
    const outPath = mediaFfmpeg.writeTempFile(Buffer.alloc(0), '.mp4')
    temps.push(outPath)
    await composeClips({ clips, width, height, transition: style.transition, transitions, subtitle: style.subtitle, subtitleSegments, subtitleStyle: style.subtitleStyle, musicPath, keepAudio: style.keepAudio, videoVolume: style.videoVolume, musicVolume: style.musicVolume, outPath, signal })
    const output = fs.readFileSync(outPath)
    if (!output.length) throw new Error('成片产物为空')
    const persisted = await persistOutput({ user, canvasProjectId, buffer: output, mime: 'video/mp4', prompt })
    if (!persisted) throw new Error('成片落盘失败')
    return { kind: 'video', serverMedia: persisted }
  } finally {
    for (const p of temps) mediaFfmpeg.cleanupTempFile(p)
  }
}

async function handleFilmExport(req, res) {
  try {
    const user = req.auth && req.auth.user
    if (!user) return fail(res, '没有可用的登录会话', 401)
    const body = req.body || {}
    const raw = Array.isArray(body.images) ? body.images : []
    const items = raw.map((item) => ({
      nodeId: String((item && item.nodeId) || ''),
      kind: String((item && item.kind) || 'image') === 'video' ? 'video' : 'image',
      seconds: clampClipSeconds(item && item.seconds),
      trimStart: item && item.trimStart != null ? Math.max(0, Number(item.trimStart) || 0) : 0,
      trimEnd: item && item.trimEnd != null && Number(item.trimEnd) > 0 ? Number(item.trimEnd) : null,
      speed: clampSpeed(item && item.speed),
      motion: String((item && item.motion) || 'in'),
      transition: String((item && item.transition) || 'fade'),
      subtitle: String((item && item.subtitle) || ''),
      cropX: item && item.cropX != null ? clamp01(item.cropX) : 0.5,
      cropY: item && item.cropY != null ? clamp01(item.cropY) : 0.5,
      mute: Boolean(item && item.mute),
    })).filter((it) => it.nodeId)
    if (items.length < 1) return fail(res, '至少需要一个有画面的镜头', 400)
    if (items.length > MAX_FILM_CLIPS) return fail(res, `一次最多 ${MAX_FILM_CLIPS} 个片段`, 400)
    for (const item of items) resolveSource(item.nodeId, user, item.kind)
    mediaFfmpeg.assertFfmpegAvailable()
    const style = parseStyle(body)
    const canvasProjectId = String(body.canvasProjectId || '')
    const prompt = String(body.title || '成片导出').slice(0, 60)
    const job = generationJobs.submitGenerationJob(user, (signal) => runFilmExportJob({ items, canvasProjectId, prompt, style, signal, user }), TASK_TIMEOUT_MS)
    ok(res, { created: Date.now(), taskId: job.id, pollIntervalMs: 2000, count: items.length })
  } catch (error) { fail(res, error, 400) }
}

function parseStyle(body) {
  const transition = ['fade', 'slide', 'wipe', 'none'].includes(String(body.transition)) ? String(body.transition) : 'fade'
  const motion = ['in', 'out', 'left', 'right'].includes(String(body.motion)) ? String(body.motion) : 'in'
  const ratio = ['16:9', '9:16', '1:1'].includes(String(body.ratio)) ? String(body.ratio) : '16:9'
  const ss = body.subtitleStyle || {}
  return {
    transition, motion, ratio,
    title: String(body.title || '').trim().slice(0, 60),
    subtitle: String(body.subtitle || '').trim().slice(0, 120),
    subtitleStyle: { size: Number(ss.size) || 30, color: String(ss.color || 'white'), stroke: ss.stroke != null ? Number(ss.stroke) : 4, position: ['top', 'center', 'bottom'].includes(String(ss.position)) ? String(ss.position) : 'bottom', x: ss.x != null ? clamp01(ss.x) : null, y: ss.y != null ? clamp01(ss.y) : null },
    musicNodeId: String(body.musicNodeId || '').trim(),
    keepAudio: body.keepAudio !== false,
    videoVolume: body.videoVolume != null ? Math.max(0, Math.min(1.5, Number(body.videoVolume))) : 1,
    musicVolume: body.musicVolume != null ? Math.max(0, Math.min(1.5, Number(body.musicVolume))) : 0.25,
  }
}

// ── 路由 ─────────────────────────────────────────────────────────────
async function handleCreate(req, res) {
  try {
    const user = req.auth && req.auth.user
    if (!user) return fail(res, '没有可用的登录会话', 401)
    const body = req.body || {}
    const raw = Array.isArray(body.images) ? body.images : []
    const images = raw.map((item) => {
      if (typeof item === 'string') return { nodeId: item, seconds: clampSeconds(body.seconds) }
      return { nodeId: String(item && item.nodeId || ''), seconds: clampSeconds(item && item.seconds != null ? item.seconds : body.seconds) }
    })
    if (images.length < MIN_IMAGES) return fail(res, `请至少选择 ${MIN_IMAGES} 张图片`, 400)
    if (images.length > MAX_IMAGES) return fail(res, `一次最多 ${MAX_IMAGES} 张图片`, 400)
    for (const item of images) resolveSource(item.nodeId, user, 'image')
    mediaFfmpeg.assertFfmpegAvailable()
    const style = parseStyle(body)
    const canvasProjectId = String(body.canvasProjectId || '')
    const prompt = style.title || '短片合成'
    const job = generationJobs.submitGenerationJob(user, (signal) => runSlideshowJob({ images, canvasProjectId, prompt, style, signal, user }), TASK_TIMEOUT_MS)
    ok(res, { created: Date.now(), taskId: job.id, pollIntervalMs: 2000, count: images.length })
  } catch (error) { fail(res, error, 400) }
}

/** dryrun 占位段：同步返回（单图约 1–2 秒），供前端串行编排自测（免费）。 */
async function handleSegment(req, res) {
  try {
    const user = req.auth && req.auth.user
    if (!user) return fail(res, '没有可用的登录会话', 401)
    const body = req.body || {}
    const nodeId = String(body.nodeId || '').trim()
    if (!nodeId) return fail(res, '缺少图片节点', 400)
    mediaFfmpeg.assertFfmpegAvailable()
    const persisted = await runSegmentPlaceholder({ nodeId, seconds: clampSeconds(body.seconds || 3), ratio: String(body.ratio || '16:9'), motion: String(body.motion || 'in'), canvasProjectId: String(body.canvasProjectId || ''), prompt: String(body.prompt || '占位段'), signal: undefined, user })
    ok(res, persisted)
  } catch (error) { fail(res, error, 400) }
}

async function handleCompose(req, res) {
  try {
    const user = req.auth && req.auth.user
    if (!user) return fail(res, '没有可用的登录会话', 401)
    const body = req.body || {}
    const clips = Array.isArray(body.clips) ? body.clips.map((c) => String(c || '').trim()).filter(Boolean) : []
    if (!clips.length) return fail(res, '缺少待合成的片段', 400)
    for (const id of clips) resolveSource(id, user, 'video')
    mediaFfmpeg.assertFfmpegAvailable()
    const style = parseStyle(body)
    const canvasProjectId = String(body.canvasProjectId || '')
    const prompt = style.title || '成片合成'
    const job = generationJobs.submitGenerationJob(user, (signal) => runComposeJob({ clips, canvasProjectId, prompt, style, signal, user }), TASK_TIMEOUT_MS)
    ok(res, { created: Date.now(), taskId: job.id, pollIntervalMs: 2000, count: clips.length })
  } catch (error) { fail(res, error, 400) }
}

module.exports = { handleCreate, handleSegment, handleCompose, handleFilmExport, MAX_IMAGES, MIN_IMAGES, MIN_SECONDS, MAX_SECONDS, DEFAULT_SECONDS }
