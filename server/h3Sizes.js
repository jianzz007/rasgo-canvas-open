'use strict'
/**
 * MiniMax-H3 的尺寸/时长映射 —— **纯函数，不碰数据库、不碰网络**。
 *
 * 单独成文件有两个理由：
 *   1. `server/comfyVideo.js` require 了 fsStore/canvasModel（会打开 `data/ccs.db`），
 *      而常驻的 3230 正在写这张库，并发会 `database is locked`（见 AGENTS §3.5.4）。
 *      拆出来之后 `scripts/verify-h3-sizes.cjs` 能直接 require 真模块跑边界，不用抄一份副本。
 *   2. 这些映射是「用户选的档位 → 模型实际收的参数」的唯一权威，边界（NaN、超上限、
 *      非 32 倍数、比例串与像素串混用）值得钉死，不然改一行就得靠真机 GPU 回归。
 */

const FPS = 24
const FRAME_STEP = 17
const FRAME_OFFSET = 5
/** 节点 tooltip 原话：trained range is ~124-362, longer is untested */
const MAX_FRAMES = 362
const MAX_SECONDS = Math.floor(MAX_FRAMES / FPS)
/** 打分器训练过的三个帧数（5.2 / 10.1 / 14.4 秒） */
const TRAINED_FRAMES = [124, 243, 345]

/**
 * 秒数 → 帧数：按 24 fps 折算后**向上**吸附到 17k+5 网格（模型只接受这个网格上的长度），
 * 再夹进训练上限。向上吸附而不是四舍五入，是因为短于请求会让用户拿到比预期短的片子。
 * 单调不减：1→39, 3→73, 5→124, 8→192, 10→243, 14→345, 15→362。
 */
function framesForSeconds(seconds) {
  const s = Math.max(1, Math.min(MAX_SECONDS, Math.floor(Number(seconds) || 5)))
  const k = Math.max(0, Math.ceil((s * FPS - FRAME_OFFSET) / FRAME_STEP))
  return Math.min(k * FRAME_STEP + FRAME_OFFSET, MAX_FRAMES)
}

/**
 * 四张 plan，各带三级尺寸。**第一档逐字等于打分器训练尺寸**（README：1344x768 / 768x1344 /
 * 768x768 / 1024x768 at 5/10/14 s），后两档是它的整数缩放：每边仍是 32 的倍数、纵横比不变
 * —— 节点 `width`/`height` 是 `min=32, step=32`，发非对齐值只会在校验阶段被拒或让 VAE 切块错位。
 *
 * 低档定位是**快速试构图/预览**（像素 0.44× 与 0.25×，更快、显存更松），但在打分器训练外：
 * 节点会自报 `nearest trained size: …`，画质与加速都未实测，交付仍以第一档为准。
 */
const TRAINED_PLANS = [
  { ratio: '16:9', tiers: [[1344, 768], [896, 512], [672, 384]] },
  { ratio: '9:16', tiers: [[768, 1344], [512, 896], [384, 672]] },
  { ratio: '1:1', tiers: [[768, 768], [512, 512], [384, 384]] },
  { ratio: '4:3', tiers: [[1024, 768], [768, 576], [512, 384]] },
]

/** 画布既有的清晰度取值 → 档位序号。认不出的值一律走第一档，不做「大概想要 1080p」这类猜测映射。 */
const QUALITY_TIERS = { '720': 0, '540': 1, '360': 2 }

function planAt(plan, tier, requested, trained) {
  const [width, height] = plan.tiers[tier]
  return { ratio: plan.ratio, width, height, tier, requested, trained }
}

/**
 * `size`（比例串 "16:9" / 像素串 "1280x720" / "auto" / 空）+ `quality` → 实际下发的宽高。
 * `size` 只决定**纵横比**：吸附到最接近的那张 plan，用对数距离，这样 3:4 归到竖版 9:16 而不是 1:1；
 * 分辨率高低由 `quality` 决定 —— 复用画布已有的清晰度控件，不另起概念。
 * `trained` 只有在「比例恰好是训练档」且「第一档」时才为 true。
 */
function resolvePlan(size, quality) {
  const raw = String(size || '').trim()
  const ratio = /^(\d+)\s*:\s*(\d+)$/.exec(raw)
  const pixel = /^(\d+)\s*x\s*(\d+)$/.exec(raw)
  let aspect = null
  if (ratio) aspect = Number(ratio[1]) / Number(ratio[2])
  else if (pixel) aspect = Number(pixel[1]) / Number(pixel[2])
  if (!aspect || !Number.isFinite(aspect) || aspect <= 0) {
    return planAt(TRAINED_PLANS[0], 0, raw || 'auto', true)
  }
  let best = TRAINED_PLANS[0]
  let bestDist = Infinity
  for (const plan of TRAINED_PLANS) {
    const [w, h] = plan.tiers[0]
    const dist = Math.abs(Math.log(aspect / (w / h)))
    if (dist < bestDist) { bestDist = dist; best = plan }
  }
  const tier = QUALITY_TIERS[String(quality || '').trim()]
  const index = tier === undefined ? 0 : tier
  return planAt(best, index, raw, bestDist < 0.02 && index === 0)
}

module.exports = {
  FPS,
  FRAME_STEP,
  FRAME_OFFSET,
  MAX_FRAMES,
  MAX_SECONDS,
  TRAINED_FRAMES,
  TRAINED_PLANS,
  QUALITY_TIERS,
  framesForSeconds,
  resolvePlan,
  planAt,
}
