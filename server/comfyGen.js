'use strict'
// 本地生图引擎：Qwen-Image 2.1（ComfyUI 0.37.1 独立实例，端口 8001）。
//
// 与超分 V3 的关系
// --------------
// 生命周期**完全复用** server/comfy.js 的实例工厂（自动拉起 → 闲置回收），
// 只是在它之上加「尺寸吸附 + 参数注入 + 多图产出」这三件生图特有的事。
//
// 为什么尺寸要「吸附」而不是直接用用户给的值（这是本项目踩过的同类坑）
// ----------------------------------------------------------------
// 项目侧的生图尺寸是 `IMAGE_SIZE_STEP = 16` 对齐的（见 canvas-app/src/services/api/image.ts），
// 而 Qwen-Image 2.1 的 `TextEncodeQwenImage21.resolution` / 潜在图尺寸要求 **32 的倍数**，
// 且它的原生档位只有一组固定值（长边上限 2752）。直接透传 16 对齐的尺寸会出伪影或报错；
// 直接透传 4K（长边 3840）会超出模型原生范围。所以这里统一吸附到官方原生集。
//
// ⚠️ cfg 必须锁死 1.0：Qwen-Image 2.1 是 guidance 内置（distilled）模型，cfg≠1 会直接崩坏画面。
//    因此它**不作为可调参数暴露**，只在模板里固定。

const { genInstance } = require('./comfy')

/** 模型键：与 comfy.js 里 genInstance 的 modelMap 一致 */
const MODEL_KEY = 'qwen-image-2.1'
const MODEL_LABEL = 'Qwen-Image 2.1 Turbo（本地）'

/**
 * Qwen-Image 2.1 原生分辨率档（官方推荐集）。
 * 全部是 32 的倍数；横版条目，竖版请求按时取反。
 * 长边上限 2752（16:9）—— 这就是「吸附」的天花板。
 */
const QWEN_NATIVE_2K = [
  { key: '1:1', w: 2048, h: 2048 },
  { key: '4:3', w: 2400, h: 1792 },
  { key: '3:2', w: 2528, h: 1696 },
  { key: '16:9', w: 2752, h: 1536 },
]

/** Qwen 的尺寸对齐要求（32 的倍数） */
const QWEN_ALIGN = 32
/** 允许的最低档：原生的一半。再低会让 7B DiT 的细节明显崩，且项目侧最小像素 655360 也在此之上 */
const TIER_SCALES = [0.5, 1]

/**
 * 默认采样步数。
 * 官方给的口径是 25（常规）/ 40~50（最佳）；这里取 **40**，理由是用户自己那份
 * 「Qwen-Image 2.1」工作流的 KSampler 就是 40 步 —— 对齐它，画布出图与手动跑图结果一致。
 * 想更快可在 params.steps 里传更小的值（下限 10）。
 */
const STEPS_DEFAULT = 8
const STEPS_RANGE = { min: 8, max: 50 }

/** 模板里的节点 id（与 tools/comfy/qwen21-t2i.api.json 一一对应） */
const NODE = {
  unet: '451',
  clip: '453',
  vae: '454',
  encode: '452',
  latent: '456',
  sampler: '458',
  decode: '457',
  save: '459',
  /** 运行时按需插入的 TE-Speed 节点（不在模板里，装了插件才用） */
  teSpeed: '460',
}

/** 图生图参考图的 LoadImage 节点 id 从这里开始递增（与模板 id 段错开，避免撞号） */
const REF_IMAGE_NODE_BASE = 500
/** 参考图上限：内核 nodes_qwen.py 的动态槽固定为 image_1..image_16 */
const QWEN_MAX_REFERENCES = 16
/**
 * Qwen 编辑槽在 **API 工作流里**的键名 = `容器名.槽名`，即 `images.image_1`…`images.image_16`。
 * 依据（本机 0.37.1 源码，两处都要看，只看一处会连错两种形状）：
 *   `comfy_api/latest/_io.py` 的 `Autogrow._expand_schema_for_dynamic`：`curr_prefix=["images"]`，
 *   `expected_id = finalize_prefix(prefix, name)` 用 `".".join` 拼成 `"images.image_1"`，
 *   然后**只按这个点号键**去 `live_inputs`（也就是我们提交的 `inputs`）里找；
 *   `build_nested_inputs` 再把命中的键按 `.` 拆回 `{"images": {"image_1": …}}` 喂给 `execute(images=…)`。
 *   ⇒ 另外两种看着都合理的写法都不行，而且**错得不一样**：
 *     · 嵌套 `inputs.images = {image_1: [500,0]}` —— `images` 不是注册名，被 `get_input_data` 静默丢弃
 *       （全空时 `_io.py` 还兜了个 EMPTY_DICT），于是 `execute(images=None)` → 没有 reference_latents
 *       → 出图等价纯文生图，**一点都不报错**。这就是 2026-10-12 之前长期的真实状态。
 *     · 裸 `inputs.image_1 = [500,0]` —— 同样不是注册名，但会被当额外关键字实参传进 `execute()`，
 *       直接 `TypeError: execute() got an unexpected keyword argument 'image_1'`（用户实测撞到的）。
 *   形状由 `scripts/verify-comfy-i2i-wiring.cjs` 钉住（含两种错形状的阳性对照）。
 */
const AUTOGROW_CONTAINER = 'images'
const AUTOGROW_SLOT_PREFIX = 'image_'

/**
 * TE-Speed-QwenImage21 加速插件的默认参数（取自插件 /object_info 的默认值，
 * 也与用户「Qwen-Image 2.1」工作流里的取值一致）。
 * 本机实测：1024²/40 步 从 25.8s → 13.7s（**1.89×**），比作者宣称的 30~40% 更高。
 *
 * ⚠️ attention 里的 `sageattn` 在本机不可用（triton 坏），必须用 `kitchen_int8`。
 */
const TE_SPEED_DEFAULTS = {
  attention: 'kitchen_int8',
  step_cache: 'te_predictor',
  reuse_threshold: 0.06,
  start_percent: 0,
  end_percent: 0,
  predictor_error_limit: 0.08,
  verbose: false,
}

/** 插件可用性缓存：模板要在跑之前定下来，不能每张图都探一次 */
let teSpeedAvailable = null
let teSpeedCheckedAt = 0
const TE_SPEED_TTL_MS = 60 * 1000

/**
 * 探测 TE-Speed 是否已安装。
 * 设计上**不硬依赖**它：装了就用（快 ~1.9 倍），没装/服务没起就自动降级为直连。
 * 调用前需先 ensureComfyService()，否则服务没起会误判成「没装」。
 */
async function hasTeSpeed() {
  if (teSpeedAvailable !== null && Date.now() - teSpeedCheckedAt < TE_SPEED_TTL_MS) return teSpeedAvailable
  try {
    const resp = await fetch(`${genInstance.SERVER_URL}/object_info/TESpeedQwenImage21`)
    const payload = resp.ok ? await resp.json() : {}
    teSpeedAvailable = Boolean(payload && payload.TESpeedQwenImage21)
  } catch {
    teSpeedAvailable = false
  }
  teSpeedCheckedAt = Date.now()
  return teSpeedAvailable
}

const floorAlign = (value) => Math.max(QWEN_ALIGN, Math.floor(value / QWEN_ALIGN) * QWEN_ALIGN)

/**
 * 把项目侧任意尺寸吸附到 Qwen 原生档。
 *
 * 规则：
 *  1. 按「长宽比的对数距离」选最接近的原生比例 —— 用对数距离而不是差值，竖屏请求才会
 *     对称地匹配到横版条目的取反（2:3 与 3:2 距离相等）。
 *  2. 只在「原生」与「原生÷2」两档里选，取像素数最接近请求的那一档。
 *     于是 4K（长边 3840）会被自然吸到 2K 上限（2752），这就是既定策略。
 *  3. 结果一律 32 对齐。
 *
 * @returns {{width:number,height:number,ratio:string,tier:'1k'|'2k',snapped:boolean,requested:{width:number,height:number}}}
 */
function snapToQwenNative(width, height) {
  const reqW = Math.max(QWEN_ALIGN, Math.round(Number(width) || 0))
  const reqH = Math.max(QWEN_ALIGN, Math.round(Number(height) || 0))
  const wanted = reqW / reqH
  // ⚠️ 必须先折成「长边/短边」（≥1）再比：原生表里全是横版条目，
  // 若直接拿 0.5625（9:16）去比，离 1:1 反而比离 16:9 更近，竖版会被误判成方图。
  const wantedLong = Math.max(wanted, 1 / wanted)

  let best = QWEN_NATIVE_2K[0]
  let bestDistance = Infinity
  for (const entry of QWEN_NATIVE_2K) {
    const entryLong = Math.max(entry.w / entry.h, entry.h / entry.w)
    const distance = Math.abs(Math.log(wantedLong / entryLong))
    if (distance < bestDistance) {
      bestDistance = distance
      best = entry
    }
  }

  const portrait = wanted < 1
  const wantPixels = reqW * reqH
  let picked = null
  for (const scale of TIER_SCALES) {
    const longSide = scale === 1 ? best.w : floorAlign(best.w * scale)
    const shortSide = scale === 1 ? best.h : floorAlign(best.h * scale)
    const distance = Math.abs(Math.log((longSide * shortSide) / wantPixels))
    if (!picked || distance < picked.distance) {
      picked = {
        distance,
        tier: scale === 1 ? '2k' : '1k',
        width: portrait ? shortSide : longSide,
        height: portrait ? longSide : shortSide,
      }
    }
  }

  return {
    width: picked.width,
    height: picked.height,
    ratio: best.key,
    tier: picked.tier,
    snapped: picked.width !== reqW || picked.height !== reqH,
    requested: { width: reqW, height: reqH },
  }
}

/** 解析 "1024x1024" / "auto" / 数字对，得到候选尺寸（失败时返回 null，由调用方兜底）。 */
function parseSize(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'object' && value.width && value.height) {
    return { width: Number(value.width), height: Number(value.height) }
  }
  const match = String(value).trim().match(/^(\d+)\s*[x×]\s*(\d+)$/i)
  if (!match) return null
  return { width: Number(match[1]), height: Number(match[2]) }
}

/**
 * 档位（1K/2K/4K）→ 方形像素尺寸。只在前端没给具体尺寸时兜底用。
 *
 * 为什么需要它：调用方可能只给档位不给尺寸（size=auto 的旧请求、MCP/Agent 侧请求）。
 * 之前无 size 一律兜底 2048×2048，导致「选 1K 却出 2K 并按 2K 扣费」——档位形同虚设。
 * 4K 交给 snapToQwenNative 吸到模型上限（长边 2752），计价按实际吸附档位走。
 */
function sizeFromResolution(resolution) {
  const value = String(resolution || '').trim().toUpperCase()
  if (value === '1K') return { width: 1024, height: 1024 }
  if (value === '2K') return { width: 2048, height: 2048 }
  if (value === '4K') return { width: 3840, height: 3840 }
  return null
}

const clampCount = (value) => Math.max(1, Math.min(4, Math.round(Number(value) || 1)))
const clampSteps = (value) => {
  const steps = Math.round(Number(value) || STEPS_DEFAULT)
  return Math.max(STEPS_RANGE.min, Math.min(STEPS_RANGE.max, steps))
}

/** -1 / undefined → 每次随机（与超分 V3 的种子约定一致） */
function resolveSeed(seed) {
  if (seed === undefined || seed === null || Number(seed) === -1) return Math.floor(Math.random() * 2 ** 31)
  const value = Math.round(Number(seed))
  return Number.isFinite(value) ? Math.max(0, Math.min(2 ** 31 - 1, value)) : Math.floor(Math.random() * 2 ** 31)
}

/**
 * 透明背景的提示词约束。
 * Qwen-Image 2.1 原生输出 4 通道（RGBA，已实测 PNG colorType=6），因此**不需要抠图节点**；
 * 是否真的透明由提示词驱动，所以这里把项目侧的 background=transparent 开关翻成一句约束。
 */
const TRANSPARENT_HINT = ', isolated on a fully transparent background, PNG with alpha channel, clean subject edges, no backdrop, no shadow on background'

/** 避让条款与前文的分隔符（用半角逗号，中英文提示词接在后面都不别扭）。 */
const AVOID_SEPARATOR = ', '

/**
 * 组装最终喂给文本编码器的提示词：用户原文 → 透明背景约束 → 全局避让条款。
 *
 * ⚠️ 负面语义走**正向**而不是工作流的 `negative_prompt`：本模型是 guidance 内置（distilled）模型、
 * KSampler 的 cfg 锁死 1.0，而 ComfyUI 内核在 cfg=1 时直接跳过负面条件的前向
 * （`comfy/samplers.py` 的 cfg1 优化；即便求了，`uncond + (cond - uncond) × 1.0` 也恰好等于 cond）。
 * 所以接进 negative 槽位是纯装饰。文本编码器本身是 Qwen VLM，能吃自然语言否定整句，
 * 这才是对这个模型真正有效的避让通道。
 */
function composePrompt(prompt, { transparent, avoidPrompt }) {
  let text = String(prompt || '')
  if (transparent) text = `${text.trim()}${TRANSPARENT_HINT}`
  const avoid = String(avoidPrompt || '').trim()
  return avoid ? `${text}${AVOID_SEPARATOR}${avoid}` : text
}

/** 组装 API 格式工作流。节点缺失时安静跳过，避免模板微调就整条挂掉。 */
function buildWorkflow({ prompt, width, height, count, seed, steps, negativePrompt, transparent, avoidPrompt, useTeSpeed, referenceNames }) {
  const workflow = genInstance.loadTemplate()
  // 模板里 452 带一个 UI 导出的空壳 `"images": []`。内核从不按这个键取值（见下面编辑分支的 ①），
  // 留着它只会让下一个人以为参考图是塞这个键的 —— 本次图生图失效就是这么错的，所以直接抹掉。
  if (workflow[NODE.encode] && workflow[NODE.encode].inputs) delete workflow[NODE.encode].inputs.images
  const patch = (nodeId, field, value) => {
    if (value === undefined || value === null) return
    if (workflow[nodeId] && workflow[nodeId].inputs) workflow[nodeId].inputs[field] = value
  }
  // 图生图（编辑）**不套用**全局避让条款：参考图上本就有文字、水印、边框、杂乱背景时，
  // 全局「避免出现」会把它们当成该去掉的东西改掉（2026-10-11 用户点名）。
  // 判据用 referenceNames 而不是 mode —— 编辑轨的充要条件就是「有参考图」。
  const isEdit = Boolean(referenceNames && referenceNames.length)
  const finalPrompt = composePrompt(prompt, { transparent, avoidPrompt: isEdit ? '' : avoidPrompt })
  patch(NODE.encode, 'prompt', finalPrompt)
  patch(NODE.encode, 'negative_prompt', negativePrompt ?? '')
  patch(NODE.encode, 'resolution', Math.min(width, height))
  patch(NODE.latent, 'width', width)
  patch(NODE.latent, 'height', height)
  patch(NODE.latent, 'batch_size', count)
  // Turbo 模板的采样节点是 SamplerCustom（8 步固定 sigmas），它的种子字段叫 noise_seed，
  // 且没有 steps 字段（步数由 sigmas 序列长度决定）；旧 40 步模板是 KSampler（seed/steps）。
  // 两种模板共用同一套注入代码：按节点实际字段写，缺字段就不写。
  const samplerNode = workflow[NODE.sampler]
  const samplerInputs = samplerNode && samplerNode.inputs ? samplerNode.inputs : null
  if (samplerInputs && 'noise_seed' in samplerInputs) {
    patch(NODE.sampler, 'noise_seed', seed)
  } else {
    patch(NODE.sampler, 'seed', seed)
    patch(NODE.sampler, 'steps', steps)
  }
  patch(NODE.save, 'filename_prefix', 'qwen21')

  // 装了 TE-Speed 就串到 UNETLoader 与 KSampler 之间（实测 1.89×）。
  // 不写进模板、运行时插入：这样没装插件的环境照样能跑，不会因为一个第三方二进制就把引擎卡死。
  if (useTeSpeed) {
    workflow[NODE.teSpeed] = {
      class_type: 'TESpeedQwenImage21',
      inputs: {
        model: [NODE.unet, 0],
        ...TE_SPEED_DEFAULTS,
      },
      _meta: { title: 'TE-Speed Qwen Image 2.1' },
    }
    patch(NODE.sampler, 'model', [NODE.teSpeed, 0])
  }

  // ── 图生图（编辑）：参考图按 `images.image_N` 点号键挂进 TextEncodeQwenImage21 ──
  // 三条约束全部来自本机 0.37.1 内核源码，不是猜的：
  //   ① 槽名必须写成 `images.image_1`…（容器名 + 点号 + 槽名），依据见文件头 AUTOGROW_CONTAINER 那段。
  //      嵌套字典会被静默丢弃（出图退化成文生图且不报错），裸 `image_1` 会 TypeError。
  //   ② 必须连 vae —— `if vae is not None: ref_latents.append(vae.encode(s))`，
  //      不给 vae 就只有视觉塔看到参考图，不会作为 reference_latents 拼进 DiT 序列（等于没真正编辑）；
  //   ③ latent 必须取编码器的第 3 个输出（positive/negative/latent）：execute 里
  //      `if not images_vl: latent_w, latent_h = width, height` —— 它是「按第一张参考图缩放后的尺寸」
  //      的空 latent。换成 EmptyLatentImage 会因尺寸不匹配让编辑整体错位（源码 tooltip 原话）。
  if (isEdit) {
    referenceNames.forEach((name, index) => {
      const nodeId = String(REF_IMAGE_NODE_BASE + index)
      workflow[nodeId] = {
        class_type: 'LoadImage',
        inputs: { image: name, upload: 'image' },
        _meta: { title: `LoadImage (参考图 ${index + 1})` },
      }
      patch(NODE.encode, `${AUTOGROW_CONTAINER}.${AUTOGROW_SLOT_PREFIX}${index + 1}`, [nodeId, 0])
    })
    patch(NODE.encode, 'vae', [NODE.vae, 0])
    patch(NODE.sampler, 'latent_image', [NODE.encode, 2])
    // EmptyLatentImage 此时已无下游引用，删掉以免看日志时误以为它仍参与
    delete workflow[NODE.latent]
  }
  return workflow
}

/** 这套生图引擎的可用性（供前端/健康检查用，不抛错）。 */
async function availability() {
  const installed = genInstance.comfyInstalled()
  const service = await genInstance.probeComfyService()
  return {
    model: MODEL_KEY,
    label: MODEL_LABEL,
    service_url: genInstance.SERVER_URL,
    installed,
    available: Boolean(service),
    version: service ? service.version : null,
    max_long_edge: genInstance.COMFY_MAX_LONG_EDGE,
    native_sizes: QWEN_NATIVE_2K.map((entry) => `${entry.key} ${entry.w}x${entry.h}`),
    resolved: genInstance.resolveComfyPaths(),
  }
}

/**
 * 跑一次生图。
 *
 * @param {object} options
 * @param {string} options.prompt                 提示词
 * @param {string|object} [options.size]          期望尺寸（"2048x2048" 或 {width,height}），会被吸附到原生档
 * @param {number} [options.count]                出图数量（→ EmptyLatentImage.batch_size，一次采样出多张）
 * @param {number} [options.seed]                 -1 / 缺省 = 每次随机
 * @param {number} [options.steps]                采样步数（默认 25）
 * @param {boolean} [options.transparent]         true → 追加透明背景约束（模型原生 RGBA）
 * @param {Array} [options.references]            参考图（目前未支持，见下）
 * @returns {Promise<{images: Array<{buffer:Buffer,width:number,height:number,filename:string}>, meta: object}>}
 */
async function generate(options = {}) {
  const prompt = String(options.prompt || '').trim()
  if (!prompt) throw Object.assign(new Error('请先填写提示词'), { status: 400 })

  const references = Array.isArray(options.references) ? options.references.filter(Boolean) : []
  if (references.length) {
    // 图生图（编辑）：参考图按 `images.image_N` 点号键挂进 TextEncodeQwenImage21。
    // ⚠️ 这步曾经踩坑：以为 Autogrow 的 API 形状是字典 `{image_1: [节点, 槽]}`，错在嵌套的 keys
    //   (`images`) 不会被执行器认；以为裸键 (`image_1`) 就行，会直接 TypeError("unexpected keyword")。
    //   正确形状是容器 + 点号 (`AUTOGROW_CONTAINER.AUTOGROW_SLOT_PREFIX + N`)，详见文件头注释与
    //   `scripts/verify-comfy-i2i-wiring.cjs` 的阳性对照。
    // 另外两条从 execute() 源码读出的硬约束（见 buildWorkflow 里的注释）：
    //   ① 必须给 vae，否则参考图只进视觉塔、不会作为 reference_latents 拼进 DiT 序列（等于没真正"编辑"）；
    //   ② latent 必须用编码器的第 3 个输出，用 EmptyLatentImage 会让尺寸与参考图不一致 → 编辑错位。
    if (references.length > QWEN_MAX_REFERENCES) {
      throw Object.assign(new Error(`参考图最多 ${QWEN_MAX_REFERENCES} 张（模型限制）`), { status: 400 })
    }
  }

  const parsed = parseSize(options.size) || sizeFromResolution(options.resolution) || { width: 2048, height: 2048 }
  const snapped = snapToQwenNative(parsed.width, parsed.height)
  const count = clampCount(options.count)
  const steps = clampSteps(options.steps)
  const seed = resolveSeed(options.seed)

  if (snapped.snapped) {
    console.log(
      `[comfyGen] 尺寸吸附 ${snapped.requested.width}x${snapped.requested.height}`
      + ` → ${snapped.width}x${snapped.height}（${snapped.ratio} ${snapped.tier} 原生档）`,
    )
  }

  // 先确保实例在跑，再探 TE-Speed 是否可用 —— 顺序不能反：服务没起时 /object_info 探不到，
  // 会把「装了但没启动」误判成「没装」，白丢 1.9 倍提速。
  await genInstance.ensureComfyService()
  const useTeSpeed = await hasTeSpeed()

  // 参考图先传到 ComfyUI 的 input 目录，拿到 LoadImage 能引用的文件名。
  // 必须放在 ensureComfyService 之后：上传是打到 ComfyUI 的 /upload/image。
  const referenceNames = []
  for (let index = 0; index < references.length; index += 1) {
    const name = `qwen21-ref-${Date.now().toString(36)}-${index}.png`
    referenceNames.push(await genInstance.uploadImage(references[index].buffer, name))
  }

  const workflow = buildWorkflow({
    prompt,
    width: snapped.width,
    height: snapped.height,
    count,
    seed,
    steps,
    negativePrompt: options.negativePrompt,
    transparent: Boolean(options.transparent),
    avoidPrompt: options.avoidPrompt,
    useTeSpeed,
    referenceNames,
  })

  const started = Date.now()
  // signal 一路透到 comfy.js 的等待循环：用户点「停止」时要按 prompt_id 定点掐掉这次采样，
  // 而不是只让前端不再等（本机出图不花钱，但 GPU 是独占资源，白跑一条就挡住后面所有活儿）。
  const { images } = await genInstance.runWorkflow(workflow, { timeoutMs: options.timeoutMs, signal: options.signal })
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`[comfyGen] 出图完成 ${images.length} 张 ${snapped.width}x${snapped.height} steps=${steps} seed=${seed} 用时 ${elapsed}s`)

  return {
    images,
    meta: {
      model: MODEL_KEY,
      width: snapped.width,
      height: snapped.height,
      ratio: snapped.ratio,
      tier: snapped.tier,
      snapped: snapped.snapped,
      requested: snapped.requested,
      count: images.length,
      steps,
      seed,
      transparent: Boolean(options.transparent),
      te_speed: useTeSpeed,
      references: referenceNames.length,
      mode: referenceNames.length ? 'i2i' : 't2i',
      elapsed_ms: Date.now() - started,
    },
  }
}

module.exports = {
  MODEL_KEY,
  MODEL_LABEL,
  QWEN_NATIVE_2K,
  QWEN_ALIGN,
  STEPS_DEFAULT,
  TRANSPARENT_HINT,
  composePrompt,
  TE_SPEED_DEFAULTS,
  QWEN_MAX_REFERENCES,
  REF_IMAGE_NODE_BASE,
  NODE,
  AUTOGROW_CONTAINER,
  AUTOGROW_SLOT_PREFIX,
  snapToQwenNative,
  parseSize,
  resolveSeed,
  clampCount,
  clampSteps,
  buildWorkflow,
  hasTeSpeed,
  availability,
  generate,
  instance: genInstance,
}
