'use strict'

// 逐帧拉片的切镜检测（纯函数，无 IO、无依赖 —— 可被校验脚本直接喂合成帧序列单测）。
// 算法按两类证据打分后加权融合（与 Toonflow frameAnalysisNode 同思路，参数按本项目的
// 采样率重调）：
//   75% × 逐像素最大通道差的均值 + 25% × RGB 直方图（每通道 16 bin）L1 差
// 两者都归一到 0~100。逐像素项抓内容位移，直方图项抓色调突变（对光照闪烁敏感）。
// 支持两种模式：adaptive（用滑动窗口中位数估计运动基线，触发阈值 = max(floor, 中位数)×倍率）
// 和 content（绝对阈值）。候选切点要过三道闸：局部峰值、反闪帧、最短镜头时长。

const SAMPLING = {
  /** 解码采样帧率（fps）。拉片检测不需要逐帧 —— 5fps 足够定位 0.2s 级的切点。 */
  fps: 5,
  /** 解码目标高度（最长边）。越小越快，检测精度够用；代表帧另取原分辨率。 */
  targetHeight: 256,
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

/**
 * 相邻两帧的差分分值（0~100）。pixels 是 RGB24 字节序列（宽×高×3）。
 */
function frameDiffScore(prev, next, width, height) {
  const n = width * height
  if (!n || prev.length < n * 3 || next.length < n * 3) return 0
  const binsA = frameHistogram(prev, width, height)
  const binsB = frameHistogram(next, width, height)
  let histL1 = 0
  for (let k = 0; k < 48; k += 1) histL1 += Math.abs(binsA[k] - binsB[k])
  let pixelSum = 0
  for (let i = 0; i < n; i += 1) {
    const offset = i * 3
    const maxDelta = Math.max(Math.abs(prev[offset] - next[offset]), Math.abs(prev[offset + 1] - next[offset + 1]), Math.abs(prev[offset + 2] - next[offset + 2]))
    pixelSum += maxDelta
  }
  const pixelScore = (pixelSum / n / 255) * 100
  // 每帧直方图的总数是 3n（每像素 3 个通道各记 1），L1 上限 6n —— 除错系数会算出 >100 的分值。
  const histScore = (histL1 / (6 * n)) * 100
  return 0.75 * pixelScore + 0.25 * histScore
}

/** 单帧的 48 bin 直方图（每通道 16 bin，未归一化 —— 总数 = 像素数 × 3）。 */
function frameHistogram(pixels, width, height) {
  const n = width * height
  const bins = new Float64Array(48)
  for (let i = 0; i < n; i += 1) {
    const offset = i * 3
    bins[pixels[offset] >> 4] += 1
    bins[16 + (pixels[offset + 1] >> 4)] += 1
    bins[32 + (pixels[offset + 2] >> 4)] += 1
  }
  return bins
}

/** 两帧直方图的归一化距离（0~1）：1 = 画面色调完全翻转，0 = 同一画面。 */
function histogramDistance(a, b, width, height) {
  const n = width * height
  if (!a || !b || !n) return 1
  let sum = 0
  for (let k = 0; k < 48; k += 1) sum += Math.abs(a[k] - b[k])
  return sum / (6 * n)
}

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * 由相邻帧差分序列求切点（帧序号，切点 i 表示「第 i 帧开始是新镜头」）。
 * @param scores number[] scores[i] = 第 i-1 与第 i 帧的分值；scores[0] 恒为 0。
 * @param options
 *   mode: 'adaptive' | 'content'
 *   sensitivity: 阈值倍率（adaptive）或绝对阈值（content 覆盖 defaultThreshold 时）
 *   minShotSeconds: 最短镜头（默认 0.6s）
 *   fps: 采样帧率（默认 SAMPLING.fps）
 *   maxShots: 上限，超出抛错（由调用方给「请调高阈值」的提示）
 *   histograms: 每帧的 48 bin 直方图（frameHistogram 收集）。给了才做反闪帧判定：
 *   两个相邻候选之间「闪完回到原画面」（切点前帧与第二候选帧的直方图几乎一致）时两个都取消。
 */
function detectCuts(scores, options = {}) {
  const fps = options.fps || SAMPLING.fps
  const minShotFrames = Math.max(1, Math.round((options.minShotSeconds ?? 0.6) * fps))
  const adaptive = (options.mode || 'adaptive') === 'adaptive'
  const multiplier = Math.max(1, Number(options.sensitivity ?? 3))
  const absolute = Math.max(1, Number(options.absoluteThreshold ?? 27))
  const windowFrames = Math.max(4, Math.round(1.5 * fps))
  const scoresCopy = scores.slice()
  scoresCopy[0] = 0

  let threshold = absolute
  if (adaptive) {
    // 逐点基线：过去 windowFrames 帧分值的中位数（运动大的片段基线水涨船高），
    // 触发线 = max(4, 基线) × 倍率。4 是地板值 —— 静止画面里微小噪声不该成切点。
    const triggers = scoresCopy.map((_, index) => {
      if (index === 0) return Infinity
      const start = Math.max(1, index - windowFrames)
      const baseline = median(scoresCopy.slice(start, index))
      return Math.max(4, baseline) * multiplier
    })
    const candidates = []
    for (let index = 1; index < scoresCopy.length; index += 1) {
      if (scoresCopy[index] >= triggers[index]) candidates.push(index)
    }
    return finalize(candidates, scoresCopy, { minShotFrames, fps, maxShots: options.maxShots, flashWindowFrames: Math.max(1, Math.round(0.3 * fps)), histograms: options.histograms, width: options.width, height: options.height })
  }
  const candidates = []
  for (let index = 1; index < scoresCopy.length; index += 1) {
    if (scoresCopy[index] >= threshold) candidates.push(index)
  }
  return finalize(candidates, scoresCopy, { minShotFrames, fps, maxShots: options.maxShots, flashWindowFrames: Math.max(1, Math.round(0.3 * fps)), histograms: options.histograms, width: options.width, height: options.height })
}

/** 局部峰值 → 反闪帧 → 最短时长三道闸，并按 maxShots 上限报错。 */
function finalize(candidates, scores, { minShotFrames, fps, maxShots, flashWindowFrames, histograms, width, height }) {
  // ① 反闪帧（先于峰值闸 —— 顺序有讲究：峰值窗口比闪帧窗口宽，若先做峰值，
  //    闪帧对的高分会把邻近真切点挤出峰值窗，随后闪帧对又被取消，真切点就丢了）：
  //    候选对间隔在闪帧窗口内、且「切点前一帧 ↔ 第二候选帧」直方图几乎一致
  //   （闪完回到原画面）—— 这对候选都是同一次闪帧，全部取消。没有直方图签名时跳过这道闸。
  const flashDropped = new Set()
  if (histograms && histograms.length) {
    for (const index of candidates) {
      const partner = candidates.find((other) => other > index && other - index <= flashWindowFrames)
      if (partner === undefined) continue
      const preFrame = histograms[index - 1]
      if (!preFrame) continue
      if (histogramDistance(preFrame, histograms[partner], width, height) < 0.1) {
        flashDropped.add(index)
        flashDropped.add(partner)
      }
    }
  }
  const alive = [...new Set(candidates.filter((index) => !flashDropped.has(index)))].sort((a, b) => a - b)
  // ② 局部峰值：±(minShotFrames/2) 窗口内的**存活候选**中分值最高才保留
  //（与全部帧比分会让已判死的闪帧高分压掉邻近真切点）。
  const peaks = alive.filter((index) => {
    const lo = index - Math.ceil(minShotFrames / 2)
    const hi = index + Math.ceil(minShotFrames / 2)
    return !alive.some((other) => other !== index && other >= lo && other <= hi && scores[other] > scores[index])
  })
  // ③ 最短镜头时长：相邻切点间隔不足时保留分值更高的一方。
  const kept = []
  for (const index of peaks) {
    const previous = kept[kept.length - 1]
    if (previous === undefined) {
      kept.push(index)
      continue
    }
    if (index - previous < minShotFrames) {
      if (scores[index] > scores[previous]) kept[kept.length - 1] = index
      continue
    }
    kept.push(index)
  }
  if (maxShots && kept.length > maxShots) {
    const error = new Error(`检出 ${kept.length} 个切点，超过单次上限 ${maxShots} —— 请调低灵敏度或加大最短镜头时长`)
    error.code = 'TOO_MANY_SHOTS'
    throw error
  }
  return kept
}

/** 切点帧序号 → 镜头区间（秒），末尾补全片终点。 */
function cutsToShots(cuts, totalFrames, durationSec) {
  const boundaries = [0, ...cuts, totalFrames]
  const shots = []
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const startMs = Math.round((boundaries[index] / SAMPLING.fps) * 1000)
    const endMs = Math.round((Math.min(boundaries[index + 1], totalFrames) / SAMPLING.fps) * 1000)
    shots.push({
      index: index + 1,
      startMs,
      endMs: index === boundaries.length - 2 ? Math.round(durationSec * 1000) || endMs : endMs,
    })
  }
  return shots.filter((shot) => shot.endMs > shot.startMs)
}

module.exports = { SAMPLING, frameDiffScore, frameHistogram, histogramDistance, detectCuts, cutsToShots, median }
