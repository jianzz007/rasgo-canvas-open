'use strict'

// 蒙版合成的共享实现（2026-10-25，参考 Toonflow imageInpaint 的本地合成思路）：
// 结果 = 蒙版区域内取生成图、区域外**逐像素就是原图**。
// 动机有二：① 上游对 mask 的执行有随机性（openaiCompat gpt-image-2.5 实测同样输入有时只做
// 低幅度全局重绘，见 2026-09-20 排查）；② 本地/部分渠道根本没有 mask 载体。把「改哪里」的
// 最终决定权从上游收回到本地，无论上游执行与否，区域外都不会被模型污染。
//
// 合成语义（canvas 同款）：overlay = 生成图，其 alpha 被蒙版 alpha 乘断（dest-in）；
// 结果 = 原图为底 + overlay（over）。蒙版按 OpenAI 约定（透明 = 要改的区域）。
// sharp 缺失时原样返回生成图 —— 功能退化为旧行为，绝不因合成挂掉而丢失产物。
//
// 本文件刻意零依赖（只 require sharp，可选）：可被台架脚本直接加载验证，不碰数据库。

let sharp = null
try { sharp = require('sharp') } catch { sharp = null }

async function applyMaskComposite(generatedBuffer, originalBuffer, maskBuffer) {
  if (!sharp || !generatedBuffer || !originalBuffer || !maskBuffer) {
    return { buffer: generatedBuffer, mime: 'image/png', composited: false }
  }
  try {
    const width = (await sharp(generatedBuffer).metadata()).width || (await sharp(originalBuffer).metadata()).width
    const height = (await sharp(generatedBuffer).metadata()).height || (await sharp(originalBuffer).metadata()).height
    if (!width || !height) return { buffer: generatedBuffer, mime: 'image/png', composited: false }
    // 输出格式跟随原图（派生图编码继承原图的项目约定）；原图格式拿不到时回 PNG。
    const originalMeta = await sharp(originalBuffer).metadata()
    const outputMime = originalMeta.format === 'jpeg' ? 'image/jpeg' : originalMeta.format === 'webp' ? 'image/webp' : 'image/png'
    // 纯 raw 逐像素混合：OpenAI 约定蒙版**透明（α=0）= 要重绘的区域**，所以生成图的混合系数是
    // (1−α)：out = 原图 × α + 生成图 × (1−α)。不依赖 sharp 的 composite/joinChannel（两者的
    // alpha 语义实测都不按预期工作），raw 循环是唯一确定性的写法；4K 图也在几十毫秒量级。
    // 软边蒙版（半透明过渡带）自然获得线性混合。
    const [generatedRaw, originalRaw, maskRaw] = await Promise.all([
      sharp(generatedBuffer).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      sharp(originalBuffer).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      sharp(maskBuffer).resize(width, height, { fit: 'fill' }).ensureAlpha().extractChannel('alpha').raw().toBuffer(),
    ])
    const out = Buffer.alloc(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      const keepOriginal = maskRaw[i] / 255
      const source = i * 4
      for (let channel = 0; channel < 3; channel++) {
        out[source + channel] = Math.round(originalRaw.data[source + channel] * keepOriginal + generatedRaw.data[source + channel] * (1 - keepOriginal))
      }
      out[source + 3] = 255
    }
    const encoder = sharp(out, { raw: { width, height, channels: 4 } })
    const composited = outputMime === 'image/jpeg'
      ? await encoder.jpeg({ quality: 95 }).toBuffer()
      : outputMime === 'image/webp'
        ? await encoder.webp({ quality: 95 }).toBuffer()
        : await encoder.png().toBuffer()
    return { buffer: composited, mime: outputMime, composited: true }
  } catch (error) {
    console.error(`[maskComposite] 蒙版合成失败，退回未合成的生成图：${error && error.message ? error.message : error}`)
    return { buffer: generatedBuffer, mime: 'image/png', composited: false }
  }
}

/** data URL → Buffer（本地轨 body.mask 的形态）；非 data:image 前缀返回 null。 */
function maskDataUrlToBuffer(value) {
  const text = String(value || '')
  if (!/^data:image\//i.test(text)) return null
  const commaAt = text.indexOf(',')
  if (commaAt < 0) return null
  try {
    const buffer = Buffer.from(text.slice(commaAt + 1), 'base64')
    return buffer.length ? buffer : null
  } catch {
    return null
  }
}
/**
 * 红色标注引导图 = 原图 + 红色 55% 叠加在蒙版要改的区域上（前端 buildInpaintGuideDataUrl 的
 * 服务端版）。给「上游没有 mask 入参」的分支（小浣熊 / ratio 渠道）用：参考图发
 * [原图, 引导图] + 指令前缀，让任何 i2i 模型理解改哪里；区域外像素由 applyMaskComposite 兜底。
 */
async function buildGuideBuffer(originalBuffer, maskBuffer) {
  if (!sharp || !originalBuffer || !maskBuffer) return null
  try {
    const meta = await sharp(originalBuffer).metadata()
    const width = meta.width
    const height = meta.height
    if (!width || !height) return null
    const [originalRaw, maskRaw] = await Promise.all([
      sharp(originalBuffer).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      sharp(maskBuffer).resize(width, height, { fit: 'fill' }).ensureAlpha().extractChannel('alpha').raw().toBuffer(),
    ])
    const out = Buffer.alloc(width * height * 4)
    const RED = [255, 0, 0]
    const STRENGTH = 0.55
    for (let i = 0; i < width * height; i++) {
      // OpenAI 约定蒙版透明（α=0）= 要改的区域 → 红色叠加系数取 (1−α)，与 applyMaskComposite 同向。
      const alpha = (1 - maskRaw[i] / 255) * STRENGTH
      const source = i * 4
      for (let channel = 0; channel < 3; channel++) {
        out[source + channel] = Math.round(originalRaw.data[source + channel] * (1 - alpha) + RED[channel] * alpha)
      }
      out[source + 3] = 255
    }
    const format = meta.format === 'jpeg' ? 'jpeg' : meta.format === 'webp' ? 'webp' : 'png'
    return sharp(out, { raw: { width, height, channels: 4 } }).toFormat(format).toBuffer()
  } catch (error) {
    console.error(`[maskComposite] 引导图生成失败：${error && error.message ? error.message : error}`)
    return null
  }
}

// Toonflow imageInpaint 的固定指令前缀（前端 canvas-image-inpaint.ts 同一份文案；服务端
// ratio/小浣熊分支在这里拼，前端本地轨在前端拼——两边不会同时拼，见各自的接入说明）。
const INPAINT_INSTRUCTION = '对第一张原图片进行局部重绘。第二张图片是同一原图的标注图，红色涂抹标出了需要修改的区域；红色仅用于指示选区，不要把标注画进结果。只修改标注区域，保留原图的构图、尺寸比例和区域外内容，返回完整图片。'

function buildInpaintPromptServer(prompt) {
  const text = String(prompt || '')
  if (text.includes(INPAINT_INSTRUCTION)) return text
  const trimmed = text.trim()
  return trimmed ? `${INPAINT_INSTRUCTION}

重绘要求：
${trimmed}` : INPAINT_INSTRUCTION
}

module.exports = { applyMaskComposite, maskDataUrlToBuffer, buildGuideBuffer, buildInpaintPromptServer, INPAINT_INSTRUCTION }
