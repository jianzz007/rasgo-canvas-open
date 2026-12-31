'use strict'
// 缩略图生成与磁盘缓存。
//
// 为什么需要：画布节点只显示 ~340px 宽，但列表/画布加载时拉的是 /api/fs/raw/<id> 的**原图**
// （库里平均 1.9MB、最大 25MB）。经隧道访问时一个 20 张图的画布要传近 40MB，这是「打开慢」的主因。
// 这里用 sharp 生成小图并落盘缓存，节点显示走 /api/fs/thumbnail/<id>，只有点开大图预览才拉原图。
//
// 缓存位置：data/thumbs/<id>.webp（与原图同在 data/ 下，备份/迁移时一起走）。
// 失效：原图被覆盖写（PUT /api/fs/raw/:id 同 id）或删除时，调用方显式 invalidate(id)。
const { mkdirSync, existsSync, readFileSync, unlinkSync } = require('node:fs')
const fsp = require('node:fs/promises')
const { join } = require('node:path')
// 缓存目录跟着 DATA_DIR 走（单一事实源 server/dataDir.js），测试实例不会把缩略图写进正式目录。
const { dataPath } = require('./dataDir.js')

let sharp = null
try { sharp = require('sharp') } catch { sharp = null }
let mediaFfmpeg = null
try { mediaFfmpeg = require('./mediaFfmpeg') } catch { mediaFfmpeg = null }

const THUMB_DIR = dataPath('thumbs')
mkdirSync(THUMB_DIR, { recursive: true })

/** 缩略图长边。画布节点宽 340（高分屏 ×2 ≈ 680），取 640 兼顾清晰与体积。 */
const THUMB_MAX_EDGE = 640
/** webp 质量：80 在 640px 下肉眼看不出与原图差异，体积约为原图的 3–8%。 */
const THUMB_QUALITY = 80
/** 远景微缩图（LOD 5%–20% 俯瞰专用）：128px 长边 + q62，单张仅 2–3KB（1500 张总计 ~3.5MB，外网冷开提速 10 倍）。 */
const MICRO_MAX_EDGE = 128
const MICRO_QUALITY = 62
/** 灯箱大图预览档：1600px 长边 + q84 WebP（约 120–250KB，肉眼近乎无损；仅派生缓存，绝不改动原图尺寸与文件）。 */
const PREVIEW_MAX_EDGE = 1600
const PREVIEW_QUALITY = 84
/** sharp 并发编码上限：避免打开含几十张未缓存新图的大画布时同时把内存和 CPU 打满。 */
const MAX_ENCODE_CONCURRENCY = 3

let activeEncodes = 0
const encodeQueue = []
/** 同 id 在途编码合并（singleflight）：画布节点/侧栏/Agent 同时请求同一张图时不重复编码。 */
const inFlight = new Map()
const microInFlight = new Map()
const previewInFlight = new Map()
/** 失效版本号：编码在途时若收到 invalidate(id)，完成后不把旧版本缩略图写回磁盘。 */
const versions = new Map()

function runWithEncodeSlot(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeEncodes += 1
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeEncodes -= 1
          const next = encodeQueue.shift()
          if (next) next()
        })
    }
    if (activeEncodes < MAX_ENCODE_CONCURRENCY) start()
    else encodeQueue.push(start)
  })
}

function currentVersion(id) {
  return versions.get(id) || 0
}

function thumbPath(id) {
  return join(THUMB_DIR, `${id}.webp`)
}

function microThumbPath(id) {
  return join(THUMB_DIR, `${id}.micro.webp`)
}

function previewPath(id) {
  return join(THUMB_DIR, `${id}.preview.webp`)
}

function previewSkipPath(id) {
  return join(THUMB_DIR, `${id}.preview.skip`)
}

/** 「这张不值得出缩略图」的结论文件（零字节），避免每次请求重编码。 */
function skipPath(id) {
  return join(THUMB_DIR, `${id}.skip`)
}

function hasThumbnail(id) {
  return existsSync(thumbPath(id))
}

function readThumbnail(id) {
  const file = thumbPath(id)
  return existsSync(file) ? readFileSync(file) : null
}

/**
 * 只看缓存目录里有没有结论（异步），**不需要原图字节**。返回三态：
 * - `Buffer` —— 现成的缩略图，直接吐；
 * - `'skip'` —— 之前已经判定过「这张图不值得/没法出缩略图」，别再拿原图重编码一遍；
 * - `null` —— 没有结论，需要读原图去编码。
 * 加 'skip' 这一态的原因：原实现未命中就 sharp 编码，判「不值得」时**不落盘**，
 * 于是同一张图每次请求都重新解码编码一次（解码失败的图更是每次都白烧 CPU）。
 * 调用方据此决定回退原图 —— 与生成失败的处理完全一致，宁可慢不能让图显示不出来。
 */
async function peekCached(id) {
  try {
    return await fsp.readFile(thumbPath(id))
  } catch {
    try {
      await fsp.access(skipPath(id))
      return 'skip'
    } catch {
      return null
    }
  }
}

function encodeAndCache(id, input, sourceSize) {
  const existing = inFlight.get(id)
  if (existing) return existing
  const ver = currentVersion(id)
  const promise = runWithEncodeSlot(async () => {
    // 排队期间可能已被先到的请求或同 id 缓存落盘
    const cached = await peekCached(id)
    if (Buffer.isBuffer(cached)) return cached
    if (cached === 'skip') return null
    try {
      const out = await sharp(input)
        .rotate() // 按 EXIF 方向摆正，否则手机竖拍图缩略图会躺着
        .resize({ width: THUMB_MAX_EDGE, height: THUMB_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: THUMB_QUALITY })
        .toBuffer()
      if (currentVersion(id) !== ver) return null
      // 比原图还大就没意义（极小图重编码反而膨胀）→ 让调用方回退原图，并把结论记下来。
      if (sourceSize > 0 && out.length >= sourceSize) {
        markSkip(id)
        return null
      }
      await fsp.writeFile(thumbPath(id), out).catch(() => { /* 缓存写失败不影响本次返回 */ })
      return out
    } catch {
      if (currentVersion(id) === ver) markSkip(id)
      return null
    }
  }).finally(() => {
    if (inFlight.get(id) === promise) inFlight.delete(id)
  })
  inFlight.set(id, promise)
  return promise
}

/**
 * 取缩略图字节（从磁盘路径直读，不把几十 MB 原图整份读进 JS 堆内存）；
 * 内置同 id 去重 + 并发上限控制。返回 null 时调用方应回退原图。
 */
function getThumbnailFromFile(id, filePath, sourceSize = 0) {
  if (!sharp || !filePath) return Promise.resolve(null)
  return encodeAndCache(id, filePath, Number(sourceSize) || 0)
}

/**
 * 取缩略图字节；缓存未命中则从原图 Buffer 生成并落盘（向后兼容旧调用方）。
 * 返回 null 表示「无法生成」（sharp 缺失 / 不是图片 / 解码失败）—— 调用方应**回退成原图**，
 * 不能因此让图片显示不出来（宁可慢，不能坏）。
 */
function getThumbnail(id, sourceBuffer) {
  if (!sharp || !sourceBuffer || !sourceBuffer.length) return Promise.resolve(null)
  return encodeAndCache(id, sourceBuffer, sourceBuffer.length)
}

async function peekCachedMicro(id) {
  try {
    return await fsp.readFile(microThumbPath(id))
  } catch {
    try {
      await fsp.access(skipPath(id))
      return 'skip'
    } catch {
      return null
    }
  }
}

function encodeMicroAndCache(id, filePath) {
  const existing = microInFlight.get(id)
  if (existing) return existing
  const ver = currentVersion(id)
  const promise = runWithEncodeSlot(async () => {
    const cached = await peekCachedMicro(id)
    if (Buffer.isBuffer(cached)) return cached
    if (cached === 'skip') return null
    try {
      // 优先从已缓存的 640px 缩略图二次降采样（快 5–10 倍、无需解码 25MB 4K 原图），未命中再读原图路径。
      const thumbBuf = await peekCached(id)
      const source = Buffer.isBuffer(thumbBuf) ? thumbBuf : filePath
      if (!source) return null
      const out = await sharp(source)
        .rotate()
        .resize({ width: MICRO_MAX_EDGE, height: MICRO_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: MICRO_QUALITY })
        .toBuffer()
      if (currentVersion(id) !== ver) return null
      await fsp.writeFile(microThumbPath(id), out).catch(() => { /* ignore */ })
      return out
    } catch {
      return null
    }
  }).finally(() => {
    if (microInFlight.get(id) === promise) microInFlight.delete(id)
  })
  microInFlight.set(id, promise)
  return promise
}

function getMicroThumbnailFromFile(id, filePath) {
  if (!sharp || !filePath) return Promise.resolve(null)
  return encodeMicroAndCache(id, filePath)
}

/**
 * 抽取视频首帧生成 640px 封面 WebP 与 128px 远景微缩图（依赖本机 ffmpeg + sharp）。
 * 无 ffmpeg 时直接返回 null（不写 .skip，安装后可立即生效）；解码失败时写 .skip 避免反复启动 ffmpeg。
 */
function getVideoPosterFromFile(id, filePath) {
  if (!sharp || !filePath || !mediaFfmpeg || !mediaFfmpeg.ffmpegAvailable()) return Promise.resolve(null)
  const existing = inFlight.get(id)
  if (existing) return existing
  const ver = currentVersion(id)
  const promise = runWithEncodeSlot(async () => {
    const cached = await peekCached(id)
    if (Buffer.isBuffer(cached)) return cached
    if (cached === 'skip') return null
    try {
      let res = await mediaFfmpeg.runFfmpeg(
        ['-ss', '0.1', '-i', filePath, '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
        { timeoutMs: 12000 },
      ).catch(() => null)
      if (!res || !res.stdout || !res.stdout.length) {
        // 极短视频（<0.1s）回退从第 0 秒抽帧
        res = await mediaFfmpeg.runFfmpeg(
          ['-i', filePath, '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
          { timeoutMs: 12000 },
        )
      }
      if (!res || !res.stdout || !res.stdout.length) {
        if (currentVersion(id) === ver) markSkip(id)
        return null
      }
      const poster = await sharp(res.stdout)
        .resize({ width: THUMB_MAX_EDGE, height: THUMB_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: THUMB_QUALITY })
        .toBuffer()
      if (currentVersion(id) !== ver) return null
      await fsp.writeFile(thumbPath(id), poster).catch(() => { /* ignore */ })
      // 顺手落盘 128px 远景微缩图（LOD 层直接复用）
      try {
        const micro = await sharp(poster)
          .resize({ width: MICRO_MAX_EDGE, height: MICRO_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: MICRO_QUALITY })
          .toBuffer()
        if (currentVersion(id) === ver) {
          await fsp.writeFile(microThumbPath(id), micro).catch(() => { /* ignore */ })
        }
      } catch { /* ignore */ }
      return poster
    } catch {
      if (currentVersion(id) === ver) markSkip(id)
      return null
    }
  }).finally(() => {
    if (inFlight.get(id) === promise) inFlight.delete(id)
  })
  inFlight.set(id, promise)
  return promise
}

async function getVideoMicroFromFile(id, filePath) {
  const cached = await peekCachedMicro(id)
  if (Buffer.isBuffer(cached)) return cached
  if (cached === 'skip') return null
  const poster = await getVideoPosterFromFile(id, filePath)
  if (!poster) return null
  const micro = await peekCachedMicro(id)
  if (Buffer.isBuffer(micro)) return micro
  return encodeMicroAndCache(id, null)
}

function prewarmVideoPoster(id, filePath) {
  if (!id || !filePath) return
  void getVideoPosterFromFile(id, filePath).catch(() => { /* 静默 */ })
}

/**
 * 落盘后后台异步预热双档缩略图（640px + 128px）：
 * 不阻塞生图/上传响应，让刚生成的图片首次进入画布或远景缩略图时直接命中磁盘缓存，消除现算延迟。
 */
function prewarmThumbnails(id, input, sourceSize = 0) {
  if (!sharp || !id || !input) return
  const task = Buffer.isBuffer(input)
    ? getThumbnail(id, input)
    : getThumbnailFromFile(id, input, sourceSize)
  Promise.resolve(task)
    .then((thumbBuf) => {
      if (Buffer.isBuffer(thumbBuf)) return encodeMicroAndCache(id, Buffer.isBuffer(input) ? null : input)
      return null
    })
    .catch(() => { /* 预热失败完全静默，按需路径仍兜底 */ })
}

/** 记下「出不了缩略图」这个结论；写失败无所谓，最坏是下次再编码一遍。 */
function markSkip(id) {
  fsp.writeFile(skipPath(id), '').catch(() => { /* ignore */ })
}

/** 原图内容变了 / 被删了 —— 丢掉对应缓存（含「不值得出图」的结论、微缩图与预览图）并作废在途编码结果。 */
function invalidate(id) {
  versions.set(id, currentVersion(id) + 1)
  inFlight.delete(id)
  microInFlight.delete(id)
  previewInFlight.delete(id)
  for (const file of [thumbPath(id), microThumbPath(id), previewPath(id), previewSkipPath(id), skipPath(id)]) {
    try {
      if (existsSync(file)) unlinkSync(file)
    } catch { /* ignore */ }
  }
}

async function peekCachedPreview(id) {
  try {
    return await fsp.readFile(previewPath(id))
  } catch {
    try {
      await fsp.access(previewSkipPath(id))
      return 'skip'
    } catch {
      return null
    }
  }
}

function getPreviewFromFile(id, filePath, sourceSize = 0) {
  if (!sharp || !id || !filePath) return Promise.resolve(null)
  const existing = previewInFlight.get(id)
  if (existing) return existing
  const ver = currentVersion(id)
  const promise = runWithEncodeSlot(async () => {
    const cached = await peekCachedPreview(id)
    if (Buffer.isBuffer(cached)) return cached
    if (cached === 'skip') return null
    try {
      const out = await sharp(filePath)
        .rotate()
        .resize({ width: PREVIEW_MAX_EDGE, height: PREVIEW_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: PREVIEW_QUALITY })
        .toBuffer()
      if (currentVersion(id) !== ver) return null
      // 只有明显比原图小时才落盘缓存（避免小图反而越转越大）
      if (sourceSize > 0 && out.length >= sourceSize * 0.92) {
        fsp.writeFile(previewSkipPath(id), '').catch(() => {})
        return null
      }
      await fsp.writeFile(previewPath(id), out)
      return out
    } catch {
      fsp.writeFile(previewSkipPath(id), '').catch(() => {})
      return null
    }
  }).finally(() => {
    if (previewInFlight.get(id) === promise) previewInFlight.delete(id)
  })
  previewInFlight.set(id, promise)
  return promise
}

module.exports = {
  getThumbnail,
  getThumbnailFromFile,
  getMicroThumbnailFromFile,
  getPreviewFromFile,
  getVideoPosterFromFile,
  getVideoMicroFromFile,
  peekCached,
  peekCachedMicro,
  peekCachedPreview,
  prewarmThumbnails,
  prewarmVideoPoster,
  invalidate,
  hasThumbnail,
  THUMB_DIR,
  THUMB_MAX_EDGE,
  MICRO_MAX_EDGE,
  PREVIEW_MAX_EDGE,
  MAX_ENCODE_CONCURRENCY,
  sharpAvailable: Boolean(sharp),
}
