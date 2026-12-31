'use strict'
// 「宽高比 = auto」在服务端的唯一表示：**归一成空串，调用方据此不发 size 字段**。
//
// 为什么服务端也要管：前端 `resolveRequestSize`（services/api/image.ts）确实已经把 auto 收敛成
// 「不发字段」，但还有三条路会把 `auto` 原样送进来 —— Agent / MCP 桥自己拼的 body、
// 没刷新的旧前端、以及 `handleCanvasGenerate` 那条转发链。以前这三处各自兜底成
// `1:1` / `1024x1024`，等于把用户明确选的 auto 又按回方图（2026-10-08 用户点名全链路改 auto）。
// 反过来，把字符串 "auto" 直接转给通用上游大概率吃 400（gpt-image 的 size 枚举里没有它）。
//
// 刻意**不含**的一条例外：本地 ComfyUI 那条链路仍按既定偏好兜 2K 方图
// （见 generate.js 里 comfyGen.generate 上方的注释）。它不是「按提示词自己决定比例」的模型，
// 省略参数只会落到工作流里写死的尺寸，语义完全不同。
function explicitSize(value) {
  const s = String(value == null ? '' : value).trim()
  if (!s) return ''
  if (s.toLowerCase() === 'auto') return ''
  return s
}

module.exports = { explicitSize }
