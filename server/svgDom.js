'use strict'
// SVG 安全清洗、DOM 解析与基础图层清单工具（移植并精简自 craft-flow svg-dom.mjs，MIT 协议）。
// 使用 @xmldom/xmldom 做真实 XML DOM 解析与序列化，避免正则清洗被属性/实体编码绕过。
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom')

const FORBIDDEN_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'audio',
  'video',
  'animate',
  'set',
])

const ALLOWED_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i
const UNSAFE_CSS_RE = /javascript\s*:|vbscript\s*:|expression\s*\(|@import|url\s*\(\s*['"]?\s*(?!#|data:image\/(?:png|jpeg|jpg|webp|gif);base64,)/i

function isElement(node) {
  return Boolean(node && node.nodeType === 1)
}

function localTag(el) {
  return String(el.localName || el.tagName || '').replace(/^[^:]+:/, '').toLowerCase()
}

function childElements(node) {
  const out = []
  if (!node || !node.childNodes) return out
  for (let i = 0; i < node.childNodes.length; i += 1) {
    const child = node.childNodes[i]
    if (isElement(child)) out.push(child)
  }
  return out
}

function walkElements(root, cb) {
  const stack = [root]
  while (stack.length > 0) {
    const cur = stack.shift()
    if (!isElement(cur)) continue
    cb(cur)
    const kids = childElements(cur)
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      stack.unshift(kids[i])
    }
  }
}

function parseStyleMap(styleText) {
  const map = {}
  const raw = String(styleText || '').trim()
  if (!raw) return map
  for (const part of raw.split(';')) {
    const idx = part.indexOf(':')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (key) map[key] = val
  }
  return map
}

function isSafeHref(value, tag) {
  const s = String(value || '').trim()
  if (!s) return true
  if (s.startsWith('#')) return true
  if (tag === 'image' && ALLOWED_IMAGE_DATA_URL_RE.test(s)) return true
  // 允许内联相对或本站 /api/fs/raw/<id> 资产引用
  if (tag === 'image' && /^\/api\/fs\/raw\/[a-z0-9_-]+$/i.test(s)) return true
  return false
}

function getSvgHref(el) {
  return el.getAttribute('href') || el.getAttribute('xlink:href') || ''
}

function parseSvgDocument(svgXml) {
  const raw = String(svgXml || '').trim()
  if (!raw) throw new Error('SVG 内容为空')
  // 剥离可能的 DOCTYPE / XML 实体声明（防 XXE / Billion Laughs）
  const stripped = raw
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!ENTITY[\s\S]*?>/gi, '')
  const doc = new DOMParser({
    onError: (level, msg) => {
      if (level === 'fatalError') {
        throw new Error(`SVG 解析失败：${String(msg || '').slice(0, 120)}`)
      }
    },
  }).parseFromString(stripped, 'image/svg+xml')
  const svg = doc && doc.documentElement
  if (!svg || localTag(svg) !== 'svg') {
    throw new Error('无效的 SVG 文档：缺少 <svg> 根节点')
  }
  return { doc, svg }
}

function getSvgViewDims(svg) {
  const vb = String(svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
  if (vb.length === 4 && vb.every((n) => Number.isFinite(n)) && vb[2] > 0 && vb[3] > 0) {
    return { width: Math.round(vb[2]), height: Math.round(vb[3]), viewBox: vb.join(' ') }
  }
  const w = parseFloat(svg.getAttribute('width') || '0')
  const h = parseFloat(svg.getAttribute('height') || '0')
  if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
    return { width: Math.round(w), height: Math.round(h), viewBox: `0 0 ${Math.round(w)} ${Math.round(h)}` }
  }
  return { width: 1024, height: 1024, viewBox: '0 0 1024 1024' }
}

function sanitizeStyleText(el, styleText) {
  const map = parseStyleMap(styleText)
  const kept = []
  for (const [k, v] of Object.entries(map)) {
    if (!k || !v) continue
    if (UNSAFE_CSS_RE.test(v)) continue
    kept.push(`${k}: ${v}`)
  }
  if (kept.length) el.setAttribute('style', kept.join('; '))
  else el.removeAttribute('style')
}

function sanitizeStyleTag(el) {
  const css = String(el.textContent || '')
  if (!css.trim()) return
  // 禁止 @import 与危险 url()，保留纯排版/字体/配色规则
  const cleaned = css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/javascript\s*:[^;"')]+/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/url\s*\(\s*(['"]?)(?!#|data:image\/(?:png|jpeg|jpg|webp|gif);base64,)[^)]*\1\s*\)/gi, 'none')
  el.textContent = cleaned
}

function sanitizeSvgTree(svg) {
  const toRemove = []
  walkElements(svg, (el) => {
    if (el === svg) return
    const tag = localTag(el)
    if (FORBIDDEN_TAGS.has(tag)) {
      toRemove.push(el)
      return
    }
    if (tag === 'style') {
      sanitizeStyleTag(el)
    }
    if (!el.attributes) return
    const dropAttrs = []
    for (let i = 0; i < el.attributes.length; i += 1) {
      const attr = el.attributes[i]
      if (!attr) continue
      const name = String(attr.name || '')
      const lower = name.toLowerCase()
      const value = String(attr.value || '')
      if (lower.startsWith('on')) {
        dropAttrs.push(name)
        continue
      }
      if (lower === 'href' || lower.endsWith(':href')) {
        if (!isSafeHref(value, tag)) dropAttrs.push(name)
        continue
      }
      if (lower === 'style') {
        sanitizeStyleText(el, value)
        continue
      }
      if (/javascript\s*:|vbscript\s*:/i.test(value)) {
        dropAttrs.push(name)
      }
    }
    for (const attrName of dropAttrs) el.removeAttribute(attrName)
  })
  for (const node of toRemove) {
    if (node.parentNode) node.parentNode.removeChild(node)
  }
}

/** 清洗 SVG 字符串并保证带有合法命名空间与 viewBox。 */
function sanitizeSvg(svgXml) {
  const { doc, svg } = parseSvgDocument(svgXml)
  sanitizeSvgTree(svg)
  if (!svg.getAttribute('xmlns')) {
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  }
  const dims = getSvgViewDims(svg)
  if (!svg.getAttribute('viewBox')) {
    svg.setAttribute('viewBox', dims.viewBox)
  }
  return new XMLSerializer().serializeToString(doc)
}

function nearestGroupId(el) {
  let cur = el && el.parentNode
  while (cur) {
    if (isElement(cur) && localTag(cur) === 'g') {
      const id = cur.getAttribute('id')
      if (id) return id
    }
    cur = cur.parentNode
  }
  return null
}

function isInsideDefs(el) {
  let cur = el && el.parentNode
  while (cur) {
    if (isElement(cur) && localTag(cur) === 'defs') return true
    cur = cur.parentNode
  }
  return false
}

/** 提取 SVG 的结构化摘要（尺寸、顶层图层、文本节点、内嵌图数量），不返回大体积 Base64。 */
function inspectSvgDocument(svgXml, { maxItems = 60 } = {}) {
  const { svg } = parseSvgDocument(svgXml)
  const dims = getSvgViewDims(svg)
  const groups = []
  const texts = []
  const images = []

  let topIndex = 0
  for (const top of childElements(svg)) {
    const tag = localTag(top)
    if (tag === 'defs' || tag === 'style' || tag === 'title' || tag === 'desc') continue
    if (groups.length >= maxItems) break
    const style = parseStyleMap(top.getAttribute('style'))
    const visible = top.getAttribute('display') !== 'none' && style.display !== 'none'
    groups.push({
      index: topIndex++,
      id: top.getAttribute('id') || null,
      tag,
      visible,
      opacity: top.getAttribute('opacity') || style.opacity || '1',
      transform: top.getAttribute('transform') || '',
      childCount: childElements(top).length,
      previewText: tag === 'text' ? String(top.textContent || '').trim().slice(0, 40) : '',
    })
  }

  let textIndex = 0
  let imageIndex = 0
  walkElements(svg, (el) => {
    if (el === svg || isInsideDefs(el)) return
    const tag = localTag(el)
    const style = parseStyleMap(el.getAttribute('style'))
    const visible = el.getAttribute('display') !== 'none' && style.display !== 'none'
    if (tag === 'text' && texts.length < maxItems) {
      texts.push({
        textIndex: textIndex++,
        id: el.getAttribute('id') || null,
        parentGroupId: nearestGroupId(el),
        text: String(el.textContent || '').trim().slice(0, 240),
        x: el.getAttribute('x') || '',
        y: el.getAttribute('y') || '',
        fontSize: el.getAttribute('font-size') || style['font-size'] || '',
        fontWeight: el.getAttribute('font-weight') || style['font-weight'] || '',
        fontFamily: el.getAttribute('font-family') || style['font-family'] || '',
        fill: el.getAttribute('fill') || style.fill || '',
        opacity: el.getAttribute('opacity') || style.opacity || '1',
        visible,
      })
    } else if (tag === 'image' && images.length < maxItems) {
      const href = getSvgHref(el)
      images.push({
        imageIndex: imageIndex++,
        id: el.getAttribute('id') || null,
        parentGroupId: nearestGroupId(el),
        x: el.getAttribute('x') || '0',
        y: el.getAttribute('y') || '0',
        width: el.getAttribute('width') || '',
        height: el.getAttribute('height') || '',
        isDataUrl: /^data:/i.test(href),
        hrefChars: href.length,
        visible,
      })
    }
  })

  return {
    width: dims.width,
    height: dims.height,
    viewBox: dims.viewBox,
    groupCount: groups.length,
    textCount: texts.length,
    imageCount: images.length,
    groups,
    texts,
    images,
  }
}

module.exports = {
  sanitizeSvg,
  inspectSvgDocument,
  parseSvgDocument,
}
