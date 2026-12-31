'use strict'
// Rasgo Canvas PS 插件（UXP）：token 即身份，走服务端网关轨生图。
// 计费/功能权限/模型脱敏全部在服务端按 token 对应账号生效，插件无任何特例逻辑。
// 产物不落画布（请求不带 persistCanvasId），只在 PS 里插入为新图层。
//
// ⚠️ UXP 运行时兼容性（0.1.3 教训，改代码前必读）：
//   1. key-value 存储是**全局 localStorage**，不是 `uxp.storage.localStorage`（后者不存在，
//      模块级直接调用会抛 TypeError，整个脚本在最顶部就死掉 —— 0.1.2 的「按钮全失效、
//      胶囊不渲染、无法滚动」全由此而来）。这里统一走 safeStorage 包装，异常降级到内存。
//   2. `require('photoshop')` 延迟到真正插图时再加载，让 UI 与事件先绑定成功。
//   3. 初始化包在 try/catch 里，失败把错误写进面板状态条（远端排障唯一入口）。
//   4. 面板滚动由 index.html 的 .scroll 容器负责（body overflow:hidden）。
//
// 图像设置口径对齐画布 canvas-app/src/components/image-settings-panel.tsx，
// 参数口径对齐 server/aiGateway.js 的 generations handler：
//   size=像素串、resolution=大写 1K/2K/4K、quality 非 auto 才传、n=张数；
//   不做透明背景（主生成轨不透传 background，0.2.1 起面板不再提供该选项）。
const PLUGIN_VERSION = '0.3.22'

const LS_BASE = 'rasgo.baseUrl'
const LS_TOKEN = 'rasgo.token'
const LS_MODEL = 'rasgo.model'
const LS_IMG = 'rasgo.imageSettings'
// 服务地址默认值（测试版/正式版共用一个域名入口）。只在 localStorage 没存过地址时填充，不覆盖用户自填。
const DEFAULT_BASE_URL = 'https://rasgoai.top'
const GEN_TIMEOUT_MS = 150000
const GEN_TIMEOUT_S = GEN_TIMEOUT_MS / 1000

// ── 尺寸常量与换算（与 canvas-app/src/services/api/image.ts 同源）──
const RESOLUTION_LONG_EDGE = { '512': 512, '1k': 1024, '2k': 2048, '4k': 3840, '8k': 7680 }
const DEFAULT_SHORT_SIDE = 1024
const SIZE_STEP = 16
const MIN_PIXELS = 655360
const MAX_PIXELS = 8294400
const MAX_EDGE = 3840
const MAX_PIXELS_8K = 33177600
const MAX_EDGE_8K = 7680
const MAX_RATIO = 3

// 与画布 aspectOptions 一致（3:2 已删 2026-10-27，别加回来）。
const ASPECT_OPTIONS = [
  { value: '1:1', label: '1:1', width: 1024, height: 1024 },
  { value: '2:3', label: '2:3', width: 1024, height: 1536 },
  { value: '4:3', label: '4:3', width: 1360, height: 1024 },
  { value: '3:4', label: '3:4', width: 1024, height: 1360 },
  { value: '16:9', label: '16:9', width: 1824, height: 1024 },
  { value: '9:16', label: '9:16', width: 1024, height: 1824 },
  { value: '21:9', label: '21:9', width: 2384, height: 1024 },
  { value: 'auto', label: 'auto', width: 0, height: 0 },
]
const QUALITY_OPTIONS = ['auto', 'high', 'medium', 'low']
const QUALITY_LABELS = { auto: '自动', high: '高', medium: '中', low: '低' }
const DEFAULT_RESOLUTION_OPTIONS = ['auto', '1k', '2k', '4k']
const ALL_RESOLUTION_OPTIONS = ['auto', '512', '1k', '2k', '4k', '8k']
const RESOLUTION_LABELS = { auto: '自动', '512': '512', '1k': '1k', '2k': '2k', '4k': '4k', '8k': '8k' }
const COUNT_OPTIONS = [1, 2, 3, 4]
let imageModelMeta = {}

// ── 模式与工具接口（0.3.0）：文生图 / 图生图 / 超分 / 抠图 ──
// 文生图走既有 generations（界面零改动）；图生图/超分/抠图调各自接口，产物都插入新图层。
const MODE_OPTIONS = [
  { value: 't2i', label: '文生图' },
  { value: 'i2i', label: '图生图' },
  { value: 'outpaint', label: '扩图' },
  { value: 'upscale', label: '超分' },
  { value: 'matting', label: '抠图' },
]
const MODE_LABELS = { t2i: '文生图', i2i: '图生图', upscale: '超分', matting: '抠图', outpaint: '扩图' }
const MODE_ACTION_LABELS = { t2i: '生成图像', i2i: '生成图像', upscale: '开始超分', matting: '开始抠图', outpaint: '开始扩图' }
const MODE_FAIL_PREFIX = { t2i: '生成失败', i2i: '图生图失败', upscale: '超分失败', matting: '抠图失败', outpaint: '扩图失败' }
const LS_MODE = 'rasgo.mode'
const UPSCALE_ENDPOINT = '/api/v1/images/upscale'
const MATTING_ENDPOINT = '/api/v1/images/matting'
const GEN_QUERY_ENDPOINT = '/api/canvas/query-generation'
// 在线更新（0.3.2）：查最新版本 + 下载安装包（与网页下载按钮同一路由）
const UPDATE_VERSION_ENDPOINT = '/api/downloads/ps-plugin-version'
// 自动更新（0.3.4）：服务端把最新版三件套（main.js/index.html/manifest.json）打成 JSON，插件用 fullAccess 的 fs 静默覆盖安装目录。
const UPDATE_PAYLOAD_ENDPOINT = '/api/downloads/ps-plugin-payload'
const UPDATE_DOWNLOAD_ENDPOINT = '/api/downloads/ps-plugin-installer.zip'
// 抠图/超分要等 Python 冷启动 + GPU 推理，远比生图慢；UXP fetch 侧必须放宽，否则默认 150s 先超时。
const SLOW_TOOL_TIMEOUT_MS = 600000
const UPSCALE_DEFAULT_MODEL = 'x4plus'
// 与网页端 services/api/upscale.ts 的 UPSCALE_HIDDEN_MODEL_IDS 同口径：暂隐藏重模型（HAT / OSEDiff），
// 仅展示 x4plus / anime / adcsr / sr-v3 四个；原说明表保留以便恢复。
const UPSCALE_HIDDEN_MODEL_IDS = { hat: true, 'hat-sharper': true, osediff: true }
const MATTING_DEFAULT_MODEL = 'lucida'
const UPSCALE_DEFAULT_TARGET = 2048
// 读当前图层时的取图长边上限：同时受 600MB 插件内存与隧道上行带宽（实测 25–37KB/s）约束。
const CAPTURE_LONG_EDGE = 2048

// ── 模型说明（0.3.0）：服务端只返 id/model/backend，说明在前端维护（与画布 upscale.ts / matting.ts 一一对应）──
// 下拉里只放名称（UXP 的 <option> 单行纯文本），说明单独一行显示，切换模型时更新。
const UPSCALE_MODEL_INFO = {
  x4plus: { label: 'Real-ESRGAN x4plus', hint: '适合真人照片、混合内容（人像 + 文字 + 图形）' },
  anime: { label: 'Real-ESRGAN x4plus-anime', hint: '适合扁平图形、卡通、logo（对真人照片会磨皮）' },
  'hat-sharper': { label: 'HAT 更锐版', hint: '画质最好：保留皮肤纹理、渐变不发灰（选中自动启动，闲置后自动关闭；较慢）' },
  hat: { label: 'HAT 保真版', hint: '更保守、锐化痕迹更少（选中自动启动，闲置后自动关闭；较慢）' },
  osediff: { label: 'OSEDiff 生成式', hint: '质感最好：真实毛孔/发丝/纹理，但会把文字与 logo 改坏 —— 只用于不含文字的人像素材' },
  adcsr: { label: 'AdcSR 综合', hint: 'OSEDiff 的蒸馏版：皮肤质感最好（接近 OSEDiff）+ 文字干净度也好（比 OSEDiff 还干净）—— 海报 / 肖像 / 混文字都适用' },
  'sr-v3': { label: '超分 V3 · 画质重建', hint: '两段式重建（SeedVR2 保真还原 + Flux2 扩散精修）：细节最多。会自动启动本机 ComfyUI（首次约 25~30 秒），闲置后自动关闭；2K 约 25 秒、4K 约 84 秒' },
}
const MATTING_MODEL_INFO = {
  lucida: { label: '推荐（Lucida）', hint: '细节最佳，各类主体通用（默认推荐）' },
  feynobg: { label: '柔和边缘（FeyNoBg）', hint: '边缘柔和，透明物体好（首次启动较慢）' },
  rmbg2: { label: '商品/人像（RMBG-2.0）', hint: '主体明确时细节最佳，杂乱背景易残留' },
}
// 抠图固定提示（网页端同样有）：与所选模型无关，始终附在说明后面
const MATTING_FIXED_HINT = '输出尺寸与源图一致，不压缩；背景变透明（PNG）'

// ── 存储：UXP 用全局 localStorage；任何异常降级到内存，绝不让脚本死掉 ──
const memoryStore = {}
const safeStorage = {
  get(key) {
    try {
      const value = (typeof localStorage !== 'undefined' && localStorage) ? localStorage.getItem(key) : memoryStore[key]
      return value === null || value === undefined ? '' : String(value)
    } catch (_) {
      return memoryStore[key] === undefined ? '' : String(memoryStore[key])
    }
  },
  set(key, value) {
    memoryStore[key] = String(value)
    try {
      if (typeof localStorage !== 'undefined' && localStorage) localStorage.setItem(key, String(value))
    } catch (_) { /* 存储不可用时留在内存里，本次会话仍然可用 */ }
  },
  remove(key) {
    delete memoryStore[key]
    try {
      if (typeof localStorage !== 'undefined' && localStorage) localStorage.removeItem(key)
    } catch (_) { /* ignore */ }
  },
}

function ceilStep(v) { return Math.ceil(v / SIZE_STEP) * SIZE_STEP }
function floorStep(v) { return Math.floor(v / SIZE_STEP) * SIZE_STEP }
function roundStep(v) { return Math.round(v / SIZE_STEP) * SIZE_STEP }

/** 比例 + 分辨率档位 → 像素串（resolveRatioSize 移植，档位=长边像素，auto=短边 1024）。 */
function resolveRatioSize(resolution, ratio) {
  const parts = String(ratio).split(':').map(Number)
  const rw = parts[0]
  const rh = parts[1]
  const isLandscape = rw >= rh
  const longRatio = isLandscape ? rw / rh : rh / rw
  const resKey = String(resolution || '').toLowerCase()
  const target = RESOLUTION_LONG_EDGE[resKey]
  const capEdge = resKey === '8k' ? MAX_EDGE_8K : MAX_EDGE
  const capPixels = resKey === '8k' ? MAX_PIXELS_8K : MAX_PIXELS
  let longSide
  if (target) {
    const min = ceilStep(Math.sqrt(MIN_PIXELS * longRatio))
    const max = floorStep(Math.min(Math.sqrt(capPixels * longRatio), capEdge))
    longSide = Math.min(Math.max(floorStep(target), min), max)
  } else {
    longSide = roundStep(DEFAULT_SHORT_SIDE * longRatio)
  }
  const shortSide = target ? floorStep(longSide / longRatio) : DEFAULT_SHORT_SIDE
  return isLandscape ? `${longSide}x${shortSide}` : `${shortSide}x${longSide}`
}

/** 手输 W/H 的钳制（clampImageSize 移植：16 步进取整、只缩不放、比例≤3、像素上下限）。 */
function clampSize(width, height, allow8k) {
  let w = Math.max(SIZE_STEP, roundStep(width))
  let h = Math.max(SIZE_STEP, roundStep(height))
  const ratio = w / h
  if (ratio > MAX_RATIO || ratio < 1 / MAX_RATIO) throw new Error('宽高比不能超过 3:1')
  const capEdge = allow8k ? MAX_EDGE_8K : MAX_EDGE
  const capPixels = allow8k ? MAX_PIXELS_8K : MAX_PIXELS
  const scale = Math.min(1, capEdge / Math.max(w, h), Math.sqrt(capPixels / (w * h)))
  if (scale < 1) {
    w = Math.max(SIZE_STEP, floorStep(w * scale))
    h = Math.max(SIZE_STEP, floorStep(h * scale))
  }
  if (w * h < MIN_PIXELS) throw new Error('尺寸过小：总像素不能少于 66 万')
  return { width: w, height: h }
}

const els = {}

function cacheEls() {
  const ids = ['toggleSettings', 'settingsBox', 'baseUrl', 'token', 'toggleToken', 'saveSettings', 'testConn',
    'model', 'modelPicker', 'modelPickerBtn', 'modelPickerLabel', 'modelPickerArrow', 'modelPickerMenu', 'modelPickerSearch', 'modelPickerList',
    'prompt', 'clearPrompt', 'qualityPills', 'resolutionGroup', 'resolutionPills', 'align16', 'dimW', 'dimH', 'aspectGrid',
    'countPills', 'generate', 'genSpinner', 'genLabel', 'statusCloud', 'statusLocal', 'balance', 'pluginVersion',
    'modePills', 'modelField', 'promptField', 't2iSection', 'upscaleSection', 'mattingSection',
    'upscaleModel', 'upscalePicker', 'upscalePickerBtn', 'upscalePickerLabel', 'upscalePickerArrow', 'upscalePickerMenu', 'upscalePickerList',
    'upscaleTarget', 'mattingModel', 'mattingPicker', 'mattingPickerBtn', 'mattingPickerLabel', 'mattingPickerArrow', 'mattingPickerMenu', 'mattingPickerList',
    'activeLayerText', 'upscaleHint', 'mattingHint',
    'refLayersSection', 'refLayersList', 'refLayersHint', 'refMap',
    'outpaintSection', 'opPreview', 'opStage', 'opLoadHint', 'outpaintSizeHint', 'opReset',
    'updateBanner', 'updateText', 'updateDownload', 'updateConfirm', 'updateConfirmText', 'confirmUpdate', 'cancelUpdate']
  for (const id of ids) els[id] = document.getElementById(id)
}

// ── 图像设置状态 ──
const img = { quality: 'auto', resolution: 'auto', size: 'auto', align16: true, count: 1 }

// 当前模式（0.3.0）：默认文生图，与改造前的单面板行为完全一致。
const modeState = { mode: 't2i' }

// ── 并发任务槽（0.4.0）：云端组 t2i / i2i 各自独立；本地组 upscale / matting 共用一个槽（抢本地 GPU，互斥）──
// 每槽内存态：running / taskId（图生图/超分有服务端任务号）/ controller（AbortController）/ stopping（用户已点停止）/ mode（本地槽当前占用它的模式）
const tasks = {
  t2i: { running: false, taskId: null, controller: null, stopping: false, mode: null, startedAt: 0, timer: null, phaseText: null, phaseGroup: null, phaseTone: 'busy' },
  i2i: { running: false, taskId: null, controller: null, stopping: false, mode: null, startedAt: 0, timer: null, phaseText: null, phaseGroup: null, phaseTone: 'busy' },
  outpaint: { running: false, taskId: null, controller: null, stopping: false, mode: null, startedAt: 0, timer: null, phaseText: null, phaseGroup: null, phaseTone: 'busy' },
  local: { running: false, taskId: null, controller: null, stopping: false, mode: null, startedAt: 0, timer: null, phaseText: null, phaseGroup: null, phaseTone: 'busy' },
}

function slotOfMode(mode) {
  if (mode === 't2i') return 't2i'
  if (mode === 'i2i') return 'i2i'
  if (mode === 'outpaint') return 'outpaint'
  return 'local'
}

function abortError() { const e = new Error('已停止'); e.name = 'AbortError'; e.userAborted = true; return e }

function loadImgState() {
  try {
    const raw = safeStorage.get(LS_IMG)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      if (QUALITY_OPTIONS.indexOf(parsed.quality) !== -1) img.quality = parsed.quality
      if (ALL_RESOLUTION_OPTIONS.indexOf(parsed.resolution) !== -1) img.resolution = parsed.resolution
      if (typeof parsed.size === 'string' && parsed.size) img.size = parsed.size
      if (typeof parsed.align16 === 'boolean') img.align16 = parsed.align16
      if (COUNT_OPTIONS.indexOf(parsed.count) !== -1) img.count = parsed.count
    }
  } catch (error) {
    showStatus(`读取设置失败（已用默认值）：${error.message}`, 'err')
  }
}

function saveImgState() {
  safeStorage.set(LS_IMG, JSON.stringify(img))
}

// UXP 对 manifest 域名清单里「IP:端口」条目（http://127.0.0.1:3230）不匹配（真机探针 v0.0.3 实证：
// 同一清单 localhost 放行、127.0.0.1 被拒「Manifest entry not found」），本地测试地址统一走 localhost 字面量。
const LEGACY_LOCAL_BASE = 'http://127.0.0.1:3230'
const LOCAL_BASE = 'http://localhost:3230'

function normalizeBaseUrlInput(v) {
  const s = String(v || '').trim().replace(/\/+$/, '')
  return s === LEGACY_LOCAL_BASE ? LOCAL_BASE : s
}

function getSettings() {
  const baseUrl = safeStorage.get(LS_BASE).replace(/\/+$/, '')
  const token = safeStorage.get(LS_TOKEN)
  return { baseUrl, token }
}

function saveSettings() {
  safeStorage.set(LS_BASE, normalizeBaseUrlInput(els.baseUrl.value))
  safeStorage.set(LS_TOKEN, (els.token.value || '').trim())
}

function requireSettings() {
  const settings = getSettings()
  if (!settings.baseUrl || !settings.token) {
    if (els.settingsBox) els.settingsBox.classList.add('open')
    showStatus('请先在「设置」里填服务地址与 API Token，保存后再试', 'err')
    return null
  }
  return settings
}

// ── 状态条 ──
// ── 状态条（0.4.0 拆两条）：云端组（文生图/图生图/连接类）与本地组（超分/抠图）各管各的，互不覆盖 ──
function showGroupStatus(group, text, tone) {
  const target = group === 'local' ? els.statusLocal : els.statusCloud
  if (!target) return
  target.textContent = text || ''
  target.className = text ? `status show${tone ? ` ${tone}` : ''}` : 'status'
}

// 旧的单参数 showStatus 归到云端条（连接、设置、文生图/图生图等云端消息都走这里）
function showStatus(text, tone) {
  showGroupStatus('cloud', text, tone)
}

// 积分功能可用性（0.2.3，单包自适应）：true=服务端有积分功能、false=没有、null=还没探测到。
// 判定只认服务端 /api/settings 的 creditsEnabled 字段 —— 不能拿 GET /api/credits 的成败猜：
// 正式版 3230 上该端点同样存在（会返回真实余额），猜的话永远判成「有积分」。
let creditsEnabled = null

function showBalance() {
  if (els.balance) els.balance.classList.add('show')
}

function hideBalance() {
  if (els.balance) els.balance.classList.remove('show')
}

function setBalance(value) {
  if (!els.balance) return
  els.balance.textContent = Number.isFinite(value) ? `余额 ${value} 积分` : '余额 —'
  showBalance()
}

/** 从 settings 响应读开关；字段缺失（旧服务端）按启用处理，保持向后兼容。 */
function applyCreditsFlag(settingsData) {
  const flag = settingsData && settingsData.creditsEnabled
  if (typeof flag === 'boolean') {
    creditsEnabled = flag
    if (!flag) hideBalance()
    return
  }
  if (creditsEnabled === null) creditsEnabled = true
}

// ── 在线更新（0.3.2）──
// 启动时静默查一次最新版本，服务端 version > 当前插件版本才出横幅；相等/更低/解析不出都不出。
// 点击横幅里的按钮：下载安装包 zip 到 UXP 临时目录，状态条给完整保存路径（装仍需跑一键脚本 + 重启 PS）。
let availableUpdate = null
let availableZipName = ''
let pendingPayload = null

/** 语义化版本比较：a>b 返回 1，相等 0，a<b 返回 -1；解析不出按 0。 */
function compareVersion(a, b) {
  const pa = String(a || '').split('.')
  const pb = String(b || '').split('.')
  for (let i = 0; i < 3; i += 1) {
    const x = parseInt(pa[i], 10) || 0
    const y = parseInt(pb[i], 10) || 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

function hideUpdateBanner() {
  availableUpdate = null
  availableZipName = ''
  pendingPayload = null
  if (els.updateBanner) els.updateBanner.classList.add('hidden')
  if (els.updateConfirm) els.updateConfirm.classList.add('hidden')
}

function showUpdateBanner(version, zipName) {
  availableUpdate = version
  availableZipName = zipName || ''
  if (els.updateText) els.updateText.textContent = `有新版 ${version} 可用`
  if (els.updateBanner) els.updateBanner.classList.remove('hidden')
}

/** 启动时静默检查一次最新版本；端点不可达/超时/解析失败一律静默（不出横幅、不弹错、不刷屏）。 */
async function checkForUpdate() {
  const settings = getSettings()
  if (!settings.baseUrl || !settings.token) return
  try {
    const data = await api(UPDATE_VERSION_ENDPOINT, { timeoutMs: 8000 })
    const latest = data && typeof data.version === 'string' ? data.version.trim() : ''
    if (latest && compareVersion(latest, PLUGIN_VERSION) > 0) showUpdateBanner(latest, data.zip)
    else hideUpdateBanner()
  } catch (_) {
    hideUpdateBanner() // 静默：404 / 超时 / 网络失败都不打搅用户
  }
}

/** 自动更新的目标路径（Win/Mac）：仅剩安装目录参考值（套用由看护任务在 PS 关闭时完成，插件运行期不再写安装目录）。 */
function getUpdatePaths() {
  const os = require('os')
  const home = String(os.homedir()).replace(/\\/g, '/')
  const isWin = /win/i.test(String(os.platform()))
  const base = isWin
    ? home + '/AppData/Roaming/Adobe/UXP'
    : home + '/Library/Application Support/Adobe/UXP'
  return {
    isWin,
    installDir: base + '/Plugins/External/com.rasgo.canvas.psplugin',
    psJson: base + '/PluginsInfo/v1/PS.json',
  }
}

/** 自动更新可用性探测：fullAccess 生效时 require('fs'/'os') 才拿得到。 */
function autoUpdateSupported() {
  try {
    require('fs')
    require('os')
    return true
  } catch (_) {
    return false
  }
}

/** 拉取自动更新 payload（服务端返回最新版三件套文本）。 */
async function fetchUpdatePayload() {
  const data = await api(UPDATE_PAYLOAD_ENDPOINT, { timeoutMs: 15000 })
  const version = data && typeof data.version === 'string' ? data.version.trim() : ''
  const files = (data && data.files) || {}
  if (!version || !files['main.js'] || !files['index.html'] || !files['manifest.json']) {
    throw new Error('更新数据不完整（缺 version 或三件套文件）')
  }
  if (compareVersion(version, PLUGIN_VERSION) <= 0) throw new Error(`服务端版本 ${version} 不高于当前 ${PLUGIN_VERSION}`)
  return { version, files }
}

/** 显示横幅内确认行（两段式：先点更新、再确认）。 */
function showUpdateConfirm(payload) {
  if (els.updateConfirmText) els.updateConfirmText.textContent = `新版 ${payload.version} · 退出 PS 等 1 分钟重开自动更新`
  if (els.updateBanner) els.updateBanner.classList.add('hidden')
  if (els.updateConfirm) els.updateConfirm.classList.remove('hidden')
}

function hideUpdateConfirm() {
  if (els.updateConfirm) els.updateConfirm.classList.add('hidden')
  if (els.updateBanner && availableUpdate) els.updateBanner.classList.remove('hidden')
}

/** 更新结果（成功/失败）直接占用顶部横幅位：文本替换并隐藏「立即更新」按钮，打开面板即见，不用滚动找状态条。 */
function showUpdateResultBanner(text) {
  if (els.updateText) els.updateText.textContent = text
  if (els.updateDownload) els.updateDownload.classList.add('hidden')
  if (els.updateConfirm) els.updateConfirm.classList.add('hidden')
  if (els.updateBanner) els.updateBanner.classList.remove('hidden')
}

/** 自动更新主流程：下载 payload → 备份 → 覆盖三件套 → 清 PS.json → 校验；任一步失败回滚并降级手动下载。 */
async function runAutoUpdate() {
  if (!autoUpdateSupported()) throw new Error('当前环境不支持自动更新（fullAccess 未生效）')
  const payload = await fetchUpdatePayload()
  pendingPayload = payload
  showUpdateConfirm(payload)
}

/** 用户点「确认更新」后执行：下载包暂存到插件数据目录，不碰安装目录（会话中改文件会让 UXP 注册态失效、下次启动插件被挡——2026-11-19 真机 2/2 实证）；套用由看护任务在 PS 关闭时完成（重拷三件+清缓存=唯一被反复验证健康的配方）。 */
async function applyAutoUpdate() {
  const payload = pendingPayload
  if (!payload) return
  if (els.confirmUpdate) els.confirmUpdate.disabled = true
  showStatus(`正在暂存新版 ${payload.version}…`, 'busy')
  try {
    const fs = require('fs')
    const dataRoot = await getUpdateDataDir()
    const targets = ['main.js', 'index.html', 'manifest.json']
    // 扁平化暂存：UXP 的 fs.writeFile 不建父目录（真机实测 ENOENT），不建子目录、文件名带前缀
    for (const name of targets) await fs.writeFile(stageFilePath(dataRoot, name), payload.files[name], 'utf8')
    await fs.writeFile(stageFilePath(dataRoot, 'staged.json'), JSON.stringify({ version: payload.version, stagedAt: new Date().toISOString() }), 'utf8')
    // 校验：读回长度一致
    for (const name of targets) {
      const back = await fs.readFile(stageFilePath(dataRoot, name), 'utf8')
      if (String(back).length !== String(payload.files[name]).length) throw new Error(`暂存校验失败：${name} 长度不一致`)
    }
    pendingPayload = null
    hideUpdateConfirm()
    showUpdateResultBanner(`已下载新版 ${payload.version} · 退出 PS 等 1 分钟重开`)
    // 更新结果已在顶部横幅完整展示，清空底部状态条避免同一句话重复出现两次。
    showStatus('', '')
  } catch (error) {
    void writeOutpaintDiagFile('自动更新暂存失败诊断', [
      `阶段：暂存`,
      `目标版本：${payload.version}`,
      `数据目录：${await dataRootForDiag()}`,
      `错误：${errorText(error)}`,
    ], 'update')
    if (els.confirmUpdate) els.confirmUpdate.disabled = false
    showUpdateResultBanner(`更新失败：${errorText(error)}`)
    showStatus(`更新失败：${errorText(error)}`, 'err')
  }
}

/** 插件数据目录（nativePath，正斜杠化）；诊断与暂存共用。拿不到返回空串。 */
async function dataRootForDiag() {
  try { return await getUpdateDataDir() } catch (_) { return '' }
}

/** 更新暂存文件路径：PluginData 根 + rasgo-update-stage- 前缀（不建子目录，UXP fs.writeFile 不建父目录）。 */
function stageFilePath(dataRoot, name) {
  return dataRoot + '/rasgo-update-stage-' + name
}

/** 更新暂存数据目录（PluginData 根）。 */
async function getUpdateDataDir() {
  const uxpModule = loadUxp()
  const lfs = uxpModule.storage && uxpModule.storage.localFileSystem
  if (!lfs || typeof lfs.getDataFolder !== 'function') throw new Error('localFileSystem 不可用，无法暂存更新')
  const folder = await lfs.getDataFolder()
  let native = ''
  try { native = String(folder.nativePath || '') } catch (_) { native = '' }
  if (!native) throw new Error('拿不到插件数据目录路径，无法暂存更新')
  return native.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** 手动下载安装包到 UXP 临时目录（自动更新不可用时的降级路径，也是原 0.3.2 行为）。 */
async function downloadUpdateManual() {
  const settings = getSettings()
  if (!settings.baseUrl || !settings.token) { showStatus('请先在设置里填服务地址与 Token', 'err'); return }
  if (els.updateDownload) els.updateDownload.disabled = true
  showStatus('正在下载新版安装包…', 'busy')
  try {
    const uxpModule = loadUxp()
    const fs = uxpModule.storage && uxpModule.storage.localFileSystem
    if (!fs || typeof fs.getTemporaryFolder !== 'function') throw new Error('localFileSystem 不可用，无法保存安装包')
    const response = await fetch(settings.baseUrl + UPDATE_DOWNLOAD_ENDPOINT, { headers: { 'X-API-Token': settings.token } })
    if (!response.ok) throw new Error(`服务端 ${response.status}`)
    const buffer = await response.arrayBuffer()
    const temp = await fs.getTemporaryFolder()
    const name = availableZipName || `rasgo-canvas-ps-plugin-v${availableUpdate || PLUGIN_VERSION}-installer.zip`
    const file = await temp.createFile(name, { overwrite: true })
    await file.write(buffer, { format: uxpModule.storage.formats.binary })
    let where = name
    try { where = file.nativePath || (temp.nativePath ? `${temp.nativePath}/${name}` : name) } catch (_) { /* 某些版本不暴露 nativePath */ }
    showStatus(`安装包已保存：${where}｜解压后跑一键脚本，完全退出 PS 再打开`, 'ok')
  } catch (error) {
    showStatus(`下载安装包失败：${errorText(error)}`, 'err')
  } finally {
    if (els.updateDownload) els.updateDownload.disabled = false
  }
}

/** 横幅主按钮：优先自动更新，任何环节失败降级到手动下载（并给出原因）。 */
async function downloadUpdate() {
  try {
    await runAutoUpdate()
  } catch (error) {
    void writeOutpaintDiagFile('自动更新入口失败诊断', [
      `阶段：入口（查版本/拉 payload）`,
      `错误：${errorText(error)}`,
    ], 'update')
    showStatus(`自动更新不可用，已转手动下载：${errorText(error)}`, 'busy')
    await downloadUpdateManual()
  }
}

/**
 * HTTP 层错误格式化（0.1.7）。0.1.6 及以前直接 `new Error(data.error)`，
 * 而服务端 `fail()` 的 error 可能是对象 → 面板只剩 `[object Object]`（实测 main.js:201），
 * 真正原因被吞掉。这里把状态码 + 服务端原文（字符串或 JSON）都拼出来。
 */
const HTTP_HINTS = {
  400: '请求参数有误',
  401: 'Token 无效或已失效',
  402: '积分不足',
  403: '没有权限',
  404: '接口不存在',
  409: '状态冲突',
  429: '请求过于频繁',
  500: '服务端内部错误',
  502: '上游服务异常',
  504: '上游超时',
}

function formatHttpError(status, bodyText, parsed) {
  let detail = ''
  if (parsed && typeof parsed === 'object') {
    // 兼容三种常见形状：{ok:false,error:...} / {error:{message:...}} / {message:...}
    const candidates = [parsed.error, parsed.message, parsed.detail, parsed.msg]
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null || candidate === '') continue
      if (typeof candidate === 'string') { detail = candidate; break }
      if (typeof candidate === 'object') {
        const inner = candidate.message || candidate.error || candidate.detail
        detail = typeof inner === 'string' ? inner : JSON.stringify(candidate)
        if (detail && detail !== '{}') break
      }
    }
    if (!detail) {
      try { detail = JSON.stringify(parsed) } catch (_) { detail = '' }
    }
  } else if (bodyText) {
    detail = String(bodyText).slice(0, 300)
  }
  const hint = HTTP_HINTS[status] ? `${HTTP_HINTS[status]}｜` : ''
  return detail ? `服务端 ${status}：${hint}${detail}` : `服务端 ${status}：${hint}（无错误详情）`
}

async function api(path, options) {
  const opts = options || {}
  const settings = getSettings()
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const external = opts.signal || null
  const timeoutMs = opts.timeoutMs || GEN_TIMEOUT_MS
  let timer = null
  const onExternalAbort = () => { try { if (controller) controller.abort() } catch (_) { /* ignore */ } }
  if (external && controller) {
    if (external.aborted) controller.abort()
    else if (typeof external.addEventListener === 'function') external.addEventListener('abort', onExternalAbort)
  }
  if (controller) timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers = { 'X-API-Token': settings.token }
    if (opts.body) headers['Content-Type'] = 'application/json'
    const response = await fetch(settings.baseUrl + path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: controller ? controller.signal : undefined,
    })
    // 先取文本再解析：非 JSON 响应（网关 HTML 报错页等）也能把原文截出来给用户看。
    let bodyText = ''
    try { bodyText = await response.text() } catch (_) { /* 空响应体走这里 */ }
    let data = null
    if (bodyText) {
      try { data = JSON.parse(bodyText) } catch (_) { data = null }
    }
    if (!response.ok) {
      const httpError = new Error(formatHttpError(response.status, bodyText, data))
      httpError.httpError = true
      httpError.status = response.status
      throw httpError
    }
    return data || {}
  } catch (error) {
    // 外部 signal 触发的 abort = 用户点了停止，统一抛带 userAborted 的 AbortError（超时仍按普通 AbortError 处理）
    if (external && external.aborted) throw abortError()
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    if (external && controller && typeof external.removeEventListener === 'function') external.removeEventListener('abort', onExternalAbort)
  }
}

/**
 * 刷新余额徽章。creditsEnabled === false 时直接返回 —— 服务端没有积分功能就一个请求都不发，
 * 免得在正式版面板上闪一个「余额 —」或者白白打一个 404。
 */
async function refreshBalance() {
  if (!getSettings().baseUrl || !getSettings().token) return
  if (creditsEnabled === false) return
  try {
    const data = await api('/api/credits', { timeoutMs: 10000 })
    setBalance(data.balance)
  } catch (_) {
    setBalance(null)
  }
}

/**
 * 探测积分功能是否可用（启动有凭据时 / 保存设置后 / 测试连接后调用一次，不轮询）。
 *
 * 分三种结果（口径见群里的 0.2.3 方案卡）：
 *   · settings 明确说没有积分 → 隐藏徽章，且不再请求 /api/credits；
 *   · 有积分 → 显示徽章并刷新余额；
 *   · 401（token 失效）→ 隐藏徽章，但**不把 creditsEnabled 判成 false**（token 问题不等于没功能）；
 *   · 网络错误（连不上等）→ 什么都不动，避免网络抖动导致徽章闪来闪去。
 */
async function syncCredits() {
  if (!getSettings().baseUrl || !getSettings().token) return
  let settingsData = null
  try {
    settingsData = await api('/api/settings', { timeoutMs: 12000 })
  } catch (_) {
    /* 拿不到 settings 就保持现状：不清空已有徽章，也不弹错 */
  }
  if (settingsData) applyCreditsFlag(settingsData)
  if (creditsEnabled === false) { hideBalance(); return }
  try {
    const data = await api('/api/credits', { timeoutMs: 10000 })
    setBalance(data.balance)
  } catch (error) {
    const status = error && error.status
    if (status === 401) { hideBalance(); return }
    if (status) { hideBalance(); return }
    /* 无状态码 = 网络层失败：维持现状 */
  }
}

function errorText(error) {
  if (error && error.name === 'AbortError') return `请求超时（${GEN_TIMEOUT_S} 秒），请重试或换用更快的模型`
  return (error && error.message) || String(error)
}

/**
 * 把异常拆成可读明细（0.1.5）。UXP 抛出的东西不一定是 Error：
 * 有时是字符串、有时是无 message 的对象，`String(err)` 就只剩「unknown exception caught」，
 * 光看那行没法定位。这里把能拿到的一切都摊开，面板里换行显示，用户截图即可回传。
 */
function describeError(error) {
  if (error === null || error === undefined) return '空异常（null/undefined）'
  if (error && error.stagedError) return String(error.message)
  const parts = []
  if (typeof error === 'object') {
    if (error.name) parts.push(`name=${error.name}`)
    if (error.message) parts.push(`message=${error.message}`)
    if (typeof error.number !== 'undefined') parts.push(`number=${error.number}`)
    if (typeof error.line !== 'undefined') parts.push(`line=${error.line}`)
    if (typeof error.fileName !== 'undefined') parts.push(`file=${error.fileName}`)
  } else {
    parts.push(`typeof=${typeof error}`)
  }
  parts.push(`string=${String(error)}`)
  if (typeof error === 'object') {
    try {
      const json = JSON.stringify(error)
      if (json && json !== '{}') parts.push(`json=${json.slice(0, 300)}`)
    } catch (_) { parts.push('json=（无法序列化）') }
  }
  if (error && error.stack) parts.push(`stack=${String(error.stack).slice(0, 500)}`)
  return parts.join('\n')
}

/**
 * 阶段化错误：把「哪一步 + 异常明细」封成一条，避免外层再摊一遍造成重复。
 * stagedError 标记让 describeError 不二次展开（否则面板会出现两份同样的 stack）。
 */
function stageError(stage, error) {
  const wrapped = new Error(`[${stage}] ${describeError(error)}`)
  wrapped.stagedError = true
  wrapped.stage = stage
  return wrapped
}

/** 运行时环境摘要：仅用于异常诊断（UXP 下宿主版本号在 uxp.host.version）。 */
function envInfo() {
  try {
    const photoshop = loadPhotoshop()
    const apiVersion = photoshop.core && photoshop.core.apiVersion
    let version = ''
    try {
      const uxp = loadUxp()
      if (uxp && uxp.host && uxp.host.version) version = uxp.host.version
    } catch (_) { /* 忽略 uxp 读取失败 */ }
    if (!version && photoshop.app && photoshop.app.version) version = photoshop.app.version
    return `api=${apiVersion === undefined ? '?' : apiVersion} · PS ${version || '?'}`
  } catch (error) {
    return `env=? (${errorText(error)})`
  }
}

// ── 模型目录：caps 含 image 即原样保留（服务端已按排序/全局隐藏/按用户权限过滤）──
//
// 不再按纯模型名合并跨渠道条目：管理员可同时保留同名但不同渠道/协议的模型（例如 SR 的
// nano-banana-3 与官方 Gemini 的 nano-banana-3[官方]），并按用户单独授权其中任意一条。
//   · 路由值 = `模型名（ref）`（非 admin 下 ref=8 位脱敏 aliasId，admin 下 ref=渠道真名），
//     与网页端内置网关同口径，确保请求精准落到用户选中的那条渠道且不泄漏真名；
//   · 展示名：若剥掉「（线路 N）」后在当前可见列表内唯一，则显示干净名字；仅当多条可见
//     条目共用完全相同的名字时，保留服务端下发的「（线路 N）」以便区分。
function stripLineSuffix(text) {
  return String(text || '').replace(/（线路 \d+）$/, '').trim()
}

function baseModelName(value) {
  let out = String(value || '').trim()
  const paren = out.lastIndexOf('（')
  if (paren > 0 && out.endsWith('）')) out = out.slice(0, paren).trim()
  const at = out.lastIndexOf('@')
  if (at > 0) out = out.slice(0, at).trim()
  return out
}

function entryRouteValue(entry) {
  const name = String((entry && entry.name) || '').trim()
  if (!name) return ''
  const ref = String((entry && (entry.ref || entry.channel)) || '').trim()
  return ref ? `${name}（${ref}）` : name
}

function activeImageModelMeta() {
  const route = els.model ? String(els.model.value || '').trim() : ''
  return imageModelMeta[route] || null
}

function allowedResolutionsForModel(meta) {
  const spec = meta && meta.imageSpec
  if (spec && !spec.metaOnly) {
    if (spec.resolutions === null) return null
    if (Array.isArray(spec.resolutions)) {
      const seen = {}
      const out = []
      for (const r of spec.resolutions) {
        const key = String(r || '').trim().toLowerCase()
        if (ALL_RESOLUTION_OPTIONS.indexOf(key) !== -1 && !seen[key]) {
          seen[key] = true
          out.push(key)
        }
      }
      return out.length ? out : null
    }
  }
  const bare = String((meta && meta.baseName) || baseModelName(els.model && els.model.value) || '').toLowerCase()
  if (bare.indexOf('nano-banana-3') !== -1 || bare.indexOf('nano3') !== -1) {
    return ['auto', '1k', '2k', '4k', '8k']
  }
  return DEFAULT_RESOLUTION_OPTIONS
}

function clampResolutionToModel(value, allowed, meta) {
  if (!allowed || !allowed.length) return 'auto'
  const v = String(value || 'auto').trim().toLowerCase()
  if (allowed.indexOf(v) !== -1) return v
  if (v === '8k' && allowed.indexOf('4k') !== -1) return '4k'
  const def = meta && meta.imageSpec && String(meta.imageSpec.defaultResolution || '').trim().toLowerCase()
  if (def && allowed.indexOf(def) !== -1) return def
  return allowed.indexOf('auto') !== -1 ? 'auto' : allowed[0]
}

function pickImageModels(entries) {
  const rows = []
  const seenRoutes = {}
  const baseLabelCounts = {}
  const nextMeta = {}
  for (const entry of entries || []) {
    const caps = entry && entry.caps
    if (!Array.isArray(caps) || caps.indexOf('image') === -1) continue
    const route = entryRouteValue(entry)
    if (!route || seenRoutes[route]) continue
    const rawLabel = String((entry && entry.label) || '').trim() || String((entry && entry.name) || '').trim()
    const baseLabel = stripLineSuffix(rawLabel) || String((entry && entry.name) || '').trim()
    if (!baseLabel) continue
    seenRoutes[route] = true
    baseLabelCounts[baseLabel] = (baseLabelCounts[baseLabel] || 0) + 1
    nextMeta[route] = {
      name: String((entry && entry.name) || '').trim(),
      baseName: baseModelName((entry && entry.name) || ''),
      imageSpec: (entry && entry.imageSpec && typeof entry.imageSpec === 'object') ? entry.imageSpec : null,
      protocol: String((entry && entry.protocol) || '').trim().toLowerCase(),
    }
    rows.push({ name: route, rawLabel, baseLabel })
  }
  imageModelMeta = nextMeta
  const seenShown = {}
  return rows.map((row) => {
    let label = baseLabelCounts[row.baseLabel] > 1 ? row.rawLabel : row.baseLabel
    if (seenShown[label]) {
      seenShown[label] += 1
      label = `${row.baseLabel}（线路 ${seenShown[label]}）`
    } else {
      seenShown[label] = 1
    }
    return { name: row.name, label }
  })
}

function applyModels(entries) {
  const imageEntries = pickImageModels(entries)
  els.model.textContent = ''
  if (!imageEntries.length) {
    const option = document.createElement('option')
    option.value = ''
    option.textContent = '该账号没有可用的生图模型'
    els.model.appendChild(option)
    syncPickerData('model', [], '无可用生图模型')
    return 0
  }
  for (const entry of imageEntries) {
    const option = document.createElement('option')
    option.value = entry.name
    option.textContent = entry.label
    els.model.appendChild(option)
  }
  // 显式选中：优先精确匹配保存的路由值；兼容旧版裸模型名（无渠道后缀），自动平滑迁到同模型首条。
  const saved = safeStorage.get(LS_MODEL)
  let target = imageEntries[0].name
  if (saved) {
    let matched = false
    for (const entry of imageEntries) {
      if (entry.name === saved) { target = entry.name; matched = true; break }
    }
    if (!matched) {
      const savedBase = baseModelName(saved)
      for (const entry of imageEntries) {
        if (baseModelName(entry.name) === savedBase) { target = entry.name; break }
      }
    }
  }
  els.model.value = target
  syncPickerData('model', imageEntries.map((e) => ({ value: e.name, label: e.label, sub: '', disabled: false })), '')
  renderImgSettings()
  return imageEntries.length
}

/**
 * 连接服务端：拉 /api/settings（模型目录 + creditsEnabled）、按需刷新余额、加载超分/抠图模型。
 * 手动「测试连接」与 init 自动连接共用这一份内核。silent=true 时不出「连接中…」，但结果仍写状态条。
 * 失败不抛出（面板不卡住），只把可读错误写状态条并返回 false。
 */
async function connect(options) {
  const silent = Boolean(options && options.silent)
  if (!requireSettings()) return false
  if (!silent) showStatus('连接中…', 'busy')
  try {
    // settings 先拿：它既给模型目录，也给 creditsEnabled（决定要不要显示余额徽章）。
    const settingsData = await api('/api/settings', { timeoutMs: 12000 })
    applyCreditsFlag(settingsData)
    const entries = (settingsData.modelChannel && settingsData.modelChannel.availableModelEntries) || []
    const count = applyModels(entries)
    if (creditsEnabled === false) {
      hideBalance()
    } else {
      // 余额失败不影响模型可用性（token 失效时隐藏徽章即可，不把整次连接判失败）。
      try {
        const credits = await api('/api/credits', { timeoutMs: 12000 })
        setBalance(credits.balance)
      } catch (_) { hideBalance() }
    }
    if (count > 0) showStatus(`已连接 · 可用生图模型 ${count} 个`, 'ok')
    else showStatus('已连接，但该账号没有可用的生图模型（检查功能权限）', 'err')
    // 顺带把超分/抠图的模型清单也拉下来（失败静默，不阻断生图）。
    void loadToolModels()
    return true
  } catch (error) {
    showStatus(`连接失败：${errorText(error)}`, 'err')
    return false
  }
}

async function testConn() {
  saveSettings()
  const ok = await connect({ silent: false })
  if (ok) {
    void checkForUpdate()
    if (els.settingsBox) els.settingsBox.classList.remove('open')
  }
}

// ── 自定义轻量选择器（替代原生 UXP <select> 下拉，支持搜索与模型副标题说明）──
const pickerState = {
  model: { items: [], placeholder: '点击配置连接…', open: false },
  upscale: { items: [], placeholder: '连接后加载', open: false },
  matting: { items: [], placeholder: '连接后加载', open: false },
}

function pickerEls(key) {
  if (key === 'upscale') return { root: els.upscalePicker, btn: els.upscalePickerBtn, label: els.upscalePickerLabel, arrow: els.upscalePickerArrow, menu: els.upscalePickerMenu, search: null, list: els.upscalePickerList, select: els.upscaleModel }
  if (key === 'matting') return { root: els.mattingPicker, btn: els.mattingPickerBtn, label: els.mattingPickerLabel, arrow: els.mattingPickerArrow, menu: els.mattingPickerMenu, search: null, list: els.mattingPickerList, select: els.mattingModel }
  return { root: els.modelPicker, btn: els.modelPickerBtn, label: els.modelPickerLabel, arrow: els.modelPickerArrow, menu: els.modelPickerMenu, search: els.modelPickerSearch, list: els.modelPickerList, select: els.model }
}

function closeAllPickers(exceptKey) {
  for (const k of ['model', 'upscale', 'matting']) {
    if (k === exceptKey) continue
    pickerState[k].open = false
    const p = pickerEls(k)
    if (p.root) p.root.classList.remove('open')
    if (p.arrow) p.arrow.textContent = '▾'
  }
}

function renderPicker(key) {
  const st = pickerState[key]
  const p = pickerEls(key)
  if (!p.root || !p.label || !p.list) return
  const curVal = p.select ? p.select.value : ''
  const selectedItem = st.items.find((i) => i.value === curVal)
  if (selectedItem) {
    p.label.textContent = selectedItem.label
    p.label.className = 'picker-label'
  } else {
    p.label.textContent = st.placeholder || '请选择…'
    p.label.className = 'picker-label placeholder'
  }
  if (p.arrow) p.arrow.textContent = st.open ? '▴' : '▾'
  if (p.root) p.root.classList[st.open ? 'add' : 'remove']('open')
  if (p.search) p.search.classList[st.items.length > 6 ? 'remove' : 'add']('hidden')

  const kw = p.search && p.search.value ? String(p.search.value).trim().toLowerCase() : ''
  const shown = kw ? st.items.filter((i) => String(i.label).toLowerCase().indexOf(kw) !== -1 || String(i.sub || '').toLowerCase().indexOf(kw) !== -1) : st.items
  clearNode(p.list)
  if (!shown.length) {
    const empty = document.createElement('div')
    empty.className = 'picker-empty'
    empty.textContent = kw ? '未找到匹配模型' : (st.placeholder || '暂无可用模型')
    p.list.appendChild(empty)
    return
  }
  for (const item of shown) {
    const row = document.createElement('div')
    const isSel = item.value === curVal
    row.className = 'picker-item' + (isSel ? ' selected' : '') + (item.disabled ? ' disabled' : '')
    const main = document.createElement('div')
    main.className = 'picker-item-main'
    const title = document.createElement('div')
    title.className = 'picker-item-title'
    title.textContent = item.label
    main.appendChild(title)
    if (item.sub) {
      const sub = document.createElement('div')
      sub.className = 'picker-item-sub'
      sub.textContent = item.sub
      main.appendChild(sub)
    }
    row.appendChild(main)
    if (isSel) {
      const check = document.createElement('span')
      check.className = 'picker-item-check'
      check.textContent = '✓'
      row.appendChild(check)
    }
    if (!item.disabled) {
      row.addEventListener('click', () => {
        if (p.select) p.select.value = item.value
        if (key === 'model') { safeStorage.set(LS_MODEL, item.value); renderImgSettings() }
        if (key === 'upscale') renderUpscaleHint()
        if (key === 'matting') renderMattingHint()
        st.open = false
        renderPicker(key)
      })
    }
    p.list.appendChild(row)
  }
}

function syncPickerData(key, items, placeholder) {
  pickerState[key].items = Array.isArray(items) ? items : []
  if (placeholder !== undefined) pickerState[key].placeholder = placeholder
  renderPicker(key)
}

function togglePicker(key) {
  const st = pickerState[key]
  if (!st.items.length) {
    if (key === 'model' && els.settingsBox) {
      els.settingsBox.classList.add('open')
      if (els.token && typeof els.token.focus === 'function') {
        try { els.token.focus() } catch (_) { /* ignore */ }
      }
    }
    return
  }
  const next = !st.open
  closeAllPickers(key)
  st.open = next
  const p = pickerEls(key)
  if (next && p.search) p.search.value = ''
  renderPicker(key)
}

function refreshClearPrompt() {
  if (!els.clearPrompt || !els.prompt) return
  const hasText = Boolean(String(els.prompt.value || '').length)
  els.clearPrompt.classList[hasText ? 'remove' : 'add']('hidden')
}

// ── 图像设置 UI 渲染（逐个 createElement + addEventListener，不依赖事件委托）──
function clearNode(node) {
  if (!node) return
  while (node.firstChild) node.removeChild(node.firstChild)
}

function renderPills(container, values, selected, labels, onPick) {
  if (!container) return
  clearNode(container)
  for (const value of values) {
    const button = document.createElement('button')
    button.className = 'pill' + (value === selected ? ' selected' : '')
    button.textContent = labels ? labels[value] : String(value)
    button.addEventListener('click', () => onPick(value))
    container.appendChild(button)
  }
}

function parseSizeText(text) {
  const match = String(text).match(/^(\d+)x(\d+)$/i)
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null
}

function currentDimensions() {
  const explicit = parseSizeText(img.size)
  if (explicit) return explicit
  if (img.size !== 'auto') {
    try {
      const resolved = parseSizeText(resolveRatioSize(img.resolution, img.size))
      if (resolved) return resolved
    } catch (_) { /* 落到默认 */ }
  }
  return { width: 1024, height: 1024 }
}

// 比例 → 预置 CSS 形状类（0.1.8）：实机验证过 JS 设 span.style.width 不生效，
// 尺寸必须写在样式表里，这里只挂类名。
// ⚠️ 0.2.0：卡片与形状块都用 <div>，不用 <button>/<span> —— UXP 里 <button> 不保证布局子元素、
//    <span> 是 inline 元素不吃宽高，实机表现就是「卡片里只有文字、比例示意块消失」。
const SHAPE_CLASS = {
  '1:1': 'shape-11',
  '2:3': 'shape-23',
  '4:3': 'shape-43',
  '3:4': 'shape-34',
  '16:9': 'shape-169',
  '9:16': 'shape-916',
  '21:9': 'shape-219',
  auto: 'shape-auto',
}

function renderAspects() {
  if (!els.aspectGrid) return
  clearNode(els.aspectGrid)
  for (const item of ASPECT_OPTIONS) {
    const card = document.createElement('div')
    card.className = 'aspect' + (img.size === item.value ? ' selected' : '')
    const shape = document.createElement('div')
    shape.className = `shape ${SHAPE_CLASS[item.value] || 'shape-11'}`
    card.appendChild(shape)
    const label = document.createElement('div')
    label.className = 'label'
    label.textContent = item.label
    card.appendChild(label)
    card.addEventListener('click', () => {
      img.size = item.value
      saveImgState()
      renderImgSettings()
    })
    els.aspectGrid.appendChild(card)
  }
}

function renderImgSettings() {
  renderPills(els.qualityPills, QUALITY_OPTIONS, img.quality, QUALITY_LABELS, (value) => {
    img.quality = value; saveImgState(); renderImgSettings()
  })
  const meta = activeImageModelMeta()
  const allowedRes = allowedResolutionsForModel(meta)
  if (!allowedRes || !allowedRes.length) {
    if (els.resolutionGroup) els.resolutionGroup.classList.add('hidden')
    img.resolution = 'auto'
  } else {
    if (els.resolutionGroup) els.resolutionGroup.classList.remove('hidden')
    const clampedRes = clampResolutionToModel(img.resolution, allowedRes, meta)
    if (clampedRes !== img.resolution) {
      img.resolution = clampedRes
      saveImgState()
    }
    renderPills(els.resolutionPills, allowedRes, img.resolution, RESOLUTION_LABELS, (value) => {
      img.resolution = value; saveImgState(); renderImgSettings()
    })
  }
  renderPills(els.countPills, COUNT_OPTIONS, img.count, null, (value) => {
    img.count = value; saveImgState(); renderImgSettings()
  })
  if (els.align16) els.align16.className = 'switch' + (img.align16 ? ' on' : '')
  const disabled = img.size === 'auto'
  const dims = currentDimensions()
  if (els.dimW) { els.dimW.disabled = disabled; els.dimW.value = String(dims.width) }
  if (els.dimH) { els.dimH.disabled = disabled; els.dimH.value = String(dims.height) }
  renderAspects()
}

// ── 当前图层显示（0.3.0）：只读文本，让用户看清插件要处理的是哪一层 ──
// 三种态：正常「图层名 · 宽×高」/ 未打开文档 / 有文档但没选中图层。
function describeActiveLayer() {
  let photoshop
  try { photoshop = loadPhotoshop() } catch (_) { return '未打开文档' }
  const doc = photoshop.app && photoshop.app.activeDocument
  if (!doc) return '未打开文档'
  const layers = doc.activeLayers
  const layer = layers && layers[0]
  if (!layer) return '未选中图层（请在 PS 里点选一个图层）'
  const sz = layerPixelSize(layer, doc)
  const size = sz.width > 0 && sz.height > 0 ? ` · ${sz.width}×${sz.height}` : ''
  return `${layer.name || '未命名图层'}${size}`
}

function renderActiveLayerText() {
  if (!els.activeLayerText) return
  let text
  try { text = describeActiveLayer() } catch (_) { text = '读取失败' }
  els.activeLayerText.textContent = `当前图层：${text}`
}

// ── 图生图参考图层多选（0.3.1）──
// selected 存图层 id，顺序即勾选顺序（images 数组按此顺序发；第一张建议是原图/主参考）。
const REF_MAX = 4
const refState = { selected: [], autoDefault: true }

// ── 扩图（0.3.3）：缩略图 + 四边可拖扩展框；复用 i2i 链路，插件端合成大画布后当普通图生图发 ──
// UXP 坑（2026-11-18 真机应验，勿回退）：
//   ① 图层尺寸必须读 layer.bounds，不能读 doc.width/height（那是画布尺寸）；
//   ② 缩略图 <img> 用 data URI 优先、临时文件 file:// 兜底，两者都失败要写诊断文件（不能静默）；
//   ③ 拖拽绑 pointerdown/pointermove 到预览容器（并同时挂 document），只靠 document mousemove 在 UXP 收不到；
//   ④ 预览区固定尺寸、图片按 contain 反向放大占满（小图也看得清）；把手 32px 热区/20px 视觉圆点；
//      缩略图本体可拖动移动位置（等效反向扩边），与拖把手互斥；四边钳制按 active 边独立算，绝不缩放对面。
// 输出画布长边与总像素都压在上游 i2i 已验证可吃的范围内（与取图同一 2048 上限）。
const OUTPAINT_MAX_EDGE = 2048
const OUTPAINT_MAX_PIXELS = 2048 * 2048
// 扩图基图长边：发送时按此把原图缩到能留出扩展空间（大图不缩则一扩就撞 2048 上限）。
const OUTPAINT_BASE_EDGE = 1024
// 预览区固定大小（CSS .op-preview 高度 260px、宽度撑满面板）；图片按 contain 反向放大到占预览区 OP_FIT 比例，
// 余下边距留给扩边与把手热区——保证小图也看得清、四角把手不被裁掉。OP_PREVIEW_* 只是量不到实测尺寸时的兜底。
const OP_PREVIEW_W = 320
const OP_PREVIEW_H = 260
const OP_PREVIEW_PAD = 16 // 预览框内边距：给 32px 热区把手留出半边（把手一半落在扩展框外）
const OP_FIT = 0.6 // 图片在预览区里占的最大比例，其余留作扩边空间
const outpaintState = {
  edges: { left: 0, top: 0, right: 0, bottom: 0 },
  srcW: 0,
  srcH: 0,
  baseW: 0,
  baseH: 0,
  nativeW: 0,
  nativeH: 0,
  thumbUrl: '',
  thumbDataUrl: '',
  thumbFileUrl: '',
  thumbFile: null,
  loading: false,
  clamped: false,
  lastTemplate: '',
  drag: null,
}

/** 数值兼容：UXP 的 bounds 可能是 number 或 {value}。 */
function readNum(v) {
  if (typeof v === 'number') return v
  if (v && typeof v === 'object') {
    if (typeof v.value === 'number') return v.value
    if (typeof v._value === 'number') return v._value
  }
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 图层自身像素尺寸（读 layer.bounds，不是 doc.width/height）。失败回退文档尺寸。 */
function layerPixelSize(layer, doc) {
  try {
    const b = layer && layer.bounds
    if (b && typeof b === 'object') {
      const l = readNum(b.left); const t = readNum(b.top); const r = readNum(b.right); const bo = readNum(b.bottom)
      if (r > l && bo > t) return { width: Math.round(r - l), height: Math.round(bo - t) }
    }
  } catch (_) { /* 读不到 bounds 走文档尺寸兜底 */ }
  return { width: Math.round(Number(doc && doc.width) || 0), height: Math.round(Number(doc && doc.height) || 0) }
}

/** 把尺寸等比缩到长边 <= edge（原图本就不大则原样返回）。 */
function fitToEdge(w, h, edge) {
  const long = Math.max(w, h)
  if (!(w > 0) || !(h > 0) || long <= edge) return { width: Math.round(w), height: Math.round(h) }
  const s = edge / long
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) }
}

/** 按扩展方向选提示词模板（用户可改；仅在未手改时自动更新）。 */
function outpaintTemplate(dir) {
  const d = dir === 'vertical' ? '上下' : dir === 'horizontal' ? '左右' : dir === 'mixed' ? '画面外围' : '四周'
  return `将画面向${d}自然延伸，补全边缘，保持原有内容、构图与光影一致`
}

/** 由四边扩展量推断主方向（用于模板选词）。 */
function outpaintDirFromEdges(e) {
  const horiz = e.left > 0 || e.right > 0
  const vert = e.top > 0 || e.bottom > 0
  if (horiz && vert) return (e.left > 0 && e.right > 0 && e.top > 0 && e.bottom > 0) ? 'four' : 'mixed'
  if (vert) return 'vertical'
  if (horiz) return 'horizontal'
  return 'four'
}

/** 按四边扩展量计算输出画布；按上游上限等比缩放（预览与合成都用这一结果）。 */
function computeOutpaintLayout(w, h, edges) {
  const left = Math.max(0, Math.round(edges.left || 0))
  const top = Math.max(0, Math.round(edges.top || 0))
  const right = Math.max(0, Math.round(edges.right || 0))
  const bottom = Math.max(0, Math.round(edges.bottom || 0))
  const wantW = w + left + right
  const wantH = h + top + bottom
  const scale = Math.min(1, OUTPAINT_MAX_EDGE / Math.max(wantW, wantH), Math.sqrt(OUTPAINT_MAX_PIXELS / (wantW * wantH)))
  return { left, top, right, bottom, wantW, wantH, scale, width: Math.max(1, Math.round(wantW * scale)), height: Math.max(1, Math.round(wantH * scale)) }
}

/**
 * 把扩展量钳到预览区剩余空间内（room 为各轴还能扩的源像素，见 opRoom）。
 * active 是「这一步正在拖的边」：只缩这些边，另一侧原样不动——四边各管各的，绝不因为拖一边把对面也缩放掉。
 */
function clampOutpaintEdges(edges, room, active) {
  const e = { left: Math.max(0, edges.left || 0), top: Math.max(0, edges.top || 0), right: Math.max(0, edges.right || 0), bottom: Math.max(0, edges.bottom || 0) }
  const roomX = room && room.x > 0 ? room.x : 0
  const roomY = room && room.y > 0 ? room.y : 0
  const act = Array.isArray(active) ? active : []
  let clamped = false
  const axisClamp = (a, b, roomV) => {
    if (e[a] + e[b] <= roomV + 0.5) return
    clamped = true
    const actA = act.indexOf(a) !== -1
    const actB = act.indexOf(b) !== -1
    if (actA && !actB) e[a] = Math.max(0, Math.round(roomV - e[b]))
    else if (actB && !actA) e[b] = Math.max(0, Math.round(roomV - e[a]))
    else {
      const sum = e[a] + e[b]
      const k = sum > 0 ? roomV / sum : 0
      e[a] = Math.floor(e[a] * k)
      e[b] = Math.floor(e[b] * k)
    }
  }
  axisClamp('left', 'right', roomX)
  axisClamp('top', 'bottom', roomY)
  return { edges: e, clamped }
}

/** 预览/UI 用的输出尺寸（原图像素 + 扩展量，不缩放）。 */
function computeOutpaintDisplay(w, h, edges) {
  return {
    left: Math.max(0, Math.round(edges.left || 0)),
    top: Math.max(0, Math.round(edges.top || 0)),
    width: w + Math.max(0, Math.round(edges.left || 0)) + Math.max(0, Math.round(edges.right || 0)),
    height: h + Math.max(0, Math.round(edges.top || 0)) + Math.max(0, Math.round(edges.bottom || 0)),
  }
}

/** 提示词预填：仅当为空或仍等于上一份自动模板时覆盖；用户手改过就不动。 */
function syncOutpaintTemplate() {
  if (!els.prompt) return
  const tpl = outpaintTemplate(outpaintDirFromEdges(outpaintState.edges))
  const cur = els.prompt.value || ''
  if (!cur.trim() || cur === outpaintState.lastTemplate) {
    els.prompt.value = tpl
    outpaintState.lastTemplate = tpl
  }
}

/** 输出尺寸只读提示（初始=原图真实尺寸；拖到单边 2 倍被钳制时提示；发送按模型上限缩放）。 */
function renderOutpaintSizeHint(clamped) {
  if (!els.outpaintSizeHint) return
  if (!(outpaintState.srcW > 0 && outpaintState.srcH > 0)) { els.outpaintSizeHint.textContent = '输出尺寸：—（先打开文档）'; return }
  const o = computeOutpaintDisplay(outpaintState.srcW, outpaintState.srcH, outpaintState.edges)
  let extra = clamped ? '（已达最大扩展）' : '（发送按模型上限缩放）'
  els.outpaintSizeHint.textContent = `输出尺寸 ${o.width}×${o.height}${extra}`
}

/** 预览区可用像素尺寸（UXP 里 clientWidth/getBoundingClientRect 都可能读不到，逐级兜底到常量）。 */
function opPreviewMetrics() {
  let w = 0
  let h = 0
  try {
    const p = els.opPreview
    if (p) {
      w = Number(p.clientWidth) || Number(p.offsetWidth) || 0
      h = Number(p.clientHeight) || Number(p.offsetHeight) || 0
      if ((!w || !h) && typeof p.getBoundingClientRect === 'function') {
        const r = p.getBoundingClientRect() || {}
        w = w || Math.round(Number(r.width) || 0)
        h = h || Math.round(Number(r.height) || 0)
      }
    }
  } catch (_) { /* 量不到用常量 */ }
  if (!(w > 40)) w = OP_PREVIEW_W
  if (!(h > 40)) h = OP_PREVIEW_H
  return { availW: Math.max(40, w - OP_PREVIEW_PAD * 2), availH: Math.max(40, h - OP_PREVIEW_PAD * 2) }
}

/** 预览比例尺：图片按 contain 反向放大到占预览区 OP_FIT，余下留扩边空间，任何尺寸的图都尽量占满。 */
function opPreviewScale(w, h) {
  const m = opPreviewMetrics()
  return Math.min((m.availW * OP_FIT) / Math.max(1, w), (m.availH * OP_FIT) / Math.max(1, h))
}

/** 各轴还能扩多少源像素（按当前比例尺换算出预览区剩余空间）。 */
function opRoom(w, h, scale) {
  const m = opPreviewMetrics()
  const s = scale > 0 ? scale : 1
  return { x: Math.max(0, m.availW / s - w), y: Math.max(0, m.availH / s - h) }
}

/** 重建预览：外层输出框 + 内层原图缩略图（可拖动移动位置）+ 8 个把手（视觉圆点 20px、热区 32px）。 */
function renderOutpaintPreview() {
  if (!els.opPreview || !els.opStage) return
  const has = outpaintState.srcW > 0 && outpaintState.srcH > 0
  if (!has) { els.opStage.classList.add('hidden'); if (els.opLoadHint) els.opLoadHint.classList.remove('hidden'); return }
  const o = computeOutpaintDisplay(outpaintState.srcW, outpaintState.srcH, outpaintState.edges)
  const scale = opPreviewScale(outpaintState.srcW, outpaintState.srcH)
  const boxW = Math.max(8, Math.round(o.width * scale))
  const boxH = Math.max(8, Math.round(o.height * scale))
  const imgL = Math.round(o.left * scale)
  const imgT = Math.round(o.top * scale)
  const imgW = Math.max(1, Math.round(outpaintState.srcW * scale))
  const imgH = Math.max(1, Math.round(outpaintState.srcH * scale))
  els.opStage.classList.remove('hidden')
  if (els.opLoadHint) els.opLoadHint.classList.add('hidden')
  els.opStage.setAttribute('style', `width:${boxW}px;height:${boxH}px;`)
  // 拖动高亮：拖边时框线变亮 + 该把手变色；拖图时框线变亮、光标是 move。
  const drag = outpaintState.drag
  els.opStage.classList[drag && drag.kind === 'edge' ? 'add' : 'remove']('op-dragging-edge')
  els.opStage.classList[drag && drag.kind === 'move' ? 'add' : 'remove']('op-dragging-move')
  clearNode(els.opStage)
  const img = document.createElement('img')
  img.className = 'op-thumb'
  img.setAttribute('width', String(imgW))
  img.setAttribute('height', String(imgH))
  img.setAttribute('style', `left:${imgL}px;top:${imgT}px;width:${imgW}px;height:${imgH}px;`)
  const primary = outpaintState.thumbUrl || outpaintState.thumbDataUrl
  if (primary) img.setAttribute('src', primary)
  // data URI 若在 UXP 不显示，onerror 时退到临时文件 file:// 路径
  img.addEventListener('error', () => {
    if (outpaintState.thumbFileUrl && img.getAttribute('src') !== outpaintState.thumbFileUrl) {
      img.setAttribute('src', outpaintState.thumbFileUrl)
    } else if (els.opLoadHint) {
      els.opLoadHint.textContent = '缩略图无法显示（data URI 与文件路径都失败），仍可拖动调整大小'
      els.opLoadHint.classList.remove('hidden')
      void writeOutpaintThumbDiag('img data URI 与 file URL 都加载失败').then((p) => {
        if (p && els.opLoadHint) els.opLoadHint.textContent = '缩略图无法显示，仍可拖动调整大小；诊断文件：' + p
      })
    }
  })
  // 拖图片本体 = 在输出框内移动图片位置（等效反向扩边）；把手会 stopPropagation，两种拖互斥。
  img.addEventListener('mousedown', (ev) => startOutpaintMove(ev))
  img.addEventListener('pointerdown', (ev) => startOutpaintMove(ev))
  els.opStage.appendChild(img)
  const sides = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
  for (const side of sides) {
    const hd = document.createElement('div')
    const active = drag && drag.kind === 'edge' && drag.side === side
    hd.className = `op-handle op-${side}${active ? ' op-handle-active' : ''}`
    hd.setAttribute('data-side', side)
    const dot = document.createElement('div')
    dot.className = 'op-handle-dot'
    hd.appendChild(dot)
    hd.addEventListener('mousedown', (ev) => startOutpaintDrag(side, ev))
    hd.addEventListener('pointerdown', (ev) => startOutpaintDrag(side, ev))
    els.opStage.appendChild(hd)
  }
}

/** 按下后把 move/up 同时挂到预览容器与 document（UXP 事件绑定坑：两处都挂才稳）。 */
function bindOutpaintDrag() {
  const targets = []
  if (els.opPreview) targets.push(els.opPreview)
  if (typeof document !== 'undefined' && document.addEventListener) targets.push(document)
  outpaintState.dragTargets = targets
  for (const t of targets) {
    t.addEventListener('pointermove', onOutpaintDragMove)
    t.addEventListener('mousemove', onOutpaintDragMove)
    t.addEventListener('pointerup', onOutpaintDragEnd)
    t.addEventListener('mouseup', onOutpaintDragEnd)
  }
}

/** 开始拖动某个把手（pointer 优先、鼠标兜底；不用 HTML5 DnD）。 */
function startOutpaintDrag(side, ev) {
  if (!outpaintState.srcW || outpaintState.drag) return
  if (ev && ev.preventDefault) ev.preventDefault()
  if (ev && ev.stopPropagation) ev.stopPropagation()
  const scale = opPreviewScale(outpaintState.srcW, outpaintState.srcH)
  outpaintState.drag = {
    kind: 'edge',
    side,
    startX: readNum(ev && ev.clientX),
    startY: readNum(ev && ev.clientY),
    startEdges: Object.assign({}, outpaintState.edges),
    scale,
    room: opRoom(outpaintState.srcW, outpaintState.srcH, scale),
  }
  bindOutpaintDrag()
  renderOutpaintPreview()
}

/** 开始拖动图片本体：在输出框内移动图片位置，等效反向扩边。 */
function startOutpaintMove(ev) {
  if (!outpaintState.srcW || outpaintState.drag) return
  if (ev && ev.preventDefault) ev.preventDefault()
  if (ev && ev.stopPropagation) ev.stopPropagation()
  const scale = opPreviewScale(outpaintState.srcW, outpaintState.srcH)
  outpaintState.drag = {
    kind: 'move',
    side: '',
    startX: readNum(ev && ev.clientX),
    startY: readNum(ev && ev.clientY),
    startEdges: Object.assign({}, outpaintState.edges),
    scale,
    room: opRoom(outpaintState.srcW, outpaintState.srcH, scale),
  }
  bindOutpaintDrag()
  renderOutpaintPreview()
}

function onOutpaintDragMove(ev) {
  const drag = outpaintState.drag
  if (!drag) return
  const scale = drag.scale > 0 ? drag.scale : 1
  const dx = (readNum(ev && ev.clientX) - drag.startX) / scale
  const dy = (readNum(ev && ev.clientY) - drag.startY) / scale
  const s = drag.startEdges
  const e = Object.assign({}, s)
  let active = []
  if (drag.kind === 'move') {
    // 移图：往哪边移就在对面留白（右侧空间不够就被吃掉，再往外才真正扩边）。
    const mx = Math.round(dx)
    const my = Math.round(dy)
    if (mx > 0) { e.left = s.left + mx; e.right = Math.max(0, s.right - mx); active.push('left') }
    else if (mx < 0) { e.right = s.right - mx; e.left = Math.max(0, s.left + mx); active.push('right') }
    if (my > 0) { e.top = s.top + my; e.bottom = Math.max(0, s.bottom - my); active.push('top') }
    else if (my < 0) { e.bottom = s.bottom - my; e.top = Math.max(0, s.top + my); active.push('bottom') }
  } else {
    if (drag.side.indexOf('e') !== -1) { e.right = Math.max(0, Math.round(s.right + dx)); active.push('right') }
    if (drag.side.indexOf('w') !== -1) { e.left = Math.max(0, Math.round(s.left - dx)); active.push('left') }
    if (drag.side.indexOf('s') !== -1) { e.bottom = Math.max(0, Math.round(s.bottom + dy)); active.push('bottom') }
    if (drag.side.indexOf('n') !== -1) { e.top = Math.max(0, Math.round(s.top - dy)); active.push('top') }
  }
  const c = clampOutpaintEdges(e, drag.room, active)
  outpaintState.edges = c.edges
  outpaintState.clamped = c.clamped
  renderOutpaintPreview()
  renderOutpaintSizeHint(c.clamped)
}

function onOutpaintDragEnd() {
  const targets = outpaintState.dragTargets || []
  for (const t of targets) {
    if (!t || !t.removeEventListener) continue
    t.removeEventListener('pointermove', onOutpaintDragMove)
    t.removeEventListener('mousemove', onOutpaintDragMove)
    t.removeEventListener('pointerup', onOutpaintDragEnd)
    t.removeEventListener('mouseup', onOutpaintDragEnd)
  }
  outpaintState.dragTargets = []
  outpaintState.drag = null
  renderOutpaintPreview()
  syncOutpaintTemplate()
}

/** 重置四边扩展为 0（回原图尺寸）。 */
function resetOutpaintEdges() {
  outpaintState.edges = { left: 0, top: 0, right: 0, bottom: 0 }
  outpaintState.clamped = false
  renderOutpaintPreview()
  renderOutpaintSizeHint(false)
  syncOutpaintTemplate()
}

/** 取缩略图：复用取图链 → 写临时文件（文件名带时间戳，刷新前删旧的）→ 显示。 */
async function refreshOutpaintThumbnail() {
  if (modeState.mode !== 'outpaint' || outpaintState.loading) return
  outpaintState.loading = true
  if (els.opLoadHint) { els.opLoadHint.textContent = '读取缩略图…'; els.opLoadHint.classList.remove('hidden') }
  if (els.opStage) els.opStage.classList.add('hidden')
  try {
    const cap = await captureActiveLayerJpeg()
    let native = { width: 0, height: 0 }
    try {
      const ps = loadPhotoshop()
      const doc = ps.app && ps.app.activeDocument
      const layer = doc && doc.activeLayers && doc.activeLayers[0]
      native = layerPixelSize(layer, doc)
    } catch (_) { /* 读不到图层尺寸时留 0，下面按基图兜底 */ }
    const base = fitToEdge(native.width, native.height, OUTPAINT_BASE_EDGE)
    await setOutpaintThumb(cap.dataUrl)
    outpaintState.nativeW = native.width
    outpaintState.nativeH = native.height
    outpaintState.baseW = base.width
    outpaintState.baseH = base.height
    outpaintState.srcW = native.width
    outpaintState.srcH = native.height
    outpaintState.edges = { left: 0, top: 0, right: 0, bottom: 0 }
    renderOutpaintPreview()
    renderOutpaintSizeHint(false)
    syncOutpaintTemplate()
  } catch (error) {
    if (els.opLoadHint) { els.opLoadHint.textContent = '缩略图读取失败：' + errorText(error); els.opLoadHint.classList.remove('hidden') }
  } finally {
    outpaintState.loading = false
  }
}

/** 本地路径转 file URL（UXP 的 <img> 用 file:/// 更稳）。 */
function toFileUrl(p) {
  let s = String(p || '').replace(/\\/g, '/')
  if (!s) return ''
  if (/^file:\/\//i.test(s)) return s
  return 'file:///' + s.replace(/^\/+/, '')
}

/** 把缩略图写成临时文件并取显示地址；刷新前删掉上一次的文件。 */
async function setOutpaintThumb(dataUrl) {
  await cleanupOutpaintThumb()
  const uxpModule = loadUxp()
  const fs = uxpModule.storage && uxpModule.storage.localFileSystem
  outpaintState.thumbDataUrl = dataUrl || ''
  outpaintState.thumbUrl = dataUrl || ''
  outpaintState.thumbFileUrl = ''
  if (!fs || typeof fs.getTemporaryFolder !== 'function') return
  try {
    const b64 = String(dataUrl || '').replace(/^data:[^,]*,/, '')
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const temp = await fs.getTemporaryFolder()
    const name = `rasgo-opthumb-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`
    const file = await temp.createFile(name, { overwrite: true })
    await file.write(bytes, { format: uxpModule.storage.formats.binary })
    outpaintState.thumbFile = file
    try { if (file.nativePath) outpaintState.thumbFileUrl = toFileUrl(file.nativePath) } catch (_) { /* 无 nativePath 只能靠 data URI */ }
  } catch (_) { outpaintState.thumbUrl = dataUrl || '' }
}

/** 删除上一次缩略图临时文件（防积垃圾）。 */
async function cleanupOutpaintThumb() {
  const f = outpaintState.thumbFile
  outpaintState.thumbFile = null
  if (f && typeof f.delete === 'function') { try { await f.delete() } catch (_) { /* ignore */ } }
}

/** 写诊断文件：优先 UXP 插件数据目录（getDataFolder），退回临时目录（getTemporaryFolder）；返回实际落点 nativePath（拿不到返回空串）。 */
async function writeOutpaintDiagFile(title, lines, nameTag) {
  try {
    const uxpModule = loadUxp()
    const fs = uxpModule.storage && uxpModule.storage.localFileSystem
    if (!fs) return ''
    const folders = []
    if (typeof fs.getDataFolder === 'function') { try { folders.push(await fs.getDataFolder()) } catch (_) { /* 没有数据目录就退临时目录 */ } }
    if (typeof fs.getTemporaryFolder === 'function') { try { folders.push(await fs.getTemporaryFolder()) } catch (_) { /* ignore */ } }
    const tag = nameTag || 'outpaint'
    const name = `rasgo-psplugin-diag-${tag}-${Date.now()}.txt`
    const body = [title].concat(lines || []).join('\n')
    for (const folder of folders) {
      try {
        const file = await folder.createFile(name, { overwrite: true })
        await file.write(body)
        let p = ''
        try { if (file.nativePath) p = String(file.nativePath) } catch (_) { /* 无 nativePath 只返回空 */ }
        return p
      } catch (_) { /* 换下一个目录 */ }
    }
  } catch (_) { /* 诊断写不出也不影响主流程 */ }
  return ''
}

/** 缩略图两种显示方式都失败时写诊断文件（不再静默），返回落点路径。 */
async function writeOutpaintThumbDiag(reason) {
  return writeOutpaintDiagFile('扩图缩略图显示诊断', [
    `原因：${reason}`,
    `插件版本：${PLUGIN_VERSION}`,
    `data URI 长度：${String(outpaintState.thumbDataUrl || '').length}`,
    `file URL：${outpaintState.thumbFileUrl || '（无）'}`,
    `基图尺寸：${outpaintState.baseW}×${outpaintState.baseH}，原图：${outpaintState.nativeW}×${outpaintState.nativeH}`,
  ])
}

/** 读出当前文档顶层图层及其名字（参考列表与对照行共用）。失败返回空。 */
function readRefDocLayers() {
  let layers = []
  let docW = 0
  let docH = 0
  let active = null
  try {
    const photoshop = loadPhotoshop()
    const doc = photoshop.app && photoshop.app.activeDocument
    if (doc) {
      docW = Number(doc.width) || 0
      docH = Number(doc.height) || 0
      const ls = doc.layers
      for (let i = 0; i < ls.length; i += 1) layers.push(ls[i])
      active = doc.activeLayers && doc.activeLayers[0]
    }
  } catch (_) { layers = [] }
  return { layers, docW, docH, active }
}

/** 小标题行（上区「已选参考图层」/下区「其他图层」）。 */
function makeGroupTitle(text) {
  const t = document.createElement('div')
  t.className = 'ref-group-title'
  t.textContent = text
  return t
}

/** 构造一行参考图层。checked=true 为已选行（上区，带「图N」徽标+↑↓，selIdx=发送顺序下标）；
 *  checked=false 为其他行（下区，点击即勾选进上区末尾）。 */
function makeRefRow(layer, selIdx, checked, atMax, docW, docH) {
  const id = String(layer.id)
  const row = document.createElement('div')
  row.className = 'ref-row' + (checked ? ' checked ref-row-sel' : ' ref-row-other') + (!checked && atMax ? ' disabled' : '')
  const chk = document.createElement('div'); chk.className = 'ref-chk'
  row.appendChild(chk)
  if (checked) {
    const num = document.createElement('span'); num.className = 'ref-num'; num.textContent = `图${selIdx + 1}`
    row.appendChild(num)
  }
  const name = document.createElement('span'); name.className = 'ref-name'; name.textContent = layer.name || '未命名图层'
  const size = document.createElement('span'); size.className = 'ref-size'; size.textContent = (docW && docH) ? `${docW}×${docH}` : ''
  row.appendChild(name); row.appendChild(size)
  if (checked) {
    // ↑/↓ 调序微按钮：只对已选行显示，移动的是整行（上区物理顺序=发送顺序）。UXP 对 HTML5 拖拽不可靠，用微按钮代替。
    const up = document.createElement('div'); up.className = 'ref-move up' + (selIdx <= 0 ? ' disabled' : ''); up.textContent = '↑'
    up.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); if (selIdx > 0) moveRefLayer(id, -1) })
    const down = document.createElement('div'); down.className = 'ref-move down' + (selIdx >= refState.selected.length - 1 ? ' disabled' : ''); down.textContent = '↓'
    down.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); if (selIdx < refState.selected.length - 1) moveRefLayer(id, 1) })
    row.appendChild(up); row.appendChild(down)
  }
  row.addEventListener('click', () => toggleRefLayer(id))
  return row
}

/** 渲染参考图层为上下两区：上区=已选（按发送顺序，行可 ↑↓ 物理移动），下区=其他图层。
 *  refState.selected 仍是唯一事实源，只改渲染结构。随选层/开关文档刷新。当前活动图层默认勾上。 */
function renderRefLayers() {
  if (!els.refLayersList) return
  const { layers, docW, docH, active } = readRefDocLayers()
  if (layers.length) {
    const ids = layers.map((l) => String(l.id))
    // 清掉已不存在图层的勾选
    refState.selected = refState.selected.filter((id) => ids.indexOf(String(id)) !== -1)
    // 一个都没勾、且用户还没手动动过选择时，默认勾当前活动图层（用户清空后不再强行补回）
    if (refState.autoDefault && !refState.selected.length && active && ids.indexOf(String(active.id)) !== -1) refState.selected = [String(active.id)]
  }
  clearNode(els.refLayersList)
  if (!layers.length) {
    const empty = document.createElement('div')
    empty.className = 'ref-empty'
    empty.textContent = '未打开文档或无图层'
    els.refLayersList.appendChild(empty)
    renderRefHint()
    renderRefMap()
    return
  }
  const byId = {}
  for (const l of layers) byId[String(l.id)] = l
  const atMax = refState.selected.length >= REF_MAX
  // 上区：已选，严格按 refState.selected 顺序（=发送数组顺序）
  const selectedLayers = []
  for (const id of refState.selected) { const l = byId[String(id)]; if (l) selectedLayers.push(l) }
  els.refLayersList.appendChild(makeGroupTitle(`已选参考图层（${selectedLayers.length}）`))
  if (!selectedLayers.length) {
    const hint = document.createElement('div')
    hint.className = 'ref-empty'
    hint.textContent = '还没勾选，从下面「其他图层」里点选'
    els.refLayersList.appendChild(hint)
  } else {
    for (let i = 0; i < selectedLayers.length; i += 1) {
      els.refLayersList.appendChild(makeRefRow(selectedLayers[i], i, true, atMax, docW, docH))
    }
  }
  // 下区：未勾，按文档原有顺序；点击即跳进上区末尾
  const otherLayers = layers.filter((l) => refState.selected.indexOf(String(l.id)) === -1)
  els.refLayersList.appendChild(makeGroupTitle(`其他图层（${otherLayers.length}）`))
  if (!otherLayers.length) {
    const hint = document.createElement('div')
    hint.className = 'ref-empty'
    hint.textContent = '所有图层都已选为参考'
    els.refLayersList.appendChild(hint)
  } else {
    for (const layer of otherLayers) els.refLayersList.appendChild(makeRefRow(layer, -1, false, atMax, docW, docH))
  }
  renderRefHint()
  renderRefMap()
}

/** 勾选/取消一个参考图层（上限 REF_MAX，超限提示并拒绝）。 */
function toggleRefLayer(id) {
  refState.autoDefault = false // 用户已手动选择，之后不再自动补默认勾选
  const idx = refState.selected.indexOf(id)
  if (idx === -1) {
    if (refState.selected.length >= REF_MAX) { renderRefHint(`最多勾选 ${REF_MAX} 个参考图层`); return }
    refState.selected.push(id)
  } else {
    refState.selected.splice(idx, 1)
  }
  renderRefLayers()
}

/** 在已选列表里把某图层上移(-1)/下移(+1)一位；图号随位置重排，images 数组顺序跟着变。 */
function moveRefLayer(id, dir) {
  refState.autoDefault = false
  const ids = refState.selected
  const i = ids.indexOf(id)
  const j = i + dir
  if (i === -1 || j < 0 || j >= ids.length) return
  const tmp = ids[i]; ids[i] = ids[j]; ids[j] = tmp
  renderRefLayers()
}

/** 提示词上方对照行：图1=图层A · 图2=背景（随勾选/排序实时更新）。非图生图模式隐藏。 */
function renderRefMap() {
  if (!els.refMap) return
  if (modeState.mode !== 'i2i') { els.refMap.textContent = ''; els.refMap.classList.add('hidden'); return }
  els.refMap.classList.remove('hidden')
  if (!refState.selected.length) {
    els.refMap.textContent = '勾选后在提示词里用 图1、图2 指代对应图层'
    return
  }
  const nameById = {}
  const { layers } = readRefDocLayers()
  for (const l of layers) nameById[String(l.id)] = l.name || '未命名图层'
  els.refMap.textContent = refState.selected.map((id, i) => `图${i + 1}=${nameById[id] || '图层'}`).join(' · ')
}

/** 参考图层提示行：默认显示已选数量；传 msg 时显示临时提示。 */
function renderRefHint(msg) {
  if (!els.refLayersHint) return
  els.refLayersHint.textContent = msg || `已选 ${refState.selected.length} 个（最多 ${REF_MAX} 个）`
}

// 监听图层/文档变更，实时刷新「当前图层」行；注册失败静默降级（只在 init 刷一次）。
let layerListenerIds = []
function setupLayerWatcher() {
  try {
    const photoshop = loadPhotoshop()
    const action = photoshop.action
    if (!action || typeof action.addNotificationListener !== 'function') return
    const refresh = () => { renderActiveLayerText(); renderRefLayers(); renderOutpaintSizeHint(); if (modeState.mode === 'outpaint') void refreshOutpaintThumbnail() }
    for (const event of ['select', 'open', 'close']) {
      try {
        const id = action.addNotificationListener([{ event }], refresh)
        if (id) layerListenerIds.push(id)
      } catch (_) { /* 单个事件注册失败不影响其它 */ }
    }
  } catch (_) { /* 整体注册失败：静默，UI 不挂 */ }
}

// ── 模式切换（0.3.0）──
// 只切功能区的显隐，不改结构：文生图 = 改造前的界面（模型/提示词/图像设置全套）。
function renderModePills() {
  renderPills(els.modePills, MODE_OPTIONS.map((o) => o.value), modeState.mode, MODE_LABELS, (value) => {
    modeState.mode = value
    safeStorage.set(LS_MODE, value)
    renderModePills()
    applyMode()
  })
}

/** 按当前模式显隐各功能区，并把主按钮文案换成对应动作。 */
function applyMode() {
  closeAllPickers()
  const m = modeState.mode
  const toggle = (el, on) => { if (el) el.classList[on ? 'remove' : 'add']('hidden') }
  // 模型 + 提示词：文生图 / 图生图 / 扩图共用同一套（扩图 = 提示词 + 当前图层 + 方向/幅度）；超分/抠图各自独立下拉。
  toggle(els.modelField, m === 't2i' || m === 'i2i' || m === 'outpaint')
  toggle(els.promptField, m === 't2i' || m === 'i2i' || m === 'outpaint')
  // 图像设置区（质量/分辨率/尺寸/张数）：文生图与图生图共用；超分/抠图/扩图各自参数。
  toggle(els.t2iSection, m === 't2i' || m === 'i2i')
  toggle(els.upscaleSection, m === 'upscale')
  toggle(els.mattingSection, m === 'matting')
  toggle(els.outpaintSection, m === 'outpaint')
  toggle(els.opReset, m === 'outpaint')
  toggle(els.refLayersSection, m === 'i2i')
  if (els.genLabel) els.genLabel.textContent = MODE_ACTION_LABELS[m] || '生成图像'
  refreshPrimaryButton()
  renderActiveLayerText()
  renderRefMap()
  if (m === 'i2i') renderRefLayers()
  if (m === 'outpaint') {
    renderOutpaintPreview()
    renderOutpaintSizeHint(false)
    syncOutpaintTemplate()
    void refreshOutpaintThumbnail()
  } else {
    if (els.prompt && outpaintState.lastTemplate && els.prompt.value === outpaintState.lastTemplate) {
      // 离开扩图且提示词仍是自动模板 → 清掉，避免带到其它模式
      els.prompt.value = ''
      outpaintState.lastTemplate = ''
    }
    void cleanupOutpaintThumb()
  }
}

/** 把模型清单灌进下拉；preferred 若可用就选中，否则选第一个可用项。返回条目数。 */
function populateSelect(select, items, preferred) {
  if (!select) return 0
  select.textContent = ''
  if (!items.length) {
    const option = document.createElement('option')
    option.value = ''
    option.textContent = '（无可用模型）'
    select.appendChild(option)
    return 0
  }
  for (const item of items) {
    const option = document.createElement('option')
    option.value = item.value
    option.textContent = item.label
    if (item.disabled) option.disabled = true
    select.appendChild(option)
  }
  const pick = items.find((i) => i.value === preferred && !i.disabled) || items.find((i) => !i.disabled) || items[0]
  if (pick) select.value = pick.value
  return items.length
}

/** 刷新超分「当前所选模型」的说明（下拉只放名称，说明单独一行）。 */
function renderUpscaleHint() {
  if (!els.upscaleHint) return
  const id = els.upscaleModel ? els.upscaleModel.value : ''
  const info = UPSCALE_MODEL_INFO[id]
  els.upscaleHint.textContent = info ? info.hint : ''
  renderPicker('upscale')
}

/** 刷新抠图「当前所选模型」的说明（模型说明 + 固定提示，无模型时只显示固定提示）。 */
function renderMattingHint() {
  if (!els.mattingHint) return
  const id = els.mattingModel ? els.mattingModel.value : ''
  const info = MATTING_MODEL_INFO[id]
  const modelHint = info ? info.hint : ''
  els.mattingHint.textContent = modelHint ? `${modelHint}｜${MATTING_FIXED_HINT}` : MATTING_FIXED_HINT
  renderPicker('matting')
}

/** 测试连接成功后顺带加载超分/抠图模型清单（失败不影响生图，并给出明确占位提示）。 */
function setToolSelectEmpty(selectEl, text) {
  if (!selectEl) return
  clearNode(selectEl)
  const opt = document.createElement('option')
  opt.value = ''
  opt.textContent = text
  selectEl.appendChild(opt)
}

async function loadToolModels() {
  try {
    const up = await api(`${UPSCALE_ENDPOINT}/models`, { timeoutMs: 15000 })
    const items = (up.data || [])
      .filter((m) => !UPSCALE_HIDDEN_MODEL_IDS[String(m.id)])
      .map((m) => {
        const info = UPSCALE_MODEL_INFO[m.id]
        return { value: String(m.id), label: (info && info.label) || String(m.id), sub: (info && info.hint) || '' }
      })
    populateSelect(els.upscaleModel, items, UPSCALE_DEFAULT_MODEL)
    syncPickerData('upscale', items, items.length ? '' : '暂无可用模型')
    renderUpscaleHint()
  } catch (_) {
    setToolSelectEmpty(els.upscaleModel, '— 暂不可用（稍后重试）—')
    syncPickerData('upscale', [], '暂不可用（稍后重试）')
    if (els.upscaleHint) els.upscaleHint.textContent = '超分服务未响应，不影响生图'
  }
  try {
    const mat = await api(`${MATTING_ENDPOINT}/models`, { timeoutMs: 15000 })
    const items = (mat.data || []).map((m) => {
      const info = MATTING_MODEL_INFO[m.id]
      const name = (info && info.label) || String(m.id)
      const hint = (info && info.hint) || ''
      return { value: String(m.id), label: m.ready === false ? `${name}（未下载）` : name, sub: m.ready === false ? '未下载权重' : hint, disabled: m.ready === false }
    })
    populateSelect(els.mattingModel, items, MATTING_DEFAULT_MODEL)
    syncPickerData('matting', items, items.length ? '' : '暂无可用模型')
    renderMattingHint()
  } catch (_) {
    setToolSelectEmpty(els.mattingModel, '— 暂不可用（稍后重试）—')
    syncPickerData('matting', [], '暂不可用（稍后重试）')
    if (els.mattingHint) els.mattingHint.textContent = '抠图服务未响应，不影响生图'
  }
}

// ── 取图（0.3.0）：从当前活动图层取像素并编码成 JPEG data URL ──
// imaging.encodeImageData 官方只出 JPEG/base64（无 PNG 选项）。三功能喂的都是原图，无 alpha 需求，JPEG 够用。
function computeTargetSize(doc) {
  const w = Number(doc && doc.width)
  const h = Number(doc && doc.height)
  if (!(w > 0) || !(h > 0)) return null
  const long = Math.max(w, h)
  if (long <= CAPTURE_LONG_EDGE) return null // 原图不大，直接取原尺寸
  const scale = CAPTURE_LONG_EDGE / long
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) }
}

// 把候选对象逐个喂给 encodeImageData 试编码，第一个能返回非空 base64 的就是可用 imageData。
// 这是真机验证过的判据：这个 PS 版本 res.imageData 是 class PhotoshopImageData{}（typeof 是 function
// 但不可调用，抛 cannot be invoked without 'new'）——所以绝不靠 typeof 猜、也不调用它，直接交给
// encodeImageData（它本来就吃 PhotoshopImageData）。哪个候选能吃，由 encode 的成败说了算。
async function encodeFirstUsable(imaging, candidates, notes) {
  for (const c of candidates) {
    try {
      const encoded = await imaging.encodeImageData({ imageData: c.value, base64: true })
      const base64 = encoded && typeof encoded === 'object' ? encoded.base64 : encoded
      if (base64 && typeof base64 === 'string' && base64.length > 0) {
        notes.push(`✅${c.tag}`)
        return { imageData: c.value, base64 }
      }
      notes.push(`${c.tag}→空`)
    } catch (e) {
      notes.push(`${c.tag}→${String((e && e.message) || e).slice(0, 60)}`)
    }
  }
  return null
}

/**
 * 用候选链重建 RGB imageData（8-bit chunky）。真机坑（2026-11-18）：
 * 这台 PS 的 UXP imaging 不认 colorSpace:'sRGB'，报 Invalid colorSpace，合法值是 'RGB' 或省略。
 * 逐个试：{colorSpace:'RGB'} → 不带 colorSpace → {colorSpace:'sRGB'} 兜底，第一个成功的用；
 * 每步结果写 notes，全失败返回 null（由调用方决定报错还是走备用路径）。
 */
function createRgbImageDataFromBuffer(imaging, buf, width, height, notes) {
  const push = (m) => { if (notes && typeof notes.push === 'function') notes.push(m) }
  const base = { width, height, components: 3, componentSize: 8, chunky: true }
  const candidates = [
    { tag: "colorSpace:'RGB'", opts: Object.assign({}, base, { colorSpace: 'RGB' }) },
    { tag: '省略 colorSpace', opts: base },
    { tag: "colorSpace:'sRGB'", opts: Object.assign({}, base, { colorSpace: 'sRGB' }) },
  ]
  for (const c of candidates) {
    try {
      const value = imaging.createImageDataFromBuffer(buf, c.opts)
      if (value) { push(`createImageData(${c.tag}) ✅`); return value }
      push(`createImageData(${c.tag})→空`)
    } catch (e) {
      push(`createImageData(${c.tag})→${String((e && e.message) || e).slice(0, 60)}`)
    }
  }
  push('createImageDataFromBuffer 三种 colorSpace 都不可用')
  return null
}

/**
 * 取原始像素并转成「无 alpha 的 RGB imageData」——JPEG 不支持透明通道
 * （真机报 Image data with alpha cannot be encoded as jpeg）。透明像素填白（255,255,255）：
 * 填 0 会变黑边，填白送进图生图/超分语义最干净。只处理 8-bit；其它位深返回 null 走备用路径。
 */
async function pixelDataToCleanImageData(imaging, source, notes) {
  if (!source || typeof source.getData !== 'function') { notes.push('source 无 getData'); return null }
  const width = Number(source.width) || 0
  const height = Number(source.height) || 0
  const components = Number(source.components) || 4
  const componentSize = Number(source.componentSize) || 8
  const hasAlpha = source.hasAlpha === true || components === 4
  if (!(width > 0) || !(height > 0)) { notes.push(`尺寸非法 ${width}x${height}`); return null }
  if (componentSize !== 8) { notes.push(`componentSize=${componentSize} 非 8-bit，走备用`); return null }
  let raw
  try { raw = await source.getData({ chunky: true }) }
  catch (e) {
    notes.push(`getData({chunky}) 失败：${String((e && e.message) || e).slice(0, 60)}`)
    try { raw = await source.getData() } catch (e2) { notes.push(`getData() 也失败：${String((e2 && e2.message) || e2).slice(0, 60)}`); return null }
  }
  let buf = raw
  if (buf && typeof buf === 'object' && buf.data) buf = buf.data // 兼容 {data: ArrayBuffer}
  const rawKeys = raw && typeof raw === 'object' ? Object.keys(raw).join(',') : ''
  const rawByteLength = (raw && typeof raw.byteLength === 'number') ? raw.byteLength
    : (raw && raw.data && typeof raw.data.byteLength === 'number') ? raw.data.byteLength
    : (raw && typeof raw.length === 'number') ? raw.length : '?'
  notes.push(`getData 返回 typeof=${typeof raw} keys=[${rawKeys}] byteLength=${rawByteLength}`)
  if (buf instanceof ArrayBuffer) buf = new Uint8Array(buf)
  if (!buf || typeof buf.length !== 'number') {
    const k = raw && typeof raw === 'object' ? Object.keys(raw).join(',') : ''
    notes.push(`getData 返回值无法识别（typeof=${typeof raw} keys=[${k}]）`)
    return null
  }
  const px = width * height
  if (buf.length < px * components) { notes.push(`像素字节不足：${buf.length} < ${px * components}`); return null }
  const outU8 = new Uint8Array(px * 3)
  if (hasAlpha && components === 4) {
    for (let i = 0; i < px; i += 1) {
      const s = i * 4
      const o = i * 3
      if (buf[s + 3] === 0) { outU8[o] = 255; outU8[o + 1] = 255; outU8[o + 2] = 255 } // 全透明 → 填白
      else { outU8[o] = buf[s]; outU8[o + 1] = buf[s + 1]; outU8[o + 2] = buf[s + 2] }
    }
  } else if (components === 3) {
    outU8.set(buf.subarray(0, px * 3))
  } else {
    for (let i = 0; i < px; i += 1) {
      const s = i * components
      const o = i * 3
      outU8[o] = buf[s]; outU8[o + 1] = buf[s + 1]; outU8[o + 2] = buf[s + 2]
    }
  }
  if (typeof imaging.createImageDataFromBuffer !== 'function') { notes.push('imaging.createImageDataFromBuffer 不存在'); return null }
  const clean = createRgbImageDataFromBuffer(imaging, outU8, width, height, notes)
  if (!clean) return null
  notes.push(`已转 RGB（${components}→3，hasAlpha=${hasAlpha}，${width}x${height}）`)
  return clean
}

/** 全候选都编码失败时的完整探针（含 name/length/源码/getOwnPropertyNames/prototype 属性/每步尝试）。 */
function buildPixelProbe(res, notes) {
  const inner = res && res.imageData
  const keys = res && typeof res === 'object' ? Object.keys(res) : []
  const types = keys.map((k) => `${k}:${typeof res[k]}`).join(',')
  let own = '[]'
  try { own = inner && (typeof inner === 'object' || typeof inner === 'function') ? `[${Object.getOwnPropertyNames(inner).join(',')}]` : '[]' } catch (_) { /* ignore */ }
  let proto = '[]'
  try { proto = inner && inner.prototype ? `[${Object.getOwnPropertyNames(inner.prototype).join(',')}]` : '[]' } catch (_) { /* ignore */ }
  const fnInfo = typeof inner === 'function'
    ? `name=${inner.name} length=${inner.length} src=${String(inner).slice(0, 300)}`
    : `type=${typeof inner}`
  return `getPixels 形状无法编码（res typeof=${typeof res} keys=[${keys.join(',')}] ${types}｜imageData ${fnInfo}｜own=${own}｜proto=${proto}｜typeof res.getData=${typeof (res && res.getData)}｜typeof res.imageData.getData=${typeof (inner && inner.getData)}｜尝试：${notes.join(' / ')}）`
}

// ── 取图快路径（imaging.getPixels）：必须在 PS 模态作用域内 ──
// 真机 2026-11-18：res.imageData 是 class PhotoshopImageData（有 getData/width/height/components/hasAlpha），
// encodeImageData 只出 JPEG 且拒收带 alpha 的图（Image data with alpha cannot be encoded as jpeg）。
// 首选「取原始像素 → 剥 alpha/填白 → 转 RGB → 编码」，备用 getPixels(applyAlpha:false) 直接编码。
// 全部候选都失败时抛 buildPixelProbe（形状/字段/每步尝试摊开），由外层转走 saveAs 兜底。
async function captureViaImaging(photoshop, doc, layer, notes) {
  const imaging = photoshop.imaging
  if (!imaging || typeof imaging.getPixels !== 'function') {
    throw new Error(`当前 PS 不提供 imaging.getPixels（imaging=${typeof imaging}）`)
  }
  const targetSize = computeTargetSize(doc)
  const opts = { documentID: doc.id, layerID: layer.id }
  if (targetSize) opts.targetSize = targetSize
  const res = await imaging.getPixels(opts)
  const source = res && res.imageData ? res.imageData : res
  let picked = null
  try {
    const clean = await pixelDataToCleanImageData(imaging, source, notes)
    if (clean) picked = await encodeFirstUsable(imaging, [{ value: clean, tag: 'clean(RGB)' }], notes)
  } catch (e) { notes.push(`首选路径异常：${String((e && e.message) || e).slice(0, 80)}`) }
  if (!picked) {
    try {
      const res2 = await imaging.getPixels(Object.assign({}, opts, { applyAlpha: false }))
      const src2 = res2 && res2.imageData ? res2.imageData : res2
      const cands = []
      if (src2) cands.push({ value: src2, tag: 'applyAlpha:false' })
      picked = await encodeFirstUsable(imaging, cands, notes)
    } catch (e) { notes.push(`备用路径失败：${String((e && e.message) || e).slice(0, 80)}`) }
  }
  if (!picked) throw new Error(buildPixelProbe(res, notes))
  const imageData = picked.imageData
  const base64 = picked.base64
  const w = source && typeof source.width === 'number' ? source.width : (Number(doc.width) || 0)
  const h = source && typeof source.height === 'number' ? source.height : (Number(doc.height) || 0)
  const meta = `${layer.name || '未命名图层'} · 宽=${w} 高=${h} 通道=${(imageData && imageData.components) || '?'} 编码长度=${base64.length} · imaging`
  try { if (imageData && typeof imageData.dispose === 'function') imageData.dispose() } catch (_) { /* 释放失败不影响已取到的数据 */ }
  return { base64, meta, strategy: 'imaging' }
}

/** 把 UXP File.read 返回值（ArrayBuffer / TypedArray / {buffer}）统一成 Uint8Array。 */
function normalizeImageBytes(data) {
  if (!data) return null
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (data.buffer instanceof ArrayBuffer) return new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength || undefined)
  if (typeof data.length === 'number') return data instanceof Uint8Array ? data : new Uint8Array(data)
  return null
}

/** 手写 base64 编码（UXP 无 btoa）：逐 3 字节转 4 字符。 */
function bytesToBase64Manual(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let i = 0; i < u8.length; i += 3) {
    const b0 = u8[i]
    const b1 = i + 1 < u8.length ? u8[i + 1] : 0
    const b2 = i + 2 < u8.length ? u8[i + 2] : 0
    out += chars[b0 >> 2]
    out += chars[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < u8.length ? chars[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < u8.length ? chars[b2 & 63] : '='
  }
  return out
}

/** 收集文档里所有图层（递归进图层组），供存储副本前后切换/恢复可见性。 */
function collectAllLayers(doc) {
  const out = []
  const walk = (container) => {
    let ls = []
    try { ls = container && container.layers ? container.layers : [] } catch (_) { ls = [] }
    for (let i = 0; i < ls.length; i += 1) {
      const l = ls[i]
      out.push(l)
      try { if (l && l.layers && l.layers.length) walk(l) } catch (_) { /* 非组无子层 */ }
    }
  }
  walk(doc)
  return out
}

/** node 是否为 target 本身，或其祖先链上包含 target（用于判断组是否要保留可见）。 */
function layerContains(node, target) {
  if (node === target) return true
  let ls = []
  try { ls = node && node.layers ? node.layers : [] } catch (_) { ls = [] }
  for (let i = 0; i < ls.length; i += 1) {
    if (layerContains(ls[i], target)) return true
  }
  return false
}

/**
 * 兜底一（首选，不新建文档、不闪窗）：用「存储副本」导出当前图层 JPEG。
 * 只让目标图层（及其祖先组、若目标是组则其子层）可见，其余隐藏；batchPlay 的 save 描述符带 copy:true
 * （PS 的「存储副本」，不改当前文档、不需新文档）；finally 里无条件恢复所有图层可见性。
 * 透明区存 JPEG 自然变白。任何图层可见性改动都记在 finally 的恢复里，不污染用户文档。
 */
async function captureViaSaveCopy(photoshop, doc, layer, notes) {
  const uxpModule = loadUxp()
  const fs = uxpModule.storage && uxpModule.storage.localFileSystem
  if (!fs || typeof fs.getTemporaryFolder !== 'function') throw new Error('localFileSystem 不可用')
  const temp = await fs.getTemporaryFolder()
  const jpgName = `rasgo-capture-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`
  const file = await temp.createFile(jpgName, { overwrite: true })
  const token = await fs.createSessionToken(file)
  if (typeof token !== 'string') throw new Error(`save 副本 session token 不是字符串：${typeof token}`)
  const all = collectAllLayers(doc)
  if (all.indexOf(layer) === -1) all.push(layer)
  const savedVisible = all.map((l) => Boolean(l.visible))
  try {
    for (const l of all) {
      // 目标图层、其祖先组、以及（若目标是组）其子层保持可见；其余隐藏
      const keepVisible = layerContains(l, layer) || layerContains(layer, l)
      if (Boolean(l.visible) !== keepVisible) l.visible = keepVisible
    }
    const descriptor = {
      _obj: 'save',
      as: { _obj: 'JPEGFormat', quality: 8 },
      in: { _path: token, _kind: 'localFile' },
      copy: true,
      lowerCase: true,
      _options: { dialogOptions: 'dontDisplay' },
    }
    await photoshop.action.batchPlay([descriptor], {})
    const raw = await file.read({ format: uxpModule.storage.formats.binary })
    const bytes = normalizeImageBytes(raw)
    if (!bytes || bytes.length < 3) throw new Error(`保存副本读回失败（字节=${bytes ? bytes.length : 0}）`)
    if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new Error(`保存副本不是 JPEG（前 3 字节=${bytes[0]},${bytes[1]},${bytes[2]}）`)
    const base64 = bytesToBase64Manual(bytes)
    const meta = `${(layer && layer.name) || '未命名图层'} · 宽=${Number(doc.width) || 0} 高=${Number(doc.height) || 0} · 当前图层 · 编码长度=${base64.length} · 存副本`
    notes.push(`saveCopy：存副本导出 JPEG 成功（${bytes.length} 字节）`)
    return { base64, meta, strategy: 'save-copy' }
  } finally {
    try {
      for (let i = 0; i < all.length; i += 1) {
        if (Boolean(all[i].visible) !== savedVisible[i]) all[i].visible = savedVisible[i]
      }
    } catch (_) { /* 恢复失败不影响已导出的文件 */ }
    try { if (file && typeof file.delete === 'function') await file.delete() } catch (_) { /* 删不掉临时文件不影响 */ }
  }
}

/**
 * 兜底取图（不走 imaging）：用 PS 自己的 DOM 存盘导出 JPEG，绕开 getPixels/encodeImageData。
 * 建同尺寸临时文档 → duplicate 活动图层进去（不支持则复制整文档取合成图）→ flatten（透明区存 JPEG 变白）
 * → saveAs.jpg → 读回字节手写 base64。临时文档与临时文件在 finally 里一定清理。
 */
async function captureViaSaveAs(photoshop, doc, layer, notes) {
  const uxpModule = loadUxp()
  const fs = uxpModule.storage && uxpModule.storage.localFileSystem
  if (!fs || typeof fs.getTemporaryFolder !== 'function') throw new Error('localFileSystem 不可用，无法导出')
  const temp = await fs.getTemporaryFolder()
  const jpgName = `rasgo-capture-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`
  const file = await temp.createFile(jpgName, { overwrite: true })
  let createdDoc = null
  let usedComposite = false
  let strategy = 'saveAs-layer'
  try {
    const width = Number(doc.width) || 0
    const height = Number(doc.height) || 0
    const docs = photoshop.app.documents
    if (layer && typeof layer.duplicate === 'function' && docs && typeof docs.add === 'function') {
      createdDoc = await docs.add({ width, height, resolution: 72, mode: 'RGBColorMode', fill: 'transparent' })
      await layer.duplicate(createdDoc)
      notes.push('saveAs：建临时文档 + 复制活动图层')
    } else {
      if (typeof doc.duplicate !== 'function') throw new Error('layer.duplicate 与 doc.duplicate 都不可用')
      createdDoc = await doc.duplicate()
      usedComposite = true
      strategy = 'saveAs-composite'
      notes.push('saveAs：layer.duplicate 不可用，复制整文档取合成图')
    }
    if (createdDoc && typeof createdDoc.flatten === 'function') { await createdDoc.flatten(); notes.push('saveAs：flatten') }
    if (!createdDoc || !createdDoc.saveAs || typeof createdDoc.saveAs.jpg !== 'function') throw new Error('Document.saveAs.jpg 不可用')
    await createdDoc.saveAs.jpg(file, { quality: 8 }, true)
    const raw = await file.read({ format: uxpModule.storage.formats.binary })
    const bytes = normalizeImageBytes(raw)
    if (!bytes || bytes.length < 3) throw new Error(`导出文件读回失败（字节=${bytes ? bytes.length : 0}）`)
    if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new Error(`导出文件不是 JPEG（前 3 字节=${bytes[0]},${bytes[1]},${bytes[2]}）`)
    const base64 = bytesToBase64Manual(bytes)
    const meta = `${(layer && layer.name) || '未命名图层'} · 宽=${width} 高=${height} · ${usedComposite ? '合成图' : '当前图层'} · 编码长度=${base64.length} · ${usedComposite ? '合成图' : '临时文档'}`
    notes.push(`saveAs：导出 JPEG 成功（${bytes.length} 字节）`)
    return { base64, meta, strategy }
  } finally {
    try { if (createdDoc && typeof createdDoc.close === 'function') await createdDoc.close(photoshop.constants && photoshop.constants.SaveOptions ? photoshop.constants.SaveOptions.DONOTSAVECHANGES : undefined) } catch (_) { /* 关不掉临时文档不影响 */ }
    try { if (file && typeof file.delete === 'function') await file.delete() } catch (_) { /* 删不掉临时文件不影响 */ }
  }
}

/** 两条取图路都失败时，把完整诊断（错误、每步 notes、耗时）写成本地文件，状态条给路径。 */
async function writeCaptureDiag(info) {
  const uxpModule = loadUxp()
  const fs = uxpModule.storage && uxpModule.storage.localFileSystem
  if (!fs || typeof fs.getTemporaryFolder !== 'function') throw new Error('localFileSystem 不可用')
  const temp = await fs.getTemporaryFolder()
  const name = `rasgo-psplugin-diag-${Date.now()}.txt`
  const file = await temp.createFile(name, { overwrite: true })
  const lines = []
  lines.push('# Rasgo PS 插件取图诊断')
  lines.push(`时间：${new Date().toISOString()}`)
  lines.push(`插件版本：${PLUGIN_VERSION}`)
  lines.push(`文档：${info.doc && info.doc.title ? info.doc.title : '?'} 尺寸=${info.doc ? info.doc.width : '?'}x${info.doc ? info.doc.height : '?'}`)
  lines.push(`图层：${info.layer && info.layer.name ? info.layer.name : '?'}（id=${info.layer && info.layer.id}）`)
  lines.push(`耗时：${(info.timings || []).join(' / ')}`)
  lines.push('尝试路径：imaging → 存副本 → 临时文档/合成图（三条全失败才写本文件）')
  lines.push('')
  lines.push('## 每步 notes')
  for (const n of info.notes || []) lines.push(`- ${n}`)
  lines.push('')
  lines.push('## imaging 错误')
  lines.push(info.imagingError ? errorText(info.imagingError) : '（无）')
  lines.push('')
  lines.push('## 存副本（save 副本）错误')
  lines.push(info.saveCopyError ? errorText(info.saveCopyError) : '（无）')
  lines.push('')
  lines.push('## saveAs 兜底错误')
  lines.push(info.saveAsError ? errorText(info.saveAsError) : '（无）')
  await file.write(lines.join('\n'))
  try { return file.nativePath || (temp.nativePath ? `${temp.nativePath}/${name}` : name) } catch (_) { return name }
}

async function captureActiveLayerJpeg() {
  const photoshop = loadPhotoshop()
  // ⚠️ imaging.getPixels 必须在 PS 模态作用域（executeAsModal）内调用，裸调会报
  //   number=1000「only allowed from inside a modal scope」（2026-11-18 真机）。
  //   整段取图包进 withModal，文档/图层句柄也在模态内重新取一次（模态外句柄可能失效）。
  //   顺序：imaging 快路径失败 → 存副本（不新建文档、不闪窗）→ saveAs 临时文档兜底；
  //   都不通才报错并落诊断文件（本地盘可读全文，不再依赖用户截图）。
  let outcome
  try {
    outcome = await withModal(photoshop, async () => {
      const doc = photoshop.app && photoshop.app.activeDocument
      if (!doc) throw new Error('请先打开一个文档：图生图 / 超分 / 抠图都要从当前图层取图')
      const layers = doc.activeLayers
      const layer = layers && layers[0]
      if (!layer) throw new Error('当前文档没有活动图层')
      const notes = []
      const timings = []
      const t0 = Date.now()
      let imagingResult = null
      let imagingError = null
      try {
        imagingResult = await captureViaImaging(photoshop, doc, layer, notes)
      } catch (e) {
        imagingError = e
        notes.push(`imaging 快路径失败：${String((e && e.message) || e).slice(0, 200)}`)
      }
      const t1 = Date.now()
      timings.push(`imaging=${t1 - t0}ms`)
      if (imagingResult) {
        console.log(`[rasgo] imaging 取图：${notes.join(' / ')}`)
        return imagingResult
      }
      let saveCopyResult = null
      let saveCopyError = null
      try {
        saveCopyResult = await captureViaSaveCopy(photoshop, doc, layer, notes)
      } catch (e) {
        saveCopyError = e
        notes.push(`saveCopy 兜底失败：${String((e && e.message) || e).slice(0, 200)}`)
      }
      const t2 = Date.now()
      timings.push(`saveCopy=${t2 - t1}ms`)
      if (saveCopyResult) {
        console.log(`[rasgo] saveCopy 兜底取图：${notes.join(' / ')}`)
        return saveCopyResult
      }
      let saveAsResult = null
      let saveAsError = null
      try {
        saveAsResult = await captureViaSaveAs(photoshop, doc, layer, notes)
      } catch (e) {
        saveAsError = e
        notes.push(`saveAs 兜底失败：${String((e && e.message) || e).slice(0, 200)}`)
      }
      timings.push(`saveAs=${Date.now() - t2}ms`)
      if (saveAsResult) {
        console.log(`[rasgo] saveAs 兜底取图：${notes.join(' / ')}`)
        return saveAsResult
      }
      let diagPath = ''
      try {
        diagPath = await writeCaptureDiag({ doc, layer, notes, timings, imagingError, saveCopyError, saveAsError })
      } catch (de) {
        notes.push(`写诊断文件失败：${String((de && de.message) || de).slice(0, 120)}`)
      }
      throw new Error(`取图失败：imaging / 存副本 / saveAs 三条路都不通${diagPath ? `，诊断文件：${diagPath}` : ''}｜${notes.slice(-2).join(' / ')}`)
    }, { commandName: 'Rasgo 取图', interactive: false })
  } catch (error) {
    if (error && error.stagedError) throw error
    throw stageError('读取图层', error)
  }
  const picked = (outcome && outcome.result) || {}
  return { dataUrl: `data:image/jpeg;base64,${picked.base64}`, meta: picked.meta }
}

/**
 * 取多个参考图层（图生图多图，0.3.1）：按 layerIds 顺序逐层走同一条取图链
 * （imaging → 存副本 → 临时文档兜底），整批包进**同一个** executeAsModal（只一次模态进出）。
 * onProgress(i, total, layer) 供上层更新「上传参考图 i/N」进度。
 * 返回 [{ dataUrl, meta }]，顺序与 layerIds 一致。任一图层取图失败则整批中止并写诊断。
 */
async function captureLayersJpeg(layerIds, onProgress) {
  const photoshop = loadPhotoshop()
  let outcome
  try {
    outcome = await withModal(photoshop, async () => {
      const doc = photoshop.app && photoshop.app.activeDocument
      if (!doc) throw new Error('请先打开一个文档：图生图需要从参考图层取图')
      const all = collectAllLayers(doc)
      const byId = {}
      for (const l of all) byId[String(l.id)] = l
      const results = []
      for (let i = 0; i < layerIds.length; i += 1) {
        const layer = byId[String(layerIds[i])] || (doc.activeLayers && doc.activeLayers[0])
        if (!layer) throw new Error(`找不到参考图层（id=${layerIds[i]}）`)
        if (typeof onProgress === 'function') { try { onProgress(i, layerIds.length, layer) } catch (_) { /* ignore */ } }
        const notes = []
        let r = null
        let imagingError = null
        let saveCopyError = null
        let saveAsError = null
        try { r = await captureViaImaging(photoshop, doc, layer, notes) } catch (e) { imagingError = e; notes.push('imaging 失败：' + String((e && e.message) || e).slice(0, 160)) }
        if (!r) { try { r = await captureViaSaveCopy(photoshop, doc, layer, notes) } catch (e) { saveCopyError = e; notes.push('saveCopy 失败：' + String((e && e.message) || e).slice(0, 160)) } }
        if (!r) { try { r = await captureViaSaveAs(photoshop, doc, layer, notes) } catch (e) { saveAsError = e; notes.push('saveAs 失败：' + String((e && e.message) || e).slice(0, 160)) } }
        if (!r) {
          let diagPath = ''
          try { diagPath = await writeCaptureDiag({ doc, layer, notes, timings: [], imagingError, saveCopyError, saveAsError }) } catch (_) { diagPath = '' }
          throw new Error(`参考图层「${layer.name || '未命名'}」取图失败${diagPath ? `，诊断文件：${diagPath}` : ''}：${notes.slice(-2).join(' / ')}`)
        }
        results.push({ dataUrl: `data:image/jpeg;base64,${r.base64}`, meta: r.meta })
      }
      return results
    }, { commandName: 'Rasgo 取参考图', interactive: false })
  } catch (error) {
    if (error && error.stagedError) throw error
    throw stageError('读取参考图层', error)
  }
  return (outcome && outcome.result) || []
}

// ── 扩图：取当前图层原始像素 → 合成更大画布（白底，JPEG 无 alpha）→ 编码为 JPEG 发送 ──
/** 在模态作用域内读当前图层原始像素（保留通道/尺寸信息，供扩图合成）。targetSize 可指定取图尺寸。 */
async function readLayerRgba(photoshop, doc, layer, notes, targetSize) {
  const imaging = photoshop.imaging
  if (!imaging || typeof imaging.getPixels !== 'function') throw new Error('当前 PS 不提供 imaging.getPixels（扩图需要）')
  const ts = targetSize || computeTargetSize(doc)
  const opts = { documentID: doc.id, layerID: layer.id }
  if (ts) opts.targetSize = ts
  const res = await imaging.getPixels(opts)
  const source = res && res.imageData ? res.imageData : res
  if (!source || typeof source.getData !== 'function') throw new Error('getPixels 返回值无 getData（扩图需要）')
  const width = Number(source.width) || 0
  const height = Number(source.height) || 0
  const components = Number(source.components) || 4
  const componentSize = Number(source.componentSize) || 8
  const hasAlpha = source.hasAlpha === true || components === 4
  if (!(width > 0) || !(height > 0)) throw new Error(`扩图取图尺寸非法 ${width}x${height}`)
  if (componentSize !== 8) throw new Error(`扩图仅支持 8-bit，当前 componentSize=${componentSize}`)
  let raw
  try { raw = await source.getData({ chunky: true }) } catch (e) { notes.push(`getData({chunky}) 失败：${String((e && e.message) || e).slice(0, 60)}`); raw = await source.getData() }
  let buf = raw
  if (buf && typeof buf === 'object' && buf.data) buf = buf.data
  if (buf instanceof ArrayBuffer) buf = new Uint8Array(buf)
  if (!buf || typeof buf.length !== 'number') throw new Error('扩图 getData 返回值无法识别')
  if (buf.length < width * height * components) throw new Error(`扩图像素字节不足：${buf.length} < ${width * height * components}`)
  return { buf, width, height, components, hasAlpha }
}

/** 把源像素合成到按方向/幅度放大的白底 RGB 画布上（源图居中偏置，边缘留白）。 */
function buildOutpaintRgb(src, o) {
  const width = src.width
  const height = src.height
  const components = src.components
  const hasAlpha = src.hasAlpha
  const buf = src.buf
  const outW = o.width
  const outH = o.height
  const out = new Uint8Array(outW * outH * 3)
  out.fill(255) // 白底：JPEG 不能带 alpha，透明待填区按白填，模型当可补全区
  const destX = Math.round(o.left * (outW / o.wantW))
  const destY = Math.round(o.top * (outH / o.wantH))
  const destW = Math.max(1, Math.round(width * (outW / o.wantW)))
  const destH = Math.max(1, Math.round(height * (outH / o.wantH)))
  for (let dy = 0; dy < destH; dy += 1) {
    const sy = Math.min(height - 1, Math.floor((dy * height) / destH))
    const outRow = (destY + dy) * outW
    for (let dx = 0; dx < destW; dx += 1) {
      const sx = Math.min(width - 1, Math.floor((dx * width) / destW))
      const s = (sy * width + sx) * components
      const o3 = (outRow + destX + dx) * 3
      let r = buf[s]; let g = buf[s + 1]; let b = buf[s + 2]; let a = 255
      if (components === 4 && hasAlpha) a = buf[s + 3]
      if (a >= 255) { out[o3] = r; out[o3 + 1] = g; out[o3 + 2] = b }
      else { const t = a / 255; out[o3] = Math.round(r * t + 255 * (1 - t)); out[o3 + 1] = Math.round(g * t + 255 * (1 - t)); out[o3 + 2] = Math.round(b * t + 255 * (1 - t)) }
    }
  }
  return out
}

/**
 * 候选二（真机可用）：在临时 PS 文档里合成扩图画布。
 * executeAsModal 内：按原生输出尺寸建白底临时文档 → duplicate 当前图层进去 → translate 到扩展偏移
 * → 整篇 resizeImage 到上游上限 → flatten → saveAs.jpg → 读回字节手写 base64。
 * finally 里必关临时文档并删临时文件；只 duplicate，不碰用户原稿（不保存、不改其内容）。
 * 走这条的原因（2026-11-18 真机）：PHSP/27 的 encodeImageData 拒收 createImageDataFromBuffer 造的对象
 * （Invalid imageData），只认文档合成后 getPixels 出来的原生 imageData；而 saveAs.jpg 是文档级导出，绕开该限制。
 */
async function composeOutpaintViaTempDoc(photoshop, doc, layer, nativeEdges, outNative, outFinal, notes) {
  const uxpModule = loadUxp()
  const fs = uxpModule.storage && uxpModule.storage.localFileSystem
  if (!fs || typeof fs.getTemporaryFolder !== 'function') throw new Error('localFileSystem 不可用，无法走临时文档合成')
  const docs = photoshop.app && photoshop.app.documents
  if (!docs || typeof docs.add !== 'function') throw new Error('documents.add 不可用，无法建临时文档')
  if (!layer || typeof layer.duplicate !== 'function') throw new Error('Layer.duplicate 不可用，无法复制图层到临时文档')
  const temp = await fs.getTemporaryFolder()
  const file = await temp.createFile(`rasgo-outpaint-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`, { overwrite: true })
  let createdDoc = null
  try {
    createdDoc = await docs.add({ width: outNative.width, height: outNative.height, resolution: 72, mode: 'RGBColorMode', fill: 'white' })
    notes.push(`临时文档 ${outNative.width}×${outNative.height}（白底）`)
    const dup = await layer.duplicate(createdDoc)
    const target = (dup && typeof dup === 'object') ? dup : (createdDoc.layers && createdDoc.layers[0])
    let bl = 0
    let bt = 0
    try { const b = layer.bounds; bl = readNum(b.left); bt = readNum(b.top) } catch (_) { /* 读不到按 0 对齐 */ }
    const dx = Math.round(nativeEdges.left - bl)
    const dy = Math.round(nativeEdges.top - bt)
    if (dx !== 0 || dy !== 0) {
      if (!target || typeof target.translate !== 'function') throw new Error('Layer.translate 不可用，无法按扩展量摆放图层')
      await target.translate(dx, dy)
      notes.push(`图层偏移 (${dx},${dy})`)
    }
    if ((outFinal.width !== outNative.width || outFinal.height !== outNative.height) && typeof createdDoc.resizeImage === 'function') {
      const method = photoshop.constants && photoshop.constants.ResampleMethod ? photoshop.constants.ResampleMethod.BICUBIC : undefined
      await createdDoc.resizeImage(outFinal.width, outFinal.height, 72, method)
      notes.push(`整篇缩放到 ${outFinal.width}×${outFinal.height}`)
    }
    if (typeof createdDoc.flatten === 'function') { await createdDoc.flatten(); notes.push('flatten') }
    if (!createdDoc.saveAs || typeof createdDoc.saveAs.jpg !== 'function') throw new Error('Document.saveAs.jpg 不可用')
    await createdDoc.saveAs.jpg(file, { quality: 8 }, true)
    const raw = await file.read({ format: uxpModule.storage.formats.binary })
    const bytes = normalizeImageBytes(raw)
    if (!bytes || bytes.length < 3) throw new Error(`临时文档导出读回失败（字节=${bytes ? bytes.length : 0}）`)
    if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new Error(`临时文档导出不是 JPEG（前 3 字节=${bytes[0]},${bytes[1]},${bytes[2]}）`)
    notes.push(`临时文档导出 JPEG（${bytes.length} 字节）`)
    return { base64: bytesToBase64Manual(bytes) }
  } finally {
    try { if (createdDoc && typeof createdDoc.close === 'function') await createdDoc.close(photoshop.constants && photoshop.constants.SaveOptions ? photoshop.constants.SaveOptions.DONOTSAVECHANGES : undefined) } catch (_) { /* 关不掉临时文档不影响已导出数据 */ }
    try { if (file && typeof file.delete === 'function') await file.delete() } catch (_) { /* 删不掉临时文件不影响 */ }
  }
}

/** 扩图取图：模态内读像素 → 按当前四边扩展量合成大画布 → 编码 JPEG。返回 data URL 与输出尺寸。 */
async function captureOutpaintJpeg() {
  const photoshop = loadPhotoshop()
  const notes = []
  let outcome
  try {
    outcome = await withModal(photoshop, async () => {
      const doc = photoshop.app && photoshop.app.activeDocument
      if (!doc) throw new Error('请先打开一个文档：扩图需要从当前图层取图')
      const layer = (doc.activeLayers && doc.activeLayers[0]) || null
      if (!layer) throw new Error('未选中图层（请在 PS 里点选一个图层）')
      // 原生尺寸与扩展量：临时文档路线按原生像素摆放，最后整篇缩到上游上限。
      const native = (outpaintState.nativeW > 0 && outpaintState.nativeH > 0)
        ? { width: outpaintState.nativeW, height: outpaintState.nativeH }
        : layerPixelSize(layer, doc)
      const nativeEdges = {
        left: Math.max(0, Math.round(outpaintState.edges.left || 0)),
        top: Math.max(0, Math.round(outpaintState.edges.top || 0)),
        right: Math.max(0, Math.round(outpaintState.edges.right || 0)),
        bottom: Math.max(0, Math.round(outpaintState.edges.bottom || 0)),
      }
      const outNative = { width: Math.max(1, native.width + nativeEdges.left + nativeEdges.right), height: Math.max(1, native.height + nativeEdges.top + nativeEdges.bottom) }
      const layout = computeOutpaintLayout(native.width, native.height, nativeEdges)
      const outFinal = { width: layout.width, height: layout.height }

      // 候选一：插件内像素合成 + createImageDataFromBuffer + encodeImageData。
      // 真机 PHSP/27 会拒收程序化 imageData（Invalid imageData），所以它只是候选，失败立即转临时文档路线。
      try {
        const target = (outpaintState.baseW > 0 && outpaintState.baseH > 0) ? { width: outpaintState.baseW, height: outpaintState.baseH } : null
        const src = await readLayerRgba(photoshop, doc, layer, notes, target)
        const ratio = outpaintState.nativeW > 0 ? src.width / outpaintState.nativeW : 1
        const edges = {
          left: Math.round(nativeEdges.left * ratio),
          top: Math.round(nativeEdges.top * ratio),
          right: Math.round(nativeEdges.right * ratio),
          bottom: Math.round(nativeEdges.bottom * ratio),
        }
        const o = computeOutpaintLayout(src.width, src.height, edges)
        const buffer = buildOutpaintRgb(src, o)
        const imaging = photoshop.imaging
        const imgData = (imaging && typeof imaging.createImageDataFromBuffer === 'function')
          ? createRgbImageDataFromBuffer(imaging, buffer, o.width, o.height, notes)
          : null
        if (imgData) {
          const picked = await encodeFirstUsable(imaging, [{ value: imgData, tag: 'outpaint(RGB)' }], notes)
          try { if (typeof imgData.dispose === 'function') imgData.dispose() } catch (_) { /* ignore */ }
          if (picked) return { base64: picked.base64, outW: o.width, outH: o.height, srcW: src.width, srcH: src.height, route: 'buffer' }
        }
        notes.push('候选一（buffer→encode）不可用，改走临时文档路线')
      } catch (e) {
        notes.push(`候选一失败：${String((e && e.message) || e).slice(0, 160)}`)
      }

      // 候选二（真机可用）：临时 PS 文档合成 → 整篇缩放 → flatten → saveAs.jpg → 读回字节。
      const composed = await composeOutpaintViaTempDoc(photoshop, doc, layer, nativeEdges, outNative, outFinal, notes)
      return { base64: composed.base64, outW: outFinal.width, outH: outFinal.height, srcW: native.width, srcH: native.height, route: 'tempdoc' }
    }, { commandName: 'Rasgo 扩图合成', interactive: false })
  } catch (error) {
    // 合成失败时落证据文件（含尝试链），并把落点带进错误文案，下一次排查不用再猜文件在哪。
    const msg = String((error && error.message) || error)
    const path = await writeOutpaintDiagFile('扩图合成失败诊断', [
      `错误：${msg.slice(0, 300)}`,
      `插件版本：${PLUGIN_VERSION}`,
      `原图：${outpaintState.nativeW}×${outpaintState.nativeH}，基图：${outpaintState.baseW}×${outpaintState.baseH}`,
      `扩展：${JSON.stringify(outpaintState.edges)}`,
      `尝试：${notes.join(' / ') || '（无）'}`,
    ])
    const suffix = path ? `（诊断：${path}）` : ''
    if (error && error.stagedError) {
      try { error.message = String(error.message || '') + suffix } catch (_) { /* ignore */ }
      throw error
    }
    throw stageError('扩图合成', new Error(msg + suffix))
  }
  const r = outcome && outcome.result
  if (!r) throw new Error('扩图合成没有产出图像')
  return { dataUrl: `data:image/jpeg;base64,${r.base64}`, outW: r.outW, outH: r.outH, srcW: r.srcW, srcH: r.srcH }
}

function base64ToBytes(b64) {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** 按文件头判断扩展名：图生图上游可能回 JPEG，临时文件后缀要跟着变。 */
function sniffImageExt(bytes) {
  try {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    if (u8.length >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'png'
    if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return 'jpg'
    if (u8.length >= 4 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return 'webp'
  } catch (_) { /* 判断失败按 png 兜底 */ }
  return 'png'
}

// ── 并发任务（0.4.0）：分组并发 + 可停止 ──
// 槽：t2i / i2i（云端，各自独立可同时跑）/ local（超分+抠图共用，互斥）。
// 一个槽在跑不影响另一个槽；statusCloud / statusLocal 两条状态条各写各的。

/** 可被 AbortController 打断的 sleep（停止时立刻返回，不空等下一次轮询）。 */
function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(abortError()); return }
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const onAbort = () => { cleanup(); reject(abortError()) }
    function cleanup() { clearTimeout(timer); if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort) }
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort)
  })
}

// ── 结果轮询：任务表都在内存里，服务重启后 404，前端直接提示重来 ──
async function pollGenerationJob(taskId, intervalMs, signal) {
  for (;;) {
    await sleepWithSignal(intervalMs, signal)
    const data = await api(GEN_QUERY_ENDPOINT, { method: 'POST', body: { taskId }, timeoutMs: 30000, signal })
    if (!data || data.status === 'running') continue
    if (data.status === 'canceled') { const e = new Error('任务已取消'); e.canceled = true; throw e }
    if (data.status === 'error') throw new Error((data.error && (data.error.message || data.error)) || '生成失败')
    return data // done：{ status:'done', data:[…] }
  }
}

async function pollUpscaleJob(taskId, intervalMs, signal) {
  const url = `${UPSCALE_ENDPOINT}/jobs/${encodeURIComponent(taskId)}`
  for (;;) {
    await sleepWithSignal(intervalMs, signal)
    const data = await api(url, { timeoutMs: 30000, signal })
    if (!data || data.status === 'running') continue
    if (data.status === 'error') throw new Error((data.error && (data.error.message || data.error)) || '超分失败')
    return data
  }
}

/** 文生图（云端）：同步 generations 接口，停止用 AbortController 断开请求。 */
async function runT2i(state, group) {
  const prompt = (els.prompt.value || '').trim()
  if (!prompt) { showGroupStatus(group, '请输入提示词', 'err'); return }
  const model = els.model.value
  if (!model) { showGroupStatus(group, '请先点「测试连接」加载可用的生图模型', 'err'); return }
  let body
  try { body = buildRequestBody(model, prompt) } catch (error) { showGroupStatus(group, `参数有误：${errorText(error)}`, 'err'); return }
  const signal = state.controller ? state.controller.signal : undefined
  setPhase(state, group, '生成中', 'busy')
  const data = await api('/api/v1/images/generations', { method: 'POST', body, signal })
  const items = (data.data || []).filter((item) => item && item.b64_json)
  if (!items.length) {
    const serverSide = data && (data.error || data.message || data.detail)
    if (serverSide) { const text = typeof serverSide === 'string' ? serverSide : JSON.stringify(serverSide); throw new Error(`生成未返回图像：${text}`) }
    throw new Error('响应里没有图片数据')
  }
  const docSize = (body.size && parseSizeText(body.size)) || { width: 1024, height: 1024 }
  setPhase(state, group, '插入图层中', 'busy')
  let inserted = 0
  let lastInfo = null
  for (const item of items) {
    const binary = atob(item.b64_json)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    lastInfo = await placeImageAsLayer(bytes.buffer, docSize.width, docSize.height)
    inserted += 1
  }
  const seconds = ((Date.now() - state.startedAt) / 1000).toFixed(1)
  const sizeText = String(body.size || 'auto').replace('x', '×')
  const denom = Math.max(Number(body.n) || 1, items.length)
  const newDocText = (lastInfo && lastInfo.created) ? ' · 新建文档' : ''
  state.phaseText = null
  showGroupStatus(group, `已插入 ${inserted}/${denom} 张 · ${sizeText} · ${seconds}s${newDocText}`, 'ok')
  await refreshBalance()
}

/** 图生图（云端）：edits/async 提交拿 taskId → 轮询；停止走服务端 cancel-generation。 */
async function runI2i(state, group) {
  const prompt = (els.prompt.value || '').trim()
  if (!prompt) { showGroupStatus(group, '请输入提示词', 'err'); return }
  if (!els.model.value) { showGroupStatus(group, '请先点「测试连接」加载可用的生图模型', 'err'); return }
  const ids = refState.selected.slice()
  if (!ids.length) { showGroupStatus(group, '至少勾选一个参考图层', 'err'); return }
  const body = buildRequestBody(els.model.value, prompt)
  const signal = state.controller ? state.controller.signal : undefined
  setPhase(state, group, `读取参考图层 1/${ids.length}`, 'busy')
  const caps = await captureLayersJpeg(ids, (i, n, layer) => setPhase(state, group, `上传参考图 ${i + 1}/${n}（${layer.name || '图层'}）`, 'busy'))
  const images = caps.map((c) => c.dataUrl)
  const total = images.reduce((s, d) => s + String(d || '').length, 0)
  if (total > 1.2 * 1024 * 1024) setPhase(state, group, `多图上传可能超过 40 秒（共 ${images.length} 张）`, 'busy')
  else setPhase(state, group, `上传参考图 ${images.length}/${images.length}`, 'busy')
  const submit = await api('/api/v1/images/edits/async', { method: 'POST', body: Object.assign({}, body, { images }), signal })
  const taskId = submit && submit.taskId
  if (!taskId) throw new Error('服务端没有返回任务号')
  state.taskId = taskId // 供 stopTask 调 cancel-generation
  setPhase(state, group, '生成中', 'busy')
  const result = await pollGenerationJob(taskId, Number(submit.pollIntervalMs) || 3000, signal)
  const items = (result.data || []).filter((it) => it && it.b64_json)
  if (!items.length) throw new Error('图生图没有返回图片数据（可能未落盘也未回传字节）')
  const docSize = (body.size && parseSizeText(body.size)) || { width: 1024, height: 1024 }
  let inserted = 0
  for (const item of items) {
    await placeImageAsLayer(base64ToBytes(item.b64_json).buffer, docSize.width, docSize.height)
    inserted += 1
  }
  const seconds = ((Date.now() - state.startedAt) / 1000).toFixed(1)
  state.phaseText = null
  showGroupStatus(group, `已插入 ${inserted}/${Math.max(Number(body.n) || 1, items.length)} 张 · ${String(body.size || 'auto').replace('x', '×')} · ${seconds}s`, 'ok')
  await refreshBalance()
}

/** 超分（本地）：async 提交后轮询；服务端无取消口，停止用 AbortController 断开轮询。 */
async function runUpscale(state, group) {
  const model = els.upscaleModel ? els.upscaleModel.value : ''
  if (!model) throw new Error('请先点「测试连接」加载超分模型')
  const parsed = Math.round(Number(els.upscaleTarget && els.upscaleTarget.value))
  const target = Number.isFinite(parsed) && parsed >= 512 ? Math.min(parsed, 6000) : UPSCALE_DEFAULT_TARGET
  const signal = state.controller ? state.controller.signal : undefined
  setPhase(state, group, '读取图层中', 'busy')
  const cap = await captureActiveLayerJpeg()
  setPhase(state, group, `已取图层（${cap.meta}），上传中`, 'busy')
  const submit = await api(`${UPSCALE_ENDPOINT}/async`, { method: 'POST', body: { image: cap.dataUrl, model, targetLongEdge: target }, signal })
  const taskId = submit && submit.taskId
  if (!taskId) throw new Error('服务端没有返回任务号')
  state.taskId = taskId
  setPhase(state, group, '超分中', 'busy')
  const result = await pollUpscaleJob(taskId, Number(submit.pollIntervalMs) || 3000, signal)
  const item = (result.data || [])[0]
  if (!item || !item.b64_json) throw new Error('超分没有返回图片数据')
  const bytes = base64ToBytes(item.b64_json)
  const width = Math.round(Number(result.width) || 0)
  const height = Math.round(Number(result.height) || 0)
  await placeImageAsLayer(bytes.buffer, width || 1024, height || 1024)
  const seconds = ((Date.now() - state.startedAt) / 1000).toFixed(1)
  state.phaseText = null
  showGroupStatus(group, `超分完成 · ${width}×${height} · ${seconds}s`, 'ok')
}

/** 抠图（本地）：同步接口，停止用 AbortController 断开请求。 */
async function runMatting(state, group) {
  const model = els.mattingModel ? els.mattingModel.value : ''
  if (!model) throw new Error('请先点「测试连接」加载抠图模型')
  const signal = state.controller ? state.controller.signal : undefined
  setPhase(state, group, '抠图中', 'busy')
  const cap = await captureActiveLayerJpeg()
  setPhase(state, group, `已取图层（${cap.meta}），上传中`, 'busy')
  const data = await api(MATTING_ENDPOINT, { method: 'POST', body: { image: cap.dataUrl, model }, timeoutMs: SLOW_TOOL_TIMEOUT_MS, signal })
  const item = (data.data || [])[0]
  if (!item || !item.b64_json) throw new Error('抠图没有返回图片数据')
  const bytes = base64ToBytes(item.b64_json)
  const width = Math.round(Number(data.width) || 0)
  const height = Math.round(Number(data.height) || 0)
  await placeImageAsLayer(bytes.buffer, width || 1024, height || 1024)
  const seconds = ((Date.now() - state.startedAt) / 1000).toFixed(1)
  state.phaseText = null
  showGroupStatus(group, `抠图完成 · ${width}×${height} · ${seconds}s`, 'ok')
}

/** 扩图（云端）：当前图层合成大画布 → 当普通图生图发 edits/async → 轮询 → 落新图层。 */
async function runOutpaint(state, group) {
  const prompt = (els.prompt.value || '').trim()
  if (!prompt) { showGroupStatus(group, '请输入提示词', 'err'); return }
  if (!els.model.value) { showGroupStatus(group, '请先点「测试连接」加载可用的生图模型', 'err'); return }
  const e0 = outpaintState.edges
  if (!(e0.left > 0 || e0.top > 0 || e0.right > 0 || e0.bottom > 0)) { showGroupStatus(group, '请拖动四周把手设置扩展范围', 'err'); return }
  const body = { model: els.model.value, prompt, n: 1 }
  if (img.quality !== 'auto') body.quality = img.quality
  const signal = state.controller ? state.controller.signal : undefined
  setPhase(state, group, '合成扩图画布', 'busy')
  const cap = await captureOutpaintJpeg()
  if (signal && signal.aborted) throw abortError()
  setPhase(state, group, `合成完成（${cap.outW}×${cap.outH}），上传中`, 'busy')
  const submit = await api('/api/v1/images/edits/async', { method: 'POST', body: Object.assign({}, body, { images: [cap.dataUrl] }), signal })
  const taskId = submit && submit.taskId
  if (!taskId) throw new Error('服务端没有返回任务号')
  state.taskId = taskId
  setPhase(state, group, '扩图中', 'busy')
  const result = await pollGenerationJob(taskId, Number(submit.pollIntervalMs) || 3000, signal)
  const items = (result.data || []).filter((it) => it && it.b64_json)
  if (!items.length) throw new Error('扩图没有返回图片数据（可能未落盘也未回传字节）')
  let inserted = 0
  for (const item of items) {
    await placeImageAsLayer(base64ToBytes(item.b64_json).buffer, cap.outW, cap.outH)
    inserted += 1
  }
  const seconds = ((Date.now() - state.startedAt) / 1000).toFixed(1)
  state.phaseText = null
  showGroupStatus(group, `已插入 ${inserted}/${Math.max(Number(body.n) || 1, items.length)} 张 · ${cap.outW}×${cap.outH} · ${seconds}s`, 'ok')
  await refreshBalance()
}

const RUNNERS = { t2i: runT2i, i2i: runI2i, upscale: runUpscale, matting: runMatting, outpaint: runOutpaint }

/** 渲染某槽的实时进度：状态条带 Ns、主按钮「停止 · Ns」（当该槽正是当前模式时）。 */
function renderPhase(state) {
  const s = Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000))
  if (state.phaseText) showGroupStatus(state.phaseGroup, `${state.phaseText} ${s}s…`, state.phaseTone || 'busy')
  if (state.running && state === tasks[slotOfMode(modeState.mode)] && els.genLabel) els.genLabel.textContent = `停止 · ${s}s`
}

/** 切换当前阶段文案（沿用现有措辞，由计时器统一补 Ns）。 */
function setPhase(state, group, text, tone) {
  state.phaseText = text
  state.phaseGroup = group
  state.phaseTone = tone || 'busy'
  renderPhase(state)
}

/** 主按钮状态：当前模式对应槽在跑→「停止 · Ns」；本地槽被另一本地模式占用→置灰。 */
function refreshPrimaryButton() {
  if (!els.generate) return
  const m = modeState.mode
  const slot = slotOfMode(m)
  const st = tasks[slot]
  let label = MODE_ACTION_LABELS[m] || '生成图像'
  let disabled = false
  let spinning = false
  if (st.running) {
    if (slot !== 'local' || st.mode === m) {
      const s = Math.max(0, Math.floor((Date.now() - st.startedAt) / 1000))
      label = `停止 · ${s}s`
      spinning = true
    } else {
      disabled = true
    }
  }
  if (els.genLabel) els.genLabel.textContent = label
  els.generate.disabled = disabled
  if (els.genSpinner) els.genSpinner.classList[spinning ? 'add' : 'remove']('show')
}

/** 启动一个功能：占用其槽，跑完（成功/失败/停止）后释放。 */
async function startTask(mode) {
  if (!requireSettings()) return
  const slot = slotOfMode(mode)
  const st = tasks[slot]
  if (st.running) return
  st.running = true
  st.stopping = false
  st.taskId = null
  st.mode = mode
  st.startedAt = Date.now()
  st.phaseText = null
  st.controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const group = slot === 'local' ? 'local' : 'cloud'
  // 每槽独立计时器：从点按钮起算（含取图阶段），每秒刷新状态条与主按钮秒数
  if (st.timer) { try { clearInterval(st.timer) } catch (_) { /* ignore */ } }
  st.timer = setInterval(() => renderPhase(st), 1000)
  refreshPrimaryButton()
  try {
    await RUNNERS[mode](st, group)
  } catch (error) {
    handleTaskError(error, mode, st, group)
  } finally {
    // 终态统一收口：清计时器（成功/取消/停止/失败都走这里）
    if (st.timer) { try { clearInterval(st.timer) } catch (_) { /* ignore */ } st.timer = null }
    st.phaseText = null
    st.running = false
    st.stopping = false
    st.taskId = null
    st.mode = null
    st.controller = null
    refreshPrimaryButton()
  }
}

/** 任务失败/停止的分类：用户停止不当错误弹；402 拉回积分；其余按阶段前缀显示。 */
function handleTaskError(error, mode, st, group) {
  st.phaseText = null // 终态文案不受计时器刷新覆盖
  if (st.stopping || (error && (error.userAborted || error.name === 'AbortError'))) {
    if (mode === 'i2i' || mode === 'outpaint') showGroupStatus(group, '已取消', 'ok')
    else showGroupStatus(group, '已停止（服务端任务会自行结束）', 'ok')
    return
  }
  if (error && error.canceled) { showGroupStatus(group, '已取消', 'ok'); return }
  if (error && error.status === 402) { creditsEnabled = true; void refreshBalance() }
  const prefix = MODE_FAIL_PREFIX[mode] || '失败'
  if (error && error.httpError) showGroupStatus(group, `${prefix}：${error.message}`, 'err')
  else showGroupStatus(group, `${prefix}：\n${describeError(error)}`, 'err')
}

/** 停止某槽：图生图先请求服务端取消（保额度），再断开本地等待；其它功能直接断开。 */
async function stopTask(slot) {
  const st = tasks[slot]
  if (!st.running) return
  st.stopping = true
  if ((st.mode === 'i2i' || st.mode === 'outpaint') && st.taskId) {
    try { await api('/api/canvas/cancel-generation', { method: 'POST', body: { taskId: st.taskId }, timeoutMs: 8000 }) } catch (_) { /* 取消失败也照样断开 */ }
  }
  if (st.controller) { try { st.controller.abort() } catch (_) { /* ignore */ } }
  refreshPrimaryButton()
}

/** 主按钮按当前模式分发：运行中同模式=停止；本地槽被别的本地模式占用=提示忙。 */
function onGenerate() {
  const m = modeState.mode
  const slot = slotOfMode(m)
  const st = tasks[slot]
  if (st.running) {
    if (slot === 'local' && st.mode !== m) { showGroupStatus('local', '本地引擎忙，请等当前任务结束', 'err'); return }
    void stopTask(slot)
    return
  }
  void startTask(m)
}

function commitDimension(key, raw) {
  const dims = currentDimensions()
  const parsed = Math.floor(Number(raw))
  const next = Math.max(SIZE_STEP, Number.isFinite(parsed) && parsed > 0 ? parsed : dims[key])
  const width = key === 'width' ? next : dims.width
  const height = key === 'height' ? next : dims.height
  const align = (value) => (img.align16 ? ceilStep(value) : value)
  img.size = `${align(width)}x${align(height)}`
  saveImgState()
  renderImgSettings()
}

/** 请求体组装：口径见文件头注释。 */
function buildRequestBody(model, prompt) {
  const body = { model, prompt, n: img.count }
  const meta = activeImageModelMeta()
  const allowedRes = allowedResolutionsForModel(meta)
  const effectiveRes = allowedRes ? clampResolutionToModel(img.resolution, allowedRes, meta) : 'auto'
  if (img.quality !== 'auto') body.quality = img.quality
  if (allowedRes && effectiveRes !== 'auto') body.resolution = effectiveRes.toUpperCase()
  if (img.size !== 'auto') {
    if (img.size.indexOf(':') !== -1) {
      body.size = resolveRatioSize(effectiveRes, img.size)
    } else {
      const dims = parseSizeText(img.size)
      if (dims) {
        const allow8k = Boolean(allowedRes && allowedRes.indexOf('8k') !== -1)
        const safe = clampSize(dims.width, dims.height, allow8k)
        body.size = `${safe.width}x${safe.height}`
      }
    }
  }
  return body
}

// ── 插图（photoshop 模块延迟加载：UI 与事件先跑起来，再谈插图）──
// ⚠️ API 版本（0.1.4 教训）：manifest 的 host.minVersion < 23.0.0 会让 apiVersion 默认成 1，
//    apiVersion 1 下 `app.documents.add` 不存在、也没有 core.executeAsModal —— 0.1.3 实机
//    报「photoshop.app.documents.add is not a function」就是这条（当时 minVersion 写的 22.0.0）。
//    现在 manifest 显式 apiVersion:2 + minVersion 23.0.0；代码仍做双路兜底，两条路都能跑：
//    有 add 就调 add，没有就用 batchPlay 的 make 描述符建文档。
function loadPhotoshop() {
  return require('photoshop')
}
function loadUxp() {
  return require('uxp')
}

/**
 * 在 Photoshop 模态作用域里执行改动。apiVersion 2 必须包（否则报 implicit interaction 错），
 * apiVersion 1 没有 executeAsModal，直接执行。
 */
/**
 * 在 Photoshop 模态作用域里执行改动。apiVersion 2 必须包（否则报 implicit interaction 错），
 * apiVersion 1 没有 executeAsModal（强行调用会抛 "unknown exception caught"），直接执行。
 *
 * ⚠️ 0.1.5 起按 core.apiVersion 实测值判断，不按「函数存不存在」判断：
 *    v1 运行时也可能挂着 executeAsModal 这个函数，调了才炸，而且异常被宿主吞成
 *    "unknown exception caught"，排查时完全看不出是 API 版本问题。
 */
async function withModal(photoshop, fn, commandOrOptions) {
  const core = photoshop.core
  const apiVersion = core && core.apiVersion
  const usable = core && typeof core.executeAsModal === 'function' && apiVersion !== 1
  if (!usable) return { mode: 'direct', apiVersion, result: await fn() }
  const base = typeof commandOrOptions === 'string'
    ? { commandName: commandOrOptions }
    : Object.assign({}, commandOrOptions)
  // 优先带 interactive:false 尝试（部分 PS 版本用它去掉命令提示条）。若该选项不被支持而抛错，
  // 且能确认是在执行前就被拒（错误文本提到 interactive/option/invalid/unknown），才降级重试；
  // 其它错误一律不重试（fn 可能已有副作用），直接上抛。
  if (base.interactive === false) {
    try {
      return { mode: 'modal', apiVersion, result: await core.executeAsModal(fn, base) }
    } catch (e) {
      const msg = String((e && e.message) || e || '').toLowerCase()
      if (!/interactive|option|invalid|unsupported/.test(msg)) throw e
    }
  }
  const opts = { commandName: base.commandName }
  return { mode: 'modal', apiVersion, result: await core.executeAsModal(fn, opts) }
}

/** 没有打开的文档时新建一个；返回是否新建。宽高取自本次出图尺寸。 */
async function ensureDocument(photoshop, width, height) {
  if (photoshop.app.documents.length > 0) return false
  const docs = photoshop.app.documents
  if (typeof docs.add === 'function') {
    await docs.add({ width, height, resolution: 72, mode: 'RGBColorMode', fill: 'white' })
    return true
  }
  // apiVersion 1 兜底：动作描述符建文档（add 不存在时走这条）。
  await photoshop.action.batchPlay([{
    _obj: 'make',
    _target: [{ _ref: 'document' }],
    using: {
      _obj: 'document',
      width: { _unit: 'pixelsUnit', _value: width },
      height: { _unit: 'pixelsUnit', _value: height },
      resolution: { _unit: 'densityUnit', _value: 72 },
      mode: { _obj: 'RGBColorMode' },
      fill: { _enum: 'fillContents', _value: 'white' },
    },
    _options: { dialogOptions: 'dontDisplay' },
  }], {})
  return true
}

/**
 * placeEvent 失败时的诊断信息（0.1.6）。PS 只回 code:1/number:1 这种通用错误，
 * 只能靠我们自己把「文件到底写没写成、token 长什么样、发出去的描述符是什么」摊开。
 */
async function describePlaceFailure(uxpModule, file, token, written, descriptor, targetDoc, error) {
  const lines = []
  try {
    lines.push(`文件=${file && file.name ? file.name : '?'}`)
    lines.push(`写入字节=${written}`)
    let readBack = '?'
    try {
      const data = await file.read({ format: uxpModule.storage.formats.binary })
      readBack = data && typeof data.byteLength === 'number' ? data.byteLength : String(data && data.length)
    } catch (readError) {
      readBack = `读取失败(${errorText(readError)})`
    }
    lines.push(`读回字节=${readBack}${String(readBack) === String(written) ? '（一致）' : '（不一致！）'}`)
    try { if (file.nativePath) lines.push(`nativePath=${file.nativePath}`) } catch (_) { /* 某些版本不暴露 */ }
    lines.push(`token=${token ? `${String(token).slice(0, 8)}… len=${String(token).length}` : '（未取得）'}`)
    lines.push(`描述符=${JSON.stringify(descriptor).slice(0, 200)}`)
    lines.push(`目标文档=${targetDoc && targetDoc.title ? targetDoc.title : '（无）'} 图层数=${targetDoc && targetDoc.layers ? targetDoc.layers.length : '?'}`)
  } catch (diagError) {
    lines.push(`诊断收集失败：${errorText(diagError)}`)
  }
  lines.push(describeError(error))
  return lines.join('\n')
}

/**
 * 备用置入路径（不走动作描述符）：把 PNG 当独立文档打开 → 把它唯一图层 duplicate 到目标文档
 * → 关掉临时文档。用的是 DOM API（app.open / Layer.duplicate / Document.close），
 * 不依赖 placeEvent 描述符，社区里 placeEvent 被拒时这条最常用。
 */
async function placeByOpenAndDuplicate(photoshop, file, targetDoc) {
  const opened = await photoshop.app.open(file)
  try {
    const layer = opened.layers && opened.layers[0]
    if (!layer) throw new Error('打开的图片文档里没有图层')
    if (typeof layer.duplicate !== 'function') throw new Error('Layer.duplicate 不可用')
    await layer.duplicate(targetDoc)
  } finally {
    try {
      const SaveOptions = photoshop.constants && photoshop.constants.SaveOptions
      await opened.close(SaveOptions ? SaveOptions.DONOTSAVECHANGES : undefined)
    } catch (_) { /* 关不掉临时文档不影响已插入的图层 */ }
  }
}

/** 把一张 PNG 置入为新图层：先试 placeEvent（保留智能对象），被拒则退回 open+duplicate。 */
async function placeImageAsLayer(pngBytes, width, height) {
  const uxpModule = loadUxp()
  const photoshop = loadPhotoshop()
  const fs = uxpModule.storage.localFileSystem
  const written = pngBytes ? pngBytes.byteLength : 0

  // ① 写临时文件
  let file
  try {
    const temp = await fs.getTemporaryFolder()
    // 后缀按文件头定：图生图上游可能回 JPEG，写死 .png 会让部分版本按扩展名判格式出错。
    const ext = sniffImageExt(pngBytes)
    file = await temp.createFile(`rasgo-${Date.now()}-${Math.floor(Math.random() * 1000)}.${ext}`, { overwrite: true })
    await file.write(pngBytes, { format: uxpModule.storage.formats.binary })
  } catch (error) {
    throw stageError('①写临时文件', error)
  }

  // ② 模态作用域内：建文档（如需）→ 取 token → placeEvent →（失败则）open+duplicate
  let outcome
  try {
    outcome = await withModal(photoshop, async () => {
      const created = await ensureDocument(photoshop, width, height)
      const targetDoc = photoshop.app.activeDocument
      let token = null
      if (fs && typeof fs.createSessionToken === 'function') {
        try {
          token = await fs.createSessionToken(file)
        } catch (error) {
          throw stageError('③取 session token', error)
        }
      }
      if (typeof token !== 'string') throw new Error(`[③取 session token] 返回值不是字符串：${typeof token}`)

      const descriptor = {
        _obj: 'placeEvent',
        null: { _path: token, _kind: 'localFile' },
        _options: { dialogOptions: 'dontDisplay' },
      }
      try {
        await photoshop.action.batchPlay([descriptor], {})
        return { created, strategy: 'placeEvent' }
      } catch (placeError) {
        // placeEvent 被拒（实测 code:1）→ 走 DOM 备用路径，并保留诊断信息
        const diagnostics = await describePlaceFailure(uxpModule, file, token, written, descriptor, targetDoc, placeError)
        try {
          await placeByOpenAndDuplicate(photoshop, file, targetDoc)
          return { created, strategy: 'open+duplicate', diagnostics }
        } catch (fallbackError) {
          throw stageError('④placeEvent 与备用路径都失败', new Error(`${diagnostics}\n备用路径：${describeError(fallbackError)}`))
        }
      }
    }, 'Rasgo 生图 · 插入图层')
  } catch (error) {
    if (error && error.stagedError) throw error
    throw stageError(`②模态作用域 apiVersion=${photoshop.core && photoshop.core.apiVersion}`, error)
  }

  const info = (outcome && outcome.result) || {}
  return { created: Boolean(info.created), mode: outcome && outcome.mode, strategy: info.strategy, diagnostics: info.diagnostics }
}

// 文生图/图生图/超分/抠图统一走 startTask/onGenerate（0.4.0）；旧 generate()/elapsed 计时器已并入任务槽实现。


// ── 事件接线（每个元素直接绑，不用委托）──
function bindEvents() {
  els.toggleSettings.addEventListener('click', () => {
    els.settingsBox.classList.toggle('open')
  })
  els.toggleToken.addEventListener('click', () => {
    const hidden = els.token.getAttribute('type') === 'password'
    els.token.setAttribute('type', hidden ? 'text' : 'password')
    els.toggleToken.textContent = hidden ? '隐藏' : '显示'
  })
  els.saveSettings.addEventListener('click', () => {
    saveSettings()
    showStatus('设置已保存', 'ok')
    void syncCredits()
  })
  els.testConn.addEventListener('click', testConn)
  els.generate.addEventListener('click', onGenerate)
  // 服务地址 / token 改动即存（change 或失焦时写 storage；只存不主动请求，避免每次输入都打服务端）。
  const persistSettings = () => { saveSettings() }
  if (els.baseUrl) { els.baseUrl.addEventListener('change', persistSettings); els.baseUrl.addEventListener('blur', persistSettings) }
  if (els.token) { els.token.addEventListener('change', persistSettings); els.token.addEventListener('blur', persistSettings) }
  els.model.addEventListener('change', () => { safeStorage.set(LS_MODEL, els.model.value); renderPicker('model'); renderImgSettings() })
  if (els.modelPickerBtn) els.modelPickerBtn.addEventListener('click', () => togglePicker('model'))
  if (els.upscalePickerBtn) els.upscalePickerBtn.addEventListener('click', () => togglePicker('upscale'))
  if (els.mattingPickerBtn) els.mattingPickerBtn.addEventListener('click', () => togglePicker('matting'))
  if (els.modelPickerSearch) els.modelPickerSearch.addEventListener('input', () => renderPicker('model'))
  if (els.prompt) {
    els.prompt.addEventListener('input', refreshClearPrompt)
    els.prompt.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault()
        onGenerate()
      }
    })
  }
  if (els.clearPrompt) {
    els.clearPrompt.addEventListener('click', () => {
      if (els.prompt) { els.prompt.value = ''; try { els.prompt.focus() } catch (_) { /* ignore */ } }
      refreshClearPrompt()
    })
  }
  refreshClearPrompt()
  els.align16.addEventListener('click', () => {
    img.align16 = !img.align16
    saveImgState()
    renderImgSettings()
  })
  els.dimW.addEventListener('change', () => commitDimension('width', els.dimW.value))
  els.dimH.addEventListener('change', () => commitDimension('height', els.dimH.value))
  // 切换超分/抠图模型时更新说明行
  if (els.upscaleModel) els.upscaleModel.addEventListener('change', renderUpscaleHint)
  if (els.mattingModel) els.mattingModel.addEventListener('change', renderMattingHint)
  // 在线更新横幅：点击下载安装包
  if (els.updateDownload) els.updateDownload.addEventListener('click', () => { void downloadUpdate() })
  if (els.confirmUpdate) els.confirmUpdate.addEventListener('click', () => { void applyAutoUpdate() })
  if (els.cancelUpdate) els.cancelUpdate.addEventListener('click', () => { pendingPayload = null; hideUpdateConfirm() })
  // 扩图：重置按钮回原图尺寸
  if (els.opReset) els.opReset.addEventListener('click', () => resetOutpaintEdges())
  // 扩图：预览舞台空白处按下也当移图（UXP 里 <img> 不一定收到 pointer 事件，舞台兜一层；把手会 stopPropagation）
  if (els.opStage) {
    els.opStage.addEventListener('mousedown', (ev) => startOutpaintMove(ev))
    els.opStage.addEventListener('pointerdown', (ev) => startOutpaintMove(ev))
  }
}

/** 自愈：会话内删掉 UXP 扫描缓存（PS.json）。缓存只在启动扫描时写一次、退出不重写（2026-11-19 12:23 现场日志实证），
 *  会话中删掉它，下次启动必然重新扫描 fallback 目录——「隔次消失」的根治。删除失败静默（看护任务轮询兜底）。 */
function selfHealPluginCache() {
  try {
    if (!autoUpdateSupported()) return
    const fs = require('fs')
    const paths = getUpdatePaths()
    if (typeof fs.unlink !== 'function') return
    const result = fs.unlink(paths.psJson)
    if (result && typeof result.catch === 'function') result.catch(() => { /* ignore */ })
  } catch (_) { /* ignore */ }
}

/** 看护任务在 PS 关闭时套用暂存更新后会留 applied 标记：读出结果提示用户并清理（失败/无标记都静默）。 */
async function consumeAppliedUpdate() {
  try {
    if (!autoUpdateSupported()) return
    const fs = require('fs')
    const dataRoot = await getUpdateDataDir()
    const back = await fs.readFile(stageFilePath(dataRoot, 'applied.json'), 'utf8')
    const applied = JSON.parse(back)
    if (applied && applied.version) showStatus(`已自动完成更新到 ${applied.version}（重启前由看护任务套用）`, 'ok')
    try { await fs.unlink(stageFilePath(dataRoot, 'applied.json')) } catch (_) { /* ignore */ }
  } catch (_) { /* 无暂存/无标记/未支持都静默 */ }
}

function init() {
  try {
    cacheEls()
    // 自愈第一步：删掉 UXP 扫描缓存（若存在）。缓存只在启动扫描时写一次、退出不重写，会话内删掉它，
    // 下次启动必然重新扫描 fallback 目录——「隔次消失」的根治；失败静默，看护轮询兜底。
    selfHealPluginCache()
    if (els.pluginVersion) els.pluginVersion.textContent = `插件版本 v${PLUGIN_VERSION}`
    loadImgState()
    // 服务地址：localStorage 没存过 → 输入框填默认值并落盘；存过（用户自填）→ 不覆盖，只去尾斜杠展示。
    // 存量是 127.0.0.1:3230（UXP 不匹配的写法）→ 一次性迁移为 localhost:3230 并回写存储。
    const savedBaseRaw = safeStorage.get(LS_BASE)
    const savedBase = savedBaseRaw ? normalizeBaseUrlInput(savedBaseRaw) : ''
    if (savedBaseRaw && savedBase !== savedBaseRaw.replace(/\/+$/, '')) safeStorage.set(LS_BASE, savedBase)
    if (savedBase && savedBase.trim()) {
      els.baseUrl.value = savedBase.replace(/\/+$/, '')
    } else {
      els.baseUrl.value = DEFAULT_BASE_URL
      safeStorage.set(LS_BASE, DEFAULT_BASE_URL)
    }
    els.token.value = safeStorage.get(LS_TOKEN)
    renderImgSettings()
    const savedMode = safeStorage.get(LS_MODE)
    if (MODE_OPTIONS.some((o) => o.value === savedMode)) modeState.mode = savedMode
    renderModePills()
    applyMode()
    renderActiveLayerText()
    setupLayerWatcher()
    renderRefLayers()
    bindEvents()
    if (els.baseUrl.value && els.token.value) void connect({ silent: true })
    // 静默查一次最新版本：有新版才出横幅，无凭据/失败/无新版都安静。
    void checkForUpdate()
    // 看护任务已在 PS 关闭时套用的暂存更新：读标记、提示、清理。
    void consumeAppliedUpdate()
    // 正常态仅展示简洁版本提示；环境诊断仅在错误路径中附加。
    showStatus(`插件已就绪 · v${PLUGIN_VERSION}`, 'ok')
  } catch (error) {
    // 初始化失败必须显示在面板上 —— 否则远程只能看到「点了没反应」。
    try {
      showStatus(`插件初始化失败：${error && error.message ? error.message : String(error)}`, 'err')
    } catch (_) { /* 连状态条都没有时无能为力 */ }
  }
}

// 全局未捕获异常也写进状态条（UXP 里没有别的可见日志入口）。
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('error', (event) => {
    try {
      showStatus(`脚本错误：${(event && event.message) || '未知错误'}`, 'err')
    } catch (_) { /* ignore */ }
  })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init)
} else {
  init()
}
