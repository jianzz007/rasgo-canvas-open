'use strict'
// 本地视频引擎：MiniMax-H3（ComfyUI 0.37.1 独立实例，端口 8001）。
//
// 生命周期与超分 V3 / Qwen-Image 2.1 生图**完全同一套**，由 server/comfy.js 的实例工厂负责：
// 探活 → 没起就用本机 venv 拉起一个无窗口实例 → 传图 → 提交 → 轮询 → 取产物 → 闲置 5 分钟自动
// 关闭释放显存。本文件不重复实现，也不该重复实现。
//
// ⚠️ 为什么复用 genInstance 而不是新建第三个实例（设计要点，别改回去）
// ------------------------------------------------------------------
// `comfyChild` / `comfyActiveRuns` / 闲置计时器全是**每个实例私有**的状态。若给视频再建一个
// 同样指向 8001 的实例：8001 由 gen 拉起 → 视频侧永远只是 alreadyRunning、自己的 comfyChild
// 恒为 null → 视频在飞时 `gen.comfyActiveRuns` 仍是 0 → gen 的闲置计时器到点把**正在出视频的
// 那个进程** taskkill 掉（comfy.js 头部注释第 10–11 行警告过的同一个坑，只是方向反过来）。
// 复用同一句柄有两个副产品：① 同一个 comfyActiveRuns 计数天然就是生图与视频的互斥闸门；
// ② runWorkflow 里的长任务保护（+1/-1）对视频自动生效，不用另写一套。
//
// 硬件上也没有第二个选项：H3 单份要 21 GB unet + 15.7 GB text encoder，本机只有 32 GB 内存
// （实测跑 1344×768/10 s 档中途仅剩 1.6 GB，load 94%）。起第二份实例会把生图一起拖死。
//
// ⚠️ 因为是同一个进程，**闲置超时也是同一个旋钮**（COMFY_GEN_IDLE_TIMEOUT_MS，默认 5 分钟），
// 生图与视频不能各配一套。代价：两条视频之间隔超过 5 分钟就要重新加载 H3（冷加载 + Triton kernel
// 编译约 20–30 秒）。想让 8001 长驻就把它设成 0（不自动关）。
//
// 产物字节**不留在内存**：runWorkflow 用 infoOnly 只取产物坐标，GET /content 时再向 8001 现取
// （单条 mp4 1–5 MB，任务表上限 200，留着最坏能吃下几百 MB）。副作用：任务成功后若 8001 被闲置
// 关掉，产物就取不到了 —— 所以前端拿到 succeeded 要立刻回源（现有轮询逻辑正是这么做的）。
//
// 环境变量：COMFY_VIDEO_TIMEOUT_MS（单次视频上限，默认 30 分钟）
//           COMFY_VIDEO_VEDA=0（默认开 Veda 稀疏注意力）
//
// 画质/速度档位（任务体 tier 字段，2026-10-25）：speed=8/4 步 Turbo（默认，历史行为）；
// balanced=Turbo 强度 0.8 + 12/8 步；quality=摘 Turbo + 20 步基线。非 speed 档强制关 Veda
// （打分器只训了 8 步 Turbo 分布），耗时约 1.5×/2.5×。映射见 VIDEO_TIERS，接线用例在
// scripts/verify-h3-tiers.cjs。

const path = require('path')
const { randomUUID } = require('crypto')
const { genInstance } = require('./comfy')
// 产物落盘走 generate 的那套「画布资产」逻辑（与生图/超分同一个目录、同一份提示词留痕）。
// ⚠️ generate.js 对本模块的 require 是**函数内延迟**的（见 generate.js 的 isVideoBusy 调用点），
// 所以这里可以顶层 require 它；两边都改成顶层就会拿到空的 module.exports。
const { persistGeneratedMedia } = require('./generate')
const { readBlob } = require('./fsStore')
const { FPS, MAX_FRAMES, MAX_SECONDS, TRAINED_FRAMES, framesForSeconds, resolvePlan, TRAINED_PLANS, QUALITY_TIERS } = require('./h3Sizes')
// ⚠️ fsStore / canvasModel 改成**在 handleCreate 里惰性 require**，不放文件头：它们会打开
// `data/ccs.db`，而 3230 常驻时并发访问会 `database is locked`（AGENTS §3.5.4）。不这样就没法
// 脱库单测本文件的 buildWorkflow —— 与把纯映射拆进 h3Sizes.js 是同一个理由。

const MODEL_KEY = 'minimax-h3'
const MODEL_LABEL = 'MiniMax-H3（本地）'
const TEMPLATE_PATH = path.join(__dirname, '..', 'tools', 'comfy', 'h3-t2va.api.json')

/**
 * 模板里的节点 id —— 与 tools/comfy/h3-t2va.api.json 一字对应，而那份模板是照 Veda 插件
 * tools/e2e_minimax_h3.py 的 build_graph() 落的（已在 8001 上实测跑通 T2VA 分支）。
 */
const NODE = {
  unet: '1',
  lora: '2',
  veda: '3',
  clip: '4',
  vaeVideo: '5',
  vaeAudio: '6',
  cond: '7',
  noise: '8',
  sampler: '9',
  scheduler: '10',
  guider: '11',
  sample: '12',
  decodeVideo: '13',
  decodeAudio: '14',
  create: '15',
  save: '16',
}

const VIDEO_TIMEOUT_MS = Number(process.env.COMFY_VIDEO_TIMEOUT_MS || 30 * 60 * 1000)
const TASK_MAX = 200

/**
 * SaveVideo 的产物挂在 history 哪个键 —— **已实测定死：就是 `images`**（同一条目旁边还带
 * `animated: [true]`，2026-10-08 跑通 1344×768/124 帧那一次 dump 出来的）。
 * 仍多带两个候选只是为了防上游换序列化形态，不影响正确性。
 */
const ARTIFACT_KEYS = ['images', 'videos', 'gifs']

// 参数映射（尺寸档位 / 帧数网格）全部在 server/h3Sizes.js —— 那里是纯函数，可脱库单测。

// ── 模型文件名对齐 ─────────────────────────────────────────────────

/**
 * ComfyUI 校验模型名是**逐字匹配它自己扫盘列出的那份**，子目录分隔符（反斜杠 vs 正斜杠）猜错
 * 整条链就起不来。「Value not in list: unet_name: … not in []」在本项目真踩过（见 comfy.js:672
 * 那条注释）。所以这里不赌：拿 basename 去实例真实返回的下拉里找，命中就用那份逐字一致的写法。
 * 找不到就原样保留模板值让 ComfyUI 的校验错误如实冒出来 —— 不编名字、不静默换模型。
 */
const MODEL_SLOTS = [
  { node: NODE.unet, field: 'unet_name', info: 'UNETLoader', key: 'unet_name' },
  { node: NODE.lora, field: 'lora_name', info: 'LoraLoaderModelOnly', key: 'lora_name' },
  { node: NODE.clip, field: 'clip_name', info: 'CLIPLoader', key: 'clip_name' },
  { node: NODE.vaeVideo, field: 'vae_name', info: 'VAELoader', key: 'vae_name' },
  { node: NODE.vaeAudio, field: 'vae_name', info: 'VAELoader', key: 'vae_name' },
  { node: NODE.veda, field: 'predictor', info: 'VedaSparseAttention', key: 'predictor' },
]

const baseName = (value) => String(value || '').split(/[\\/]/).pop().toLowerCase()

/**
 * /object_info 里 combo 输入有**两种形态**，必须都认：
 *   旧式（core 的 legacy 节点）：[["文件A.safetensors", "文件B", …], {…}]  → 选项在 [0]
 *   v3 式（io.Schema 节点，例如 VedaSparseAttention.predictor）：["COMBO", {options: […], default: …}]
 * 只按旧式解析会把 `["COMBO", …]` 当成选项数组，于是 basename 比对永远对不上 ——
 * 表现为「实例里明明有这个模型，却报找不到模型」，联调时真踩过一次。
 */
function comboOptions(raw) {
  if (!Array.isArray(raw)) return null
  if (Array.isArray(raw[0])) return raw[0]
  if (raw[1] && Array.isArray(raw[1].options)) return raw[1].options
  return null
}

let modelLists = null
let modelListsAt = 0
const MODEL_TTL_MS = 60 * 1000

async function resolveModelNames(workflow) {
  if (!modelLists || Date.now() - modelListsAt > MODEL_TTL_MS) {
    const fetched = {}
    for (const info of new Set(MODEL_SLOTS.map((slot) => slot.info))) {
      try {
        const resp = await fetch(`${genInstance.SERVER_URL}/object_info/${info}`)
        const payload = resp.ok ? await resp.json() : null
        const required = payload && payload[info] && payload[info].input && payload[info].input.required
        for (const key of Object.keys(required || {})) {
          const options = comboOptions(required[key])
          if (options && options.length && typeof options[0] === 'string') fetched[`${info}#${key}`] = options
        }
      } catch {
        // 服务没起 / 节点不存在：留空，下面按「没匹配到就沿用模板值」处理，不误报成「没装模型」
      }
    }
    modelLists = fetched
    modelListsAt = Date.now()
  }
  const missing = []
  for (const slot of MODEL_SLOTS) {
    const wanted = workflow[slot.node] && workflow[slot.node].inputs[slot.field]
    const list = modelLists[`${slot.info}#${slot.key}`]
    if (!wanted || !list) continue
    const hit = list.find((item) => baseName(item) === baseName(wanted))
    if (hit) workflow[slot.node].inputs[slot.field] = hit
    else missing.push(`${slot.field} ← ${wanted}`)
  }
  return missing
}

// ── 就绪闸门 ───────────────────────────────────────────────────────

/**
 * 等实例「真的能用」，而不是「端口通了」。
 * ⚠️ 实测踩到的时序坑：`/system_stats` 里的 comfyui_version 在**自定义节点导入之前**就已经可读，
 * 所以 `ensureComfyService()` 返回 ≠ 引擎就绪。探针在启动后约 40 秒提交时，
 * `VedaSparseAttention` 还没注册，ComfyUI 直接在校验阶段把工作流拒了。
 */
const READY_NODES_CORE = ['MiniMaxH3ImageToVideo', 'SaveVideo', 'CreateVideo', 'VAEDecodeAudio']
/** 参考视频/音频才用到的 core 节点（LoadVideo/GetVideoComponents/LoadAudio），按需探测。 */
const READY_NODES_MEDIA = ['LoadVideo', 'GetVideoComponents', 'LoadAudio']
const READY_TIMEOUT_MS = Number(process.env.COMFY_VIDEO_READY_TIMEOUT_MS || 120 * 1000)

async function waitEngineReady({ needVeda, needMedia }) {
  const wanted = [
    ...READY_NODES_CORE,
    ...(needVeda ? ['VedaSparseAttention'] : []),
    ...(needMedia ? READY_NODES_MEDIA : []),
  ]
  const deadline = Date.now() + READY_TIMEOUT_MS
  let absent = wanted
  while (Date.now() < deadline) {
    const present = []
    for (const node of wanted) {
      try {
        const resp = await fetch(`${genInstance.SERVER_URL}/object_info/${node}`)
        const payload = resp.ok ? await resp.json() : null
        if (payload && payload[node]) present.push(node)
      } catch {
        // 还在导入中：这一轮当作没就绪
      }
    }
    absent = wanted.filter((node) => !present.includes(node))
    if (!absent.length) return
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error(
    `本地 ComfyUI 里没有这些节点：${absent.join('、')}。`
    + 'MiniMax-H3 的工作流要用 0.37.1 那台实例（端口 8001），且 Veda 加速需要 '
    + 'data\\custom_nodes\\Veda-on-ComfyUI 插件；装完请重启该实例。',
  )
}

// ── 工作流组装 ─────────────────────────────────────────────────────

/**
 * 关掉 Veda = 把 #11 BasicGuider 的 model 接回 #2 LoRA，并把 #3 整个摘掉。
 * 这是分布外档位（图生视频的首帧条件、非训练尺寸）的**同 seed 对照开关**，官方 UI 模板靠
 * core 的 ComfySwitchNode 做同一件事。
 * ⚠️ 别用 `generated_sparsity: "0%"` 当「只量化不稀疏」的对照组 —— 实测那样整个节点会退回
 * 模型自己的全注意力（日志 `fell back to full attention`），等于就是 dense。
 */
function applyVeda(workflow, enabled) {
  if (enabled) return
  if (workflow[NODE.guider]) workflow[NODE.guider].inputs.model = [NODE.lora, 0]
  delete workflow[NODE.veda]
}

/**
 * 档位落地：turbo 档只改 LoRA 强度；非 turbo 档（quality）把 #2 从模型链上**整个摘掉**
 * （不是把强度设 0 —— bf16 LoRA 权重照样占显存），所有还指向 #2/#3 的 model 输入统一改接
 * #1 基座。⚠️ 模板里 BasicScheduler(#10) 的 model 也吃 LoRA 输出，漏接它会在采样阶段直接报
 * 「节点不存在」—— scheduler 和 guider 必须一起改。
 */
function applyTurbo(workflow, tierPlan) {
  if (tierPlan.turbo) {
    if (workflow[NODE.lora] && workflow[NODE.lora].inputs) workflow[NODE.lora].inputs.strength_model = tierPlan.strength
    return
  }
  delete workflow[NODE.lora]
  for (const id of [NODE.scheduler, NODE.guider]) {
    const node = workflow[id]
    if (node && node.inputs && Array.isArray(node.inputs.model) && node.inputs.model[0] !== NODE.unet) {
      node.inputs.model = [NODE.unet, 0]
    }
  }
}

/**
 * 三种任务共用同一张模板（其余 10 个节点一模一样，Veda 的 e2e 也是这么做的），只切下面这几处。
 * 拆成两张模板一定会漂，所以刻意不做。
 *
 *  - `fl`  = 文生视频 / 首帧 / 首尾帧（`MiniMaxH3ImageToVideo`，UNET 名里的 **FL**2VA 就是 First-Last）
 *  - `ref` = 多图参考生视频 R2VA（`MiniMaxH3ReferenceToVideo`，要换 UNET + 换 4 步 Turbo LoRA，
 *            所以 **steps 也从 8 变成 4**）
 *
 * ⚠️ R2VA 在 Veda 打分器的训练分布外（README 把 "R2VA / FL2VA references" 与"其他尺寸/步数"并列
 * 列为训练外）。用户拍板 r2v 也默认开 Veda，那就必须靠「Veda 关」这个开关做同 seed 对照。
 */
const TASK_MODELS = {
  fl: {
    unet: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
    lora: 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
    steps: 8,
  },
  ref: {
    unet: 'minimax_h3_ref2va_pruned_int8_convrot.safetensors',
    lora: 'minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors',
    steps: 4,
  },
}

/**
 * 画质/速度三档位（2026-10-25 用户拍板，任务体 `tier` 字段）。
 *
 * 官方口径（docs.comfy.org H3 教程）：关 Lightning LoRA 的基线是 20 步；蒸馏档比基线
 * 「更平滑、细节更少」；「音频在联合去噪中比画面收敛慢。语音与音色建议 12+ 步；8 步时音频
 * 常为弱项」；4 步 turbo 「可能几乎贴不上参考」。中间档配方出自官方给 turbo 档的回退建议：
 * 「可提高 turbo_steps 并降低 turbo_model_strength（小于 1）换回基线质感。例：4 步文件用
 * 6–8 步、强度约 0.8」——fl 的 8 步文件按同比例取 12 步。
 *
 * ⚠️ 非 speed 档强制关 Veda：打分器只训了「8 步 Turbo + 1344×768 等四尺寸 + 5/10/14 秒」
 * 这一个分布（Veda README 原话：其他步数「能用，但不在训练分布内，建议和全注意力对比确认」）。
 * 质量档的字面语义就是「无加速近似」，所以这两档 veda 一律 false —— 基线质感不打折，
 * 想做同 seed 稀疏对照的人用 speed 档的「Veda 开关」就够了。
 *
 * 耗时倍率按官方「turbo 缩的是 schedule 不是单步」线性估算：balanced ≈ 1.5×，quality ≈ 2.5×。
 */
const VIDEO_TIERS = {
  speed: { turbo: true, strength: 1.0, stepsFl: 8, stepsRef: 4 },
  balanced: { turbo: true, strength: 0.8, stepsFl: 12, stepsRef: 8 },
  quality: { turbo: false, strength: null, stepsFl: 20, stepsRef: 20 },
}

/**
 * `ref_images` 是 Autogrow `TemplatePrefix(prefix="ref_image_", min=0, max=9)`，而
 * `names = [f"{prefix}{i}" for i in range(max)]`（comfy_api/latest/_io.py:1127）→ **槽名 0-based、上限 9**。
 * API 格式下键是 `ref_images.ref_image_0`（`finalize_prefix` 用 `.` 拼接）。
 * ref_videos / ref_video_audios / ref_audios 同构（上限都是 3，见 nodes_minimax_h3.py 的 schema）。
 */
const MAX_REFERENCE_IMAGES = 9
const MAX_REFERENCE_VIDEOS = 3
const MAX_REFERENCE_AUDIOS = 3
const REF_NODE_BASE = 20
/** LoadVideo+GetVideoComponents 占两个 id（一个文件拆帧+音轨），独立音频只占一个。 */
const REF_VIDEO_NODE_BASE = 40
const REF_AUDIO_NODE_BASE = 50

function buildWorkflow({ prompt, plan, frames, seed, veda, sparsity, audio, refMode, referenceNames, referenceVideoNames, referenceAudioNames, tier }) {
  const refs = Array.isArray(referenceNames) ? referenceNames.filter(Boolean) : []
  const refVideos = Array.isArray(referenceVideoNames) ? referenceVideoNames.filter(Boolean) : []
  const refAudios = Array.isArray(referenceAudioNames) ? referenceAudioNames.filter(Boolean) : []
  // 参考视频/音频只有 R2VA 节点收（handleCreate 已挡 fl 模式带媒体参考，这里兜底防直接调 API）
  const task = refMode === 'ref' && (refs.length || refVideos.length || refAudios.length) ? 'ref' : 'fl'
  const models = TASK_MODELS[task]
  // 未知档位按 speed 兜底（handleCreate 已做白名单校验，这里是双保险，别让坏值走进 8001）
  const tierPlan = VIDEO_TIERS[tier] || VIDEO_TIERS.speed
  const workflow = genInstance.loadTemplate(TEMPLATE_PATH)
  const patch = (nodeId, field, value) => {
    if (value === undefined || value === null) return
    if (workflow[nodeId] && workflow[nodeId].inputs) workflow[nodeId].inputs[field] = value
  }
  const loadImage = (nodeId, name, title) => {
    workflow[nodeId] = {
      class_type: 'LoadImage',
      inputs: { image: name, upload: 'image' },
      _meta: { title },
    }
    return [nodeId, 0]
  }
  patch(NODE.unet, 'unet_name', models.unet)
  patch(NODE.lora, 'lora_name', models.lora)
  patch(NODE.scheduler, 'steps', task === 'ref' ? tierPlan.stepsRef : tierPlan.stepsFl)
  patch(NODE.noise, 'noise_seed', seed)
  patch(NODE.save, 'filename_prefix', 'canvas/h3')
  if (veda) {
    patch(NODE.veda, 'generated_sparsity', sparsity)
    patch(NODE.veda, 'reference_sparsity', sparsity)
  }
  applyVeda(workflow, veda)
  applyTurbo(workflow, tierPlan)
  // 不要音轨时只掐 #15 的 audio 输入：#14 VAEDecodeAudio 与 #6 音频 VAE 因此没有下游，
  // ComfyUI 会把它们整段剪掉不执行（不用手动删节点）。CreateVideo 的 audio 本身是 optional。
  if (audio === false && workflow[NODE.create]) delete workflow[NODE.create].inputs.audio

  if (task === 'ref') {
    // ⚠️ 必须**整节点重建**而不是 patch：两种任务的输入集不同，残留的 first_frame / last_frame
    // 会被 R2VA 节点当成未知键（或直接被忽略），是一类会"看着跑通了其实没生效"的脏输入。
    // ⚠️ prompt 里**不要**自己加 `<Picture N>`：tokenizer 已经按槽序自动插好标签和图像 token
    //   （comfy/text_encoders/minimax.py:169-176），再注入一遍就是重复标签。
    const inputs = {
      clip: ['4', 0],
      vae: ['5', 0],
      audio_vae: ['6', 0],
      prompt,
      width: plan.width,
      height: plan.height,
      length: frames,
      ref_image_size: 'match',
    }
    refs.slice(0, MAX_REFERENCE_IMAGES).forEach((name, index) => {
      inputs[`ref_images.ref_image_${index}`] = loadImage(
        String(REF_NODE_BASE + index), name, `LoadImage（参考图 ${index + 1} → <Picture ${index + 1}>）`,
      )
    })
    // 参考视频：LoadVideo + GetVideoComponents 拆成帧序列与音轨，分别进 ref_video_N / ref_video_audio_N
    //（节点按编号配对，soundtrack 会拿到自己的 <Audio j> 标签）。文件本身没有声轨时 GetVideoComponents
    // 的第 2 个输出是 None，R2VA 节点把它当「无声参考视频」处理（soundtrack is not None 判定），不用我们判。
    refVideos.slice(0, MAX_REFERENCE_VIDEOS).forEach((name, index) => {
      const loadId = String(REF_VIDEO_NODE_BASE + index * 2)
      const compId = String(REF_VIDEO_NODE_BASE + index * 2 + 1)
      workflow[loadId] = {
        class_type: 'LoadVideo',
        inputs: { file: name },
        _meta: { title: `LoadVideo（参考视频 ${index + 1} → <Video ${index + 1}>）` },
      }
      workflow[compId] = {
        class_type: 'GetVideoComponents',
        inputs: { video: [loadId, 0] },
        _meta: { title: `拆参考视频 ${index + 1}（帧 → <Video ${index + 1}>，音轨 → <Audio>）` },
      }
      inputs[`ref_videos.ref_video_${index}`] = [compId, 0]
      inputs[`ref_video_audios.ref_video_audio_${index}`] = [compId, 1]
    })
    refAudios.slice(0, MAX_REFERENCE_AUDIOS).forEach((name, index) => {
      const loadId = String(REF_AUDIO_NODE_BASE + index)
      workflow[loadId] = {
        class_type: 'LoadAudio',
        inputs: { audio: name },
        _meta: { title: `LoadAudio（参考音频 ${index + 1} → <Audio>）` },
      }
      inputs[`ref_audios.ref_audio_${index}`] = [loadId, 0]
    })
    workflow[NODE.cond] = {
      class_type: 'MiniMaxH3ReferenceToVideo',
      inputs,
      _meta: { title: 'H3 参考生视频（多图参考 R2VA）' },
    }
  } else {
    patch(NODE.cond, 'prompt', prompt)
    patch(NODE.cond, 'width', plan.width)
    patch(NODE.cond, 'height', plan.height)
    patch(NODE.cond, 'length', frames)
    const slotOf = [
      ['first_frame', '首帧'],
      ['last_frame', '尾帧'],
    ]
    slotOf.forEach(([field, label], index) => {
      const name = refs[index]
      if (!name) return
      patch(NODE.cond, field, loadImage(String(REF_NODE_BASE + index), name, `LoadImage（${label}）`))
    })
  }
  return workflow
}

// ── Veda 诊断（ws 自报文本 → 界面一行）───────────────────────────────

/**
 * 把 ComfyUI 通过 websocket 推来的节点自报文本压成「一行能看完的诊断」。
 *
 * 为什么必须走 ws：`Attention computed: 12.8% of full attention (87.2% skipped)` 这类行是 Veda
 * 用 `PromptServer.send_progress_text()` 发的，**只进 ws 二进制帧、不进 /history**
 * （见 ComfyUI/server.py:1472 与 Veda-on-ComfyUI/veda_comfy/status.py:50），轮询永远拿不到。
 *
 * 为什么要透传：Veda 是「学出来的稀疏注意力」，省了多少是**每次跑完才知道**的实测值，
 * 不是档位名。12.8% 说明加速件真在工作，100% 说明它没接管或中途回退了全注意力 —— 这两种
 * 情况出片画质完全不同，只回一个「成功」用户无从判断这一条能不能用。
 *
 * 纯函数、不碰网络、不碰库 —— 所以能脱库单测（scripts/verify-h3-sizes.cjs 直接喂假事件）。
 *
 * @param {Array<{node: string, text: string}>} events
 * @param {boolean} veda 本次工作流有没有挂 VedaSparseAttention 节点
 * @param {string} [noteOverride] 关 Veda 时的注记覆盖（如「质量档不挂 Veda…」）；空串用默认文案
 */
function parseVedaDiagnostics(events, veda = true, noteOverride = '') {
  const base = { veda: Boolean(veda), ran: null, computedPct: null, skippedPct: null, backend: '', note: '' }
  if (!veda) return Object.assign(base, { ran: false, note: noteOverride || 'Veda 关闭 · 全注意力' })
  const lines = (Array.isArray(events) ? events : [])
    .map((item) => (item && typeof item.text === 'string' ? item.text : ''))
    .join('\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return base
  // 取**最后一条**：跑的过程中每个 tile plan 都会自报一次，收尾那条 _summary() 才是整轮账
  const lastWith = (prefix) => {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith(prefix)) return lines[i]
    }
    return ''
  }
  const attention = lastWith('Attention computed:')
  const matched = /([0-9]+(?:\.[0-9]+)?)%\s*of full attention(?:\s*\(([0-9]+(?:\.[0-9]+)?)%\s*skipped\))?/.exec(attention)
  const headline = lastWith('Veda done')
  const fellBack = headline.includes('fell back')
  const notRun = Boolean(lastWith('Veda did not run'))
  const computedPct = matched ? Number(matched[1]) : null
  const skippedPct = matched
    ? (matched[2] ? Number(matched[2]) : Number((100 - computedPct).toFixed(1)))
    : null
  const backend = headline.includes('·') ? headline.split('·').slice(1).join('·').trim() : ''
  let note = ''
  if (notRun) note = 'Veda 未接管到注意力调用（本次为全注意力）'
  else if (fellBack) note = `Veda 中途回退全注意力${backend ? ` · ${backend}` : ''}`
  else if (Number.isFinite(computedPct)) {
    note = `Veda 实算 ${computedPct}% 注意力（跳过 ${skippedPct}%）${backend ? ` · ${backend}` : ''}`
  }
  return Object.assign(base, {
    ran: Boolean(attention || headline),
    computedPct,
    skippedPct,
    backend,
    note,
  })
}

// ── 任务表（与网关那条视频轨同形：内存 Map + finished-first 淘汰）──────

const videoTasks = new Map()

function evictVideoTasks() {
  if (videoTasks.size <= TASK_MAX) return
  // 终态三种都要算，漏了 canceled 的话「取消掉的任务」会永远排在 finished-first 淘汰之外，
  // 表满时反而先把还在跑的挤掉。
  const finished = [...videoTasks.values()]
    .filter((t) => t.status === 'succeeded' || t.status === 'failed' || t.status === 'canceled')
    .sort((a, b) => a.createdAt - b.createdAt)
  for (const task of finished) {
    if (videoTasks.size <= TASK_MAX) break
    videoTasks.delete(task.id)
  }
}

function taskPayload(task) {
  const payload = {
    id: task.id,
    status: task.status,
    model: MODEL_KEY,
    created_at: Math.floor(task.createdAt / 1000),
  }
  if (task.error) payload.error = task.error
  // 回显真正用的 seed：前端不给时我们是随机取的，不回显就没法复现同 seed 对照
  payload.seed = task.seed
  payload.generate_audio = task.audio !== false
  // 档位回显：前端据此把「这条是哪档跑的」如实展示，不用用户翻服务端日志
  payload.tier = task.tier || 'speed'
  // 引擎自报的诊断（Veda 实算了多少注意力）。没诊断时这两个字段干脆不出现，前端按「没有就不显示行」处理。
  if (task.diagnostics) {
    payload.diagnostics = {
      veda: task.diagnostics.veda,
      ran: task.diagnostics.ran,
      computed_pct: task.diagnostics.computedPct,
      skipped_pct: task.diagnostics.skippedPct,
      backend: task.diagnostics.backend,
    }
    if (task.diagnostics.note) payload.engine_note = task.diagnostics.note
  }
  if (task.status === 'succeeded') {
    payload.video_url = `/api/canvas/video-task/${task.id}/content`
    payload.url = payload.video_url
    payload.width = task.plan.width
    payload.height = task.plan.height
    payload.seconds = Number((task.frames / FPS).toFixed(2))
    // 服务端已代存时把引用一起给前端：前端据此登记、**不再 PUT 回传**（否则会多出一份重复资产）。
    if (task.persisted) payload.persisted = { nodeId: task.persisted.nodeId, url: task.persisted.url, bytes: task.persisted.bytes, mime: task.persisted.mime }
  }
  return payload
}

/**
 * 8001 一次只跑一个重型任务。两个方向都要闸住：
 *   - 视频在飞时生图进来 → generate.js 的本地入口按本函数返回 409（不然生图会在 ComfyUI
 *     队列里干等几分钟，用户对着转圈看不到原因）
 *   - 生图在飞时视频进来 → 下面的 handleCreate 用 activeRunCount() 拦
 * ⚠️ videoBusy 是**同步置位**的：activeRunCount 要等 runWorkflow 内部才 +1，而冷启动能占 30 秒，
 *    只靠它的话这个窗口里能塞进第二个视频任务。
 */
let videoBusy = false

function isVideoBusy() {
  return videoBusy
}

/**
 * 本地视频预扣（2026-11-22 三改）：与云端视频同引擎同价表（用户拍板「本地与线上保持一致」，
 * pattern='h3' 同时命中两者；想给本地单独定价就建 exact 规则 pattern='minimax-h3-local'）。
 * 模型串固定 minimax-h3-local（本地只有一个视频引擎）。漏配 → 免费放行 + 日志提醒（同图片拍板）。
 * credits/priceRules 惰性 require（与文件头 fsStore 同理由：模块加载不碰库）。
 */
function prechargeLocalVideo(user, seconds, tierSource) {
  const credits = require('./credits.js')
  const priceRules = require('./priceRules.js')
  if (!user || !user.id) return null
  if (user.id === 'svc-mcp-gateway') return null // svc 服务身份不扣（2026-11-22 P1-7 与图片/文本轨对齐，否则 MCP 本地视频被扣到 402 断链）
  if (!credits.enabled()) return null
  const price = priceRules.resolveVideoPrice('minimax-h3-local', tierSource, seconds)
  if (!price) {
    console.warn("[credits] 本地视频没有定价规则，本次不扣费（补规则见 price_rules 表 kind='video'）")
    return null
  }
  return credits.chargeOrReject(user.id, price.points, { reason: 'local-video', model: 'minimax-h3-local' })
}

async function runVideoTask(task) {
  task.status = 'processing'
  try {
    const { artifacts, events } = await genInstance.runWorkflow(task.workflow, {
      timeoutMs: VIDEO_TIMEOUT_MS,
      // 按次标签：8001 实例建给 Qwen 生图时起的 label 是「Qwen-Image 2.1 生图」，
      // 不覆盖的话视频任务的超时/取消文案会顶着生图的名字，用户会以为走错了引擎（2026-10-27 踩过）。
      label: 'MiniMax-H3 视频（本地）',
      artifactKeys: ARTIFACT_KEYS,
      infoOnly: true,
      // 让 comfy.js 顺带建一条 ws 收节点自报文本（Veda 的诊断行只走这条通道，/history 里没有）
      captureEvents: true,
      // 「停止」的落点：abort 之后 comfy.js 按 prompt_id 定点掐这次采样（不是全局 /interrupt）
      signal: task.controller && task.controller.signal,
    })
    if (!artifacts || !artifacts.length) throw new Error('ComfyUI 执行完成但没有产出视频')
    // 取消优先于迟到的结果：内核真在掐之前跑完了也不认（与 generationJobs 同一条语义 ——
    // 用户点了停止，节点就该停在「已取消」，不能被一条完成后的写入又刷成成功）。
    if (task.status === 'canceled') return
    task.artifact = artifacts[0]
    task.diagnostics = parseVedaDiagnostics(events, task.veda, task.vedaNote)
    // 成功那一刻由服务端自己把产物从 8001 取回落盘。两个理由：
    //   1. 字节原先只留在 8001 那个实例上，**闲置被关掉就永远取不到**（文件头自述的那个缺口）；
    //   2. 过去要浏览器下载再原样 PUT 回来才落库，隧道上行实测 25–37KB/s，一条 2MB 的片子
    //      传不上就被静默丢掉，画布上只剩一张空白卡。
    // 放在置 succeeded **之前**：否则前端轮询到成功后抢在代存完成前来取字节，会走 8001 那条、
    // 且拿不到引用，于是它还会再 PUT 一份 —— 同一个片子在资产面板里出现两份。
    // 落盘失败不影响交付：照常退回「浏览器取 8001 + 自己上传」。
    if (task.canvasId && task.ownerId) {
      try {
        const buffer = await genInstance.fetchImage(task.artifact)
        task.persisted = await persistGeneratedMedia({
          user: { id: task.ownerId },
          buffer,
          mime: 'video/mp4',
          prompt: task.prompt,
          canvasProjectId: task.canvasId,
          prefix: 'vid',
        })
      } catch (e) {
        console.error(`[comfyVideo] ${task.id} 代存失败，仍由前端回传：${String((e && e.message) || e)}`)
      }
    }
    task.status = 'succeeded'
    const media = task.mediaRefs || {}
    const mediaLabel = media.videos || media.audios
      ? ` · 参考 图${media.images || 0}/视频${media.videos || 0}/音频${media.audios || 0}`
      : ''
    console.log(
      `[comfyVideo] ${task.id} 完成 ${task.plan.width}x${task.plan.height} · ${task.frames} 帧`
      + `（${(task.frames / FPS).toFixed(1)}s）· tier=${task.tier || 'speed'} · veda=${task.veda} · audio=${task.audio !== false}`
      + `${mediaLabel}`
      + ` · 用时 ${Math.round((Date.now() - task.createdAt) / 1000)}s`
      + `${task.diagnostics.note ? ` · ${task.diagnostics.note}` : ''}`,
    )
  } catch (e) {
    if (task.status === 'canceled') {
      console.log(`[comfyVideo] ${task.id} 已取消`)
      return
    }
    task.status = 'failed'
    task.error = String((e && e.message) || e)
    console.log(`[comfyVideo] ${task.id} 失败：${task.error}`)
  } finally {
    videoBusy = false
    // 积分结算/退款（2026-11-22 三改）：终态 finally 必到 —— 成功 settle，其余（failed/取消/超时）refund。
    if (task.charge && task.charge.ledgerId) {
      const credits = require('./credits.js')
      try {
        if (task.status === 'succeeded') credits.settleCharge(task.charge.ledgerId)
        else credits.refundCharge(task.charge.ledgerId)
      } catch (e) {
        console.error(`[credits] 本地视频结算/退款失败 ${task.charge.ledgerId}: ${String((e && e.message) || e)}`)
      }
    }
    // 使用统计（2026-11-14）：本地 H3 视频终态（成败都记），秒数按帧数折算（FPS 是模块常量）。
    require('./usageStats.js').record({
      userId: task.ownerId, kind: 'video', model: String(task.engine || 'minimax-h3-local'), channel: 'local-comfy',
      outcome: task.status === 'succeeded' ? 'done' : task.status === 'canceled' ? 'canceled' : 'error',
      quantity: Math.max(1, Math.round((task.frames || 0) / FPS) || 1), durationMs: Date.now() - task.createdAt,
      ...(task.status === 'failed' && task.error ? { error: task.error } : {}),
    })
  }
}

// ── 路由处理 ───────────────────────────────────────────────────────

function reject(res, message, code = 400) {
  res.status(code).json({ error: { message: String(message || '') } })
}

/**
 * POST /api/canvas/video-task
 * body: { prompt, mode:'t2v'|'i2v', size, seconds, seed?, veda?, sparsity?, tier?,
 *         references?: [ dataURL | /api/fs/raw/<id> | http(s) ],          // 参考图（fl=首尾帧 / ref=<Picture>）
 *         videoReferences?: [...], inputVideoNodeIds?: [fs_node_id],      // 参考视频（仅 ref 模式 + 非 speed 档）
 *         audioReferences?: [...], inputAudioNodeIds?: [fs_node_id] }     // 参考音频（同上）
 * tier: speed（默认）| balanced | quality —— 见 VIDEO_TIERS。
 */
async function handleCreate(req, res) {
  const body = req.body || {}
  const user = (req.auth && req.auth.user) || null
  const canvasId = String(body.canvasId || '')
  if (!user) return reject(res, '没有可用的登录会话', 401)
  // 本地引擎权限闸（2026-11-22 三改，与本地生图 guardLocalEngine 同口径）：localEngine=false 的账号不许用本地视频。
  if (!require('./credits.js').allows(user, 'localEngine')) return reject(res, '当前账号无本地引擎权限', 403)
  if (!require('./modelAccess.js').canUserUseModel(user, 'local-comfyui', 'minimax-h3')) return reject(res, '当前账号无权使用该模型', 403)
  const prompt = String(body.prompt || '').trim()
  if (!prompt) return reject(res, '请先填写提示词', 400)
  const mode = String(body.mode || 't2v')
  if (mode !== 't2v' && mode !== 'i2v') {
    return reject(res, `本地 MiniMax-H3 只支持文生视频 / 图生视频，收到的是「${mode}」`, 400)
  }
  const references = Array.isArray(body.references) ? body.references.filter(Boolean) : []
  const inputNodeIds = Array.isArray(body.inputNodeIds) ? body.inputNodeIds.map(String) : []
  // 参考视频/音频（R2VA 专属，仅均衡/质量档放开）。与参考图同一个来源约定：
  // 已落库素材优先发节点 id（省隧道上行），没落库的发 data URL。
  const videoReferences = Array.isArray(body.videoReferences) ? body.videoReferences.filter(Boolean) : []
  const audioReferences = Array.isArray(body.audioReferences) ? body.audioReferences.filter(Boolean) : []
  const inputVideoNodeIds = Array.isArray(body.inputVideoNodeIds) ? body.inputVideoNodeIds.map(String) : []
  const inputAudioNodeIds = Array.isArray(body.inputAudioNodeIds) ? body.inputAudioNodeIds.map(String) : []
  const hasMediaRefs = videoReferences.length + audioReferences.length + inputVideoNodeIds.length + inputAudioNodeIds.length > 0
  // 参考图的**语义**由界面决定，不靠张数推断：两张图在 `fl` 下是「首帧+尾帧」，在 `ref` 下是
  // 「两张参考图」—— 同一份输入两种含义，自动推断必然出错，所以这里只认显式的 refMode。
  const refMode = body.refMode === 'ref' ? 'ref' : 'fl'
  const maxRefs = refMode === 'ref' ? MAX_REFERENCE_IMAGES : 2
  if (hasMediaRefs && refMode !== 'ref') {
    // 参考视频/音频只有 R2VA 节点收 —— fl 模式下它们进不了任何输入槽。
    // 不静默改成 ref：那会把用户当首帧用的图悄悄变义成 <Picture> 参考（项目一贯的「显式语义」原则）。
    return reject(res, '参考视频 / 参考音频只在「多图参考」语义下生效，请把「图片参考方式」切成「多图参考」，或移除这些素材', 400)
  }
  if (videoReferences.length + inputVideoNodeIds.length > MAX_REFERENCE_VIDEOS) {
    return reject(res, `参考视频最多 ${MAX_REFERENCE_VIDEOS} 条（模型上限），当前 ${videoReferences.length + inputVideoNodeIds.length} 条`, 400)
  }
  if (audioReferences.length + inputAudioNodeIds.length > MAX_REFERENCE_AUDIOS) {
    return reject(res, `参考音频最多 ${MAX_REFERENCE_AUDIOS} 条（模型上限），当前 ${audioReferences.length + inputAudioNodeIds.length} 条`, 400)
  }
  if (references.length + inputNodeIds.length > maxRefs) {
    return reject(res, refMode === 'ref'
      ? `多图参考最多 ${maxRefs} 张（模型上限），当前 ${references.length + inputNodeIds.length} 张`
      : `首尾帧模式最多 2 张（第 1 张=首帧、第 2 张=尾帧）；要把多张当参考，请在面板把「图片参考方式」切成「多图参考」`, 400)
  }
  const wanted = Number(body.seconds)
  if (Number.isFinite(wanted) && wanted > MAX_SECONDS) {
    return reject(res, `本地 MiniMax-H3 最长 ${MAX_SECONDS} 秒（模型训练上限），请改小长度或分段生成`, 400)
  }
  if (Number.isFinite(wanted) && wanted < 1) {
    return reject(res, '视频长度至少 1 秒', 400)
  }
  // 音频引擎共用 8001 后，三个方向都要拦（函数内惰性 require：comfyAudio 顶层 require 了本模块，
  // 这里不能反过来顶层 require 它 —— 否则两边都顶层必有一边拿到空 exports，与 generate↔本模块同款）。
  // 8002 的 TTS 也要拦：16GB 显存经不起 8001 重型任务与 TTS 并发（四向闸）。
  if (videoBusy || require('./comfyAudio').isAudioBusy() || require('./comfyTTS').isTtsBusy() || genInstance.activeRunCount() > 0) {
    return reject(res, '本地引擎正在出图/出视频/出音频/配音（8001/8002 同一时刻只跑一个重型任务），请等当前任务结束后再试', 409)
  }

  const plan = resolvePlan(body.size, body.vquality)
  const frames = framesForSeconds(wanted || 5)
  // 画质/速度档位：缺省 = speed（与历史行为逐字节一致）。给了不认识的值就显式 400 ——
  // 「静默按默认跑」会让用户以为自己点的是质量档，出的还是 8 步片子。
  const tier = body.tier === undefined || body.tier === null || body.tier === ''
    ? 'speed'
    : (Object.prototype.hasOwnProperty.call(VIDEO_TIERS, String(body.tier)) ? String(body.tier) : null)
  if (!tier) return reject(res, `不支持的画质档位「${body.tier}」，可选 speed / balanced / quality`, 400)
  // 参考视频/音频只在均衡/质量档放开（2026-10-28 用户拍板）：speed 档 ref 任务只有 4 步 Turbo，
  // 官方口径「可能几乎贴不上参考」—— 放开了等于给一个按了没效果的功能。
  if (hasMediaRefs && tier === 'speed') {
    return reject(res, '参考视频 / 参考音频只在均衡档和质量档生效（快速档 4 步 Turbo 贴不上参考），请切换档位或移除这些素材', 400)
  }
  // 非 speed 档强制关 Veda（打分器只训了 8 步 Turbo 分布，见 VIDEO_TIERS 注释）。
  // 用户就算开着 Veda 开关也被压掉 —— 但这必须**回显出来**（veda:false + 引擎注记），不能悄悄吞。
  const veda = tier === 'speed' ? (process.env.COMFY_VIDEO_VEDA === '0' ? false : body.veda !== false) : false
  const vedaNote = !veda && tier !== 'speed' && body.veda !== false && process.env.COMFY_VIDEO_VEDA !== '0'
    ? (tier === 'quality'
      ? '质量档（20 步基线）不挂 Veda：打分器只训了 8 步 Turbo 分布'
      : '均衡档不在打分器训练分布（只训了 8 步 Turbo），已自动关闭')
    : ''
  // H3 是音视频联合模型，但 CreateVideo 的 audio 是 optional —— 所以「不生成声音」是能兑现的，
  // 不能拿「模型本来就出声」当借口把用户关掉的开关吞了（前端 global 默认 true，出声照旧）。
  const audio = body.generateAudio !== false
  const sparsity = ['50%', '75%', '90%'].includes(String(body.sparsity)) ? String(body.sparsity) : '90%'
  const seed = Number.isInteger(body.seed) && body.seed >= 0
    ? body.seed
    : Math.floor(Math.random() * 2 ** 31)

  try {
    await genInstance.ensureComfyService()
    await waitEngineReady({ needVeda: veda, needMedia: hasMediaRefs })
    // 三类参考素材（图/视频/音频）两种来源，与本地生图入口完全一致（generate.js:527-545）：
    //   ① inputNodeIds → 服务端直接读画布资产字节。走这条是**必须的**：经隧道把 1.7MB 参考图
    //      转 base64 传回来实测要 88 秒（AGENTS §3.7），没必要在这条链上重演一遍。
    //   ② references → data URL 直传（本机刚上传、还没落库的素材）。
    // ⚠️ nodeId 由前端传来，不校验归属就能越权读别人的素材 —— 判定条件照抄 generate.js。
    // ⚠️ 顺序就是语义（fl：第 1 张首帧；ref：槽序 ↔ <Picture>/<Video>/<Audio> 编号），按序 push。
    const { getNode, readBlob } = require('./fsStore')
    const { canViewCanvasMedia } = require('./canvasModel')
    // 每份素材带 mime：视频/音频的落盘扩展名要与 LoadVideo/LoadAudio 的内容类型过滤对得上。
    const imageRefs = []
    const videoRefs = []
    const audioRefs = []
    const takeNode = (id, sink) => {
      const node = getNode(id)
      const buffer = readBlob(id)
      if (!node || !buffer) return
      const ownFile = !node.ownerId || node.ownerId === user.id
      if (!ownFile && !canViewCanvasMedia(id, user, canvasId)) return
      sink.push({ buffer })
    }
    const takeValue = async (value, sink, fallbackMime) => {
      const buffer = await genInstance.decodeImage(value)
      const mime = (/^data:([^;,]+)/.exec(String(value)) || [])[1] || fallbackMime
      sink.push({ buffer, mime })
    }
    for (const id of inputNodeIds) takeNode(id, imageRefs)
    for (const id of inputVideoNodeIds) takeNode(id, videoRefs)
    for (const id of inputAudioNodeIds) takeNode(id, audioRefs)
    let imageQuota = maxRefs
    for (const item of references) {
      if (imageQuota <= 0) break
      const value = typeof item === 'string' ? item : (item && item.dataUrl) || ''
      if (!value) continue
      await takeValue(value, imageRefs, 'image/png')
      imageQuota -= 1
    }
    let videoQuota = MAX_REFERENCE_VIDEOS
    for (const item of videoReferences) {
      if (videoQuota <= 0) break
      const value = typeof item === 'string' ? item : (item && item.dataUrl) || ''
      if (!value) continue
      await takeValue(value, videoRefs, 'video/mp4')
      videoQuota -= 1
    }
    let audioQuota = MAX_REFERENCE_AUDIOS
    for (const item of audioReferences) {
      if (audioQuota <= 0) break
      const value = typeof item === 'string' ? item : (item && item.dataUrl) || ''
      if (!value) continue
      await takeValue(value, audioRefs, 'audio/mpeg')
      audioQuota -= 1
    }
    const totalRefs = imageRefs.length + videoRefs.length + audioRefs.length
    if (mode === 'i2v' && !totalRefs) {
      return reject(res, refMode === 'ref'
        ? '多图参考需要至少一份可用的参考素材（原图可能已不在资产库里）'
        : '图生视频需要一张可用的首帧图（原图可能已不在资产库里）', 400)
    }
    // 按序上传，顺序即语义（ref：ref_image_0…N / ref_video_0…2 / ref_audio_0…2 ↔ 自动插入的
    // <Picture>/<Video>/<Audio> 编号）。视频/音频的扩展名按真实 mime 走：LoadVideo/LoadAudio
    // 校验时会把值与其目录扫描结果逐字比对，扩展名错配会被当成不存在。
    const MIME_EXT = [
      [/^video\//, (mime) => ({ 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv' }[mime] || '.mp4')],
      [/^audio\//, (mime) => ({ 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/flac': '.flac', 'audio/aac': '.aac' }[mime] || '.mp3')],
    ]
    const extOf = (mime, fallback) => {
      for (const [pattern, pick] of MIME_EXT) if (pattern.test(mime)) return pick(mime)
      return fallback
    }
    const stamp = Date.now().toString(36)
    const referenceNames = []
    for (const item of imageRefs) {
      referenceNames.push(await genInstance.uploadImage(item.buffer, `h3-ref-${referenceNames.length}-${stamp}.png`))
    }
    const referenceVideoNames = []
    for (const item of videoRefs) {
      const ext = extOf(item.mime || 'video/mp4', '.mp4')
      referenceVideoNames.push(await genInstance.uploadMedia(item.buffer, `h3-refvideo-${referenceVideoNames.length}-${stamp}${ext}`, item.mime || 'video/mp4'))
    }
    const referenceAudioNames = []
    for (const item of audioRefs) {
      const ext = extOf(item.mime || 'audio/mpeg', '.mp3')
      referenceAudioNames.push(await genInstance.uploadMedia(item.buffer, `h3-refaudio-${referenceAudioNames.length}-${stamp}${ext}`, item.mime || 'audio/mpeg'))
    }
    const workflow = buildWorkflow({ prompt, plan, frames, seed, veda, sparsity, audio, refMode, referenceNames, referenceVideoNames, referenceAudioNames, tier })
    const missing = await resolveModelNames(workflow)
    if (missing.length) {
      return reject(res, `本地 ComfyUI 里没有这些模型文件，请先放到 models 目录：${missing.join('、')}`, 400)
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 24)
    // diagnostics 先按「本次有没有挂 Veda」给个初值：关掉 Veda 时这行说明不用等跑完就能显示；
    // 开着时初值不含 note（空串），真正实测值由 runVideoTask 收完 ws 事件后覆盖。
    // controller/ownerId 是给「停止」用的：abort 之后 comfy.js 会按 prompt_id 定点掐 8001。
    // ownerId 让取消只认建任务的那个人 —— 查询/取字节那两条历来没有属主校验（本期不动它们），
    // 但新加的写操作（取消）必须校验：越权掐掉别人的活儿同样是事故。
    const task = {
      id, status: 'queued', error: '', workflow, plan, frames, veda, audio, seed, prompt, tier,
      artifact: null, persisted: null, diagnostics: parseVedaDiagnostics([], veda, vedaNote), createdAt: Date.now(),
      ownerId: user.id, canvasId, controller: new AbortController(),
      // 档位压掉 Veda 的原因要**贯穿全程**：成功后 runVideoTask 会用 ws 事件重算 diagnostics，
      // 没这个字段的话注记会退回固定文案「Veda 关闭 · 全注意力」，用户明明开着开关却不知道是谁关的。
      vedaNote,
      mediaRefs: { images: referenceNames.length, videos: referenceVideoNames.length, audios: referenceAudioNames.length },
    }
    // 积分预扣（2026-11-22 三改）：所有校验/素材准备都过了、任务即将排队 —— 余额不足 402。
    // 放在 videoBusy 置位之前：402 不占忙位；校验失败路径都在这之前，不会白扣。
    // 结算/退款挂 runVideoTask 终态 finally（成功 settle，失败/取消 refund）。
    let charge = null
    try {
      charge = prechargeLocalVideo(user, wanted || 5, body.vquality || body.size || '')
    } catch (e) {
      return reject(res, String((e && e.message) || e), (e && e.status) || 402)
    }
    task.charge = charge
    videoBusy = true
    videoTasks.set(id, task)
    evictVideoTasks()
    res.json(taskPayload(task))
    void runVideoTask(task)
  } catch (e) {
    videoBusy = false
    const message = String((e && e.message) || e)
    console.log(`[comfyVideo] 提交失败：${message}`)
    return reject(res, message, 500)
  }
}

function handleStatus(req, res) {
  const task = videoTasks.get(String(req.params.id || ''))
  if (!task) return reject(res, '视频任务不存在或已过期', 404)
  res.json(taskPayload(task))
}

/**
 * POST /api/canvas/video-task/:id/cancel —— 界面点「停止」时真掐本机 ComfyUI 那次执行。
 *
 * 与生图那条 `cancel-generation` 同语义：先置终态再 abort，**晚到的结果不再覆盖**
 * （`runVideoTask` 两处都按 `task.status === 'canceled'` 直接返回）。
 * 属主校验只加在这条新写的操作上（查询/取字节历史上没有，本期不动它们）——
 * 越权掐掉别人的渲染同样是事故。不存在与越权回**同一句 404**，不给「id 存在但不是你的」这种探测信号。
 */
function handleCancel(req, res) {
  const user = (req.auth && req.auth.user) || null
  const task = videoTasks.get(String(req.params.id || ''))
  if (!task || !user || task.ownerId !== user.id) return reject(res, '视频任务不存在或已过期', 404)
  if (task.status !== 'queued' && task.status !== 'processing') return res.json(taskPayload(task))
  task.status = 'canceled'
  task.error = '已取消'
  try {
    task.controller.abort()
  } catch {
    /* abort 失败不影响状态机：那边若是真失败了也会因终态判断而不再改写 */
  }
  console.warn(`[comfyVideo] ${task.id} 收到取消，正在按 prompt_id 掐掉 8001 上那次执行`)
  res.json(taskPayload(task))
}

/** 取产物字节：优先本机已代存的那一份，取不到才回 8001 现取现转。 */
async function handleContent(req, res) {
  const task = videoTasks.get(String(req.params.id || ''))
  if (!task) return reject(res, '视频任务不存在或已过期', 404)
  if (task.status !== 'succeeded') return reject(res, task.error || '视频尚未生成完成', 409)
  try {
    if (task.persisted) {
      const stored = readBlob(task.persisted.nodeId)
      if (stored && stored.length) {
        // 告诉前端「服务端已经有这一份」，它就不会再把同一支片子 PUT 回来落第二份资产。
        res.setHeader('X-Persisted-Node', task.persisted.nodeId)
        res.status(200)
        res.setHeader('Content-Type', task.persisted.mime || 'video/mp4')
        res.setHeader('Content-Length', String(stored.length))
        res.end(stored)
        return
      }
      console.warn(`[comfyVideo] ${task.id} 已登记代存 ${task.persisted.nodeId}，但盘上字节不在，退回 8001`)
    }
    if (!task.artifact) return reject(res, '本地 ComfyUI 已重启或被闲置关闭，这次产物取不到了 —— 请重新生成', 409)
    const buffer = await genInstance.fetchImage(task.artifact)
    res.status(200)
    res.setHeader('Content-Type', 'video/mp4')
    res.setHeader('Content-Length', String(buffer.length))
    res.end(buffer)
  } catch (e) {
    reject(res, `取回视频失败：${String((e && e.message) || e)}`, 502)
  }
}

module.exports = {
  MODEL_KEY,
  MODEL_LABEL,
  TEMPLATE_PATH,
  FPS,
  MAX_SECONDS,
  MAX_FRAMES,
  TRAINED_PLANS,
  QUALITY_TIERS,
  TRAINED_FRAMES,
  VIDEO_TIERS,
  MAX_REFERENCE_VIDEOS,
  MAX_REFERENCE_AUDIOS,
  ARTIFACT_KEYS,
  NODE,
  framesForSeconds,
  resolvePlan,
  buildWorkflow,
  resolveModelNames,
  waitEngineReady,
  parseVedaDiagnostics,
  isVideoBusy,
  handleCreate,
  handleStatus,
  handleCancel,
  handleContent,
  videoTasks,
}
