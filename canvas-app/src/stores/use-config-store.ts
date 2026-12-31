import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { nanoid } from "nanoid";

import i18n from "@/i18n";

import { isModelHiddenForFeatures, type FeatureFlags } from "@/lib/model-visibility";
import type { ImageModelSpec } from "@/lib/image/image-model-spec";
import { findCustomImageModelSpec, specImageResolutionFor } from "@/lib/image/image-model-spec";
import type { VideoModelSpec } from "@/lib/video/video-model-spec";
import { stableSortByRank } from "@/stores/rank-order";
import { useUserStore } from "@/stores/use-user-store";
import { parseUserFeatures } from "@/services/api/auth";

export type ApiCallFormat = "openai" | "gemini" | "ark";
export type ModelCapability = "image" | "video" | "text" | "audio";
export type ReasoningEffort = "auto" | "low" | "medium" | "high" | "xhigh";

export type ChannelModel = {
    name: string;
    capability: ModelCapability;
    script?: string;
    /** 展示用标签（可选）。内置网关用它把同名模型按来源渠道区分，如「gpt-image-2.5-sunburst（toapis）」。 */
    label?: string;
    /**
     * 只能经内置网关调用（渠道是异步任务协议，直连拿不到图）。
     * 模型下拉据此隐藏同名的直连条目，并保留网关这条。
     */
    /** 服务端网关条目来源协议（如 "gemini"），用于精确识别支持 8K 的原生协议模型。 */
    protocol?: string;
    videoAdapter?: string;
    gatewayOnly?: boolean;
    /** 该模型在内置网关里对应的上游渠道名（用于与前端自配渠道对应）。 */
    sourceChannel?: string;
    /**
     * 该模型在内置网关里对应的服务端 provider id（如 `user-toapis.com`）。
     * 屏蔽清单用它当稳定标识 —— 渠道改名不会让已隐藏的模型悄悄复活。
     */
    providerId?: string;
    /**
     * 个人渠道条目（2026-10-26）：按账号自配、只影响本人，经内置网关转发。
     * 模型下拉据此豁免「同名去重」—— 个人渠道与本地引擎是真·两个后端，
     * 如 minimax-h3（V·个人渠道）与本地 minimax-h3 必须同显，不能被顶掉。
     */
    personal?: boolean;
    /** 全局显示名次（2026-12-16）：服务端 model-order.json 的名次；没有 rank 的排最后。 */
    rank?: number;
    /** 管理员自定义的视频模型参数规格（可选）。 */
    videoSpec?: VideoModelSpec;
    /** 管理员自定义的生图模型参数规格（可选）。 */
    imageSpec?: ImageModelSpec;
};

export type ModelChannel = {
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    models: ChannelModel[];
    /** 慢速/公网直连渠道：请求经本机 server 代理，避免浏览器长连接被掐断 */
    useProxy?: boolean;
};

/**
 * 个人模型渠道（2026-10-26）：按账号自配、只影响本人，不进全局 providers.json。
 * 存储形态与 data/providers.json 条目对齐（服务端 aiGateway 直接消费），单一事实源在
 * 服务端 user_data 的 'user-channels' 域 —— 前端只留内存态（见 ConfigStore.personalChannels，
 * 刻意不进 localStorage 持久化，跨设备天然一致）。
 */
export type PersonalChannelRecord = {
    id: string;
    name: string;
    base_url: string;
    api_key: string;
    protocol: "openai-compat";
    enabled?: boolean;
    models: Array<{ model: string; caps: string[] }>;
};

export type AiConfig = {
    channelMode: "remote" | "local";
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    channels: ModelChannel[];
    /** 解析后标记：当前请求渠道是否经本机 server 代理（运行时字段，不入持久化） */
    useProxy?: boolean;
    model: string;
    imageModel: string;
    videoModel: string;
    textModel: string;
    audioModel: string;
    /** 桥接模式开关：关闭时 Agent 面板隐藏桥接引擎相关入口，仅保留画布模型。 */
    bridgeModeEnabled: boolean;
    /**
     * 内置网关（gateway）里被隐藏的**条目**清单。
     *
     * 为什么不能只存模型名：内置网关的模型清单是「模型 × 渠道」一条（同一个模型名可能由
     * openaiCompat / toapis / duomi 三家同时提供，各是一条），只按模型名屏蔽会导致
     * 「删了 toapis 那条 → 因为 openaiCompat 还有同名模型而被判定成没删 → 同步后复活」，
     * 而且一旦真的按名屏蔽，又会把别家的同名条目一起误伤。
     *
     * 现在的取值是**条目键** `providerId::模型名`（如 `user-toapis.com::gpt-image-2.5-sunburst`），
     * 用 providerId 而不是渠道名，是为了渠道改名后已隐藏的模型不会悄悄复活。
     * 兼容：老数据里的纯模型名仍然认，语义是「该模型名的所有条目都隐藏」（即修复前的行为）。
     */
    hiddenGatewayModels: string[];
    /**
     * 标记为「只能经内置网关调用」的来源渠道名（异步任务协议，直连拿不到图）。
     *
     * 由 `syncGatewayChannel` 从服务端**全量**条目里收集，**不受隐藏清单影响** ——
     * 早先是从「当前可见的网关模型」反推，于是把某个渠道整条隐藏后，这个集合里就没有它了，
     * 该渠道的**直连条目**会立刻冒出来（而它直连必然失败）。派生字段，不入团队默认。
     */
    /** 本地模型自定义名（2026-12-16）：[模型名] → 自定义名；随 config 持久化，防刷新闪回默认名。 */
    localModelLabels?: Record<string, string>;
    gatewayOnlyChannels?: string[];
    /**
     * 「网关里被隐藏的条目」对应到**本机直连渠道**的坐标，由 `syncGatewayChannel` 算出。
     *
     * 为什么必须有：管理员登录时会把服务端每个 provider 水合成一条本机**直连渠道**，
     * 所以只藏网关那条不够 —— 直连那条（如 `api.b.ai`）照样出现在画布下拉里，
     * 用户会看到「隐藏了 bai 还是能选到」。用 baseUrl 对应（与水合同一口径），
     * 渠道名被改过、或同名指向别处时都不会误伤。派生字段，不入团队默认。
     */
    hiddenDirect?: {
        /** 整条渠道被隐藏：该 baseUrl 的本机直连渠道整体剔除。 */
        providerBaseUrls: string[];
        /** 单条被隐藏：只剔除该 baseUrl 渠道上的这一个模型。 */
        entries: Array<{ baseUrl: string; model: string }>;
    };
    /** 服务端下发的当前用户不可用本地模型键清单（如 ["qwen-image-2.1"]）。派生字段，不入团队默认。 */
    deniedLocalModels?: string[];
    audioVoice: string;
    audioFormat: string;
    audioSpeed: string;
    audioInstructions: string;
    /**
     * 本地音频引擎（comfy-audio-*）的三个专属控件：歌词 / 时长 / 种子。
     * 只在音频模型选了 comfy-audio-* 时生效；云端 TTS 渠道收不到这些字段。
     * `audioSeed: "-1"` = 每次随机，与视频 seed 同一约定。
     */
    audioLyrics: string;
    audioSeconds: string;
    audioSeed: string;
    videoSeconds: string;
    vquality: string;
    videoGenerateAudio: string;
    videoWatermark: string;
    /** 本地 MiniMax-H3 是否挂 Veda 稀疏注意力（只在本地渠道生效，默认开）。 */
    videoVeda: string;
    /**
     * 本地 MiniMax-H3 画质/速度档位：speed=8/4 步 Turbo（默认，历史行为）/ balanced=Turbo 强度
     * 0.8 + 12/8 步 / quality=摘 Turbo 的 20 步基线。非 speed 档服务端强制关 Veda
     * （打分器只训了 8 步 Turbo 分布），耗时约 1.5×/2.5×。与服务端 VIDEO_TIERS 一一对应。
     */
    videoTier: string;
    /**
     * 本地 MiniMax-H3 的随机种子。`"-1"` = 每次随机，与超分弹窗、comfyGen 的 `resolveSeed` 同一约定；
     * 云端那几家的 /videos 协议没有 seed 字段，所以它只在本地渠道生效。
     */
    videoSeed: string;
    /**
     * 本地 MiniMax-H3 的**参考图语义**。`"fl"` = 第 1 张当首帧、第 2 张当尾帧（默认，保持既有行为）；
     * `"ref"` = 全部当参考图（R2VA：换 ref2va UNET + 4 步 LoRA，最多 9 张）。
     * 必须显式选 —— 两张图在两种模式下含义完全不同，按张数推断必然出错。
     */
    videoRefMode: string;
    /** h3_video（videoSpec.advanced）的动态优化开关：string "true"/"false" */
    videoMartialArts: string;
    /** h3_video（videoSpec.advanced.motionSpeed）的动作速度，默认 1 */
    videoMotionSpeed: string;
    systemPrompt: string;
    reasoningEffort: ReasoningEffort;
    models: string[];
    quality: string;
    /** 出图分辨率档位：auto / 1k / 2k / 4k；auto 表示不指定，由比例按默认短边算 */
    resolution: string;
    size: string;
    background: string;
    /**
     * 本地 Qwen-Image 2.1 的**全局负面提示词**（避让条款），只在本地引擎渠道的**文生图**生效：
     * 图生图不追加（参考图原有的文字/水印/背景会被当成「该去掉的东西」），云端渠道也收不到这个字段。
     *
     * ⚠️ 它不是喂给工作流的 `negative_prompt` 输入口：Qwen 2.1 是 guidance 内置模型、KSampler 的 cfg 锁死 1.0，
     * 而内核在 cfg=1 时**根本不求解负面条件**（ComfyUI `comfy/samplers.py` 的 cfg1 优化），
     * 即使求了，`uncond + (cond - uncond) × 1.0` 也恰好等于正向条件 —— 填了等于没填。
     * 所以服务端把它作为一句自然语言约束**追加到正向提示词末尾**（与透明背景 `TRANSPARENT_HINT` 同一机制）。
     * 留空 = 不追加。
     */
    comfyAvoidPrompt: string;
    count: string;
    canvasImageCount: string;
};

export type ConfigTabKey = "channels" | "preferences" | "prompt-sources" | "local-storage" | "users" | "credits";

export const CONFIG_STORE_KEY = "infinite-canvas:ai_config_store";
const CHANNEL_MODEL_SEPARATOR = "::";
const OPENAI_BASE_URL = "https://api.openai.com";

/** 内置渠道不在配置页渠道列表展示：default=初始占位渠道（fallback 依赖，仅隐藏不删数据）。
 *  gateway（服务端公共轨）已恢复显示：局域网部署时同事零配置直接使用服务端 providers.json 的渠道。 */
export const BUILTIN_CHANNEL_IDS: ReadonlySet<string> = new Set(["default"]);
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

export type ProviderPreset = {
    key: string;
    name: string;
    baseUrl: string;
    apiFormat: ApiCallFormat;
};

export const PROVIDER_PRESETS: ProviderPreset[] = [
    { key: "openai", name: "OpenAI", baseUrl: OPENAI_BASE_URL, apiFormat: "openai" },
    { key: "gemini", name: "Google Gemini", baseUrl: GEMINI_BASE_URL, apiFormat: "gemini" },
    { key: "ark", name: "火山方舟 Ark", baseUrl: ARK_BASE_URL, apiFormat: "ark" },
];

export const defaultConfig: AiConfig = {
    channelMode: "local",
    baseUrl: OPENAI_BASE_URL,
    apiKey: "",
    apiFormat: "openai",
    channels: [
        {
            id: "default",
            name: i18n.t("config.channels.defaultName"),
            baseUrl: OPENAI_BASE_URL,
            apiKey: "",
            apiFormat: "openai",
            models: [
                { name: "gpt-image-2", capability: "image" },
                { name: "grok-imagine-video", capability: "video" },
                { name: "gpt-5.5", capability: "text" },
                { name: "gpt-4o-mini-tts", capability: "audio" },
            ],
        },
    ],
    model: "default::gpt-image-2",
    imageModel: "default::gpt-image-2",
    videoModel: "default::grok-imagine-video",
    textModel: "default::gpt-5.5",
    audioModel: "default::gpt-4o-mini-tts",
    // 桥接模式（连本机 Codex）默认关闭：由管理员在偏好设置里统一开关，关闭时相关入口与提示全部隐藏。
    bridgeModeEnabled: false,
    hiddenGatewayModels: [],
    gatewayOnlyChannels: [],
    hiddenDirect: { providerBaseUrls: [], entries: [] },
    audioVoice: "alloy",
    audioFormat: "mp3",
    audioSpeed: "1",
    audioInstructions: "",
    audioLyrics: "",
    audioSeconds: "60",
    audioSeed: "-1",
    videoSeconds: "6",
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoVeda: "true",
    videoTier: "speed",
    videoSeed: "-1",
    videoRefMode: "ref",
    videoMartialArts: "false",
    videoMotionSpeed: "1",
    systemPrompt: "",
    reasoningEffort: "auto",
    models: ["default::gpt-image-2", "default::grok-imagine-video", "default::gpt-5.5", "default::gpt-4o-mini-tts"],
    quality: "auto",
    resolution: "auto",
    // 宽高比默认 **auto**（= 不发 size 字段，比例交由模型按提示词决定）。
    // 历史上这里是 "1:1"，于是任何没在节点面板上手动选过比例的生成都被钉成方图 ——
    // 提示词里写了「9:16竖版」也一样（2026-10-08 用户点名改成 auto）。
    // ⚠️ 这个值会被「团队默认」在登录时整份覆盖（session-init.tsx → applyToConfig），
    // 所以只改这里对同事不生效，必须同时改服务端 data/team-defaults.json 里的 size。
    size: "auto",
    background: "",
    // 本地 Qwen-Image 2.1 的全局避让条款（见上面类型注释：走正向提示词，不走 cfg=1 下无效的负面条件）。
    // ⚠️ 这里是「出厂默认」，会被「团队默认」在登录时覆盖（session-init → applyToConfig）：
    // 管理员在偏好设置里改完并发布后，全员以 data/team-defaults.json 里这份为准。
    // 文案刻意不写「不要文字」—— 该模型的卖点就是文字渲染，一刀切会把海报该有的字一起压掉，
    // 所以只压「乱码 / 伪文字」。
    comfyAvoidPrompt: "画面避免出现：乱码或拼错的文字、伪文字符号、水印、签名、二维码、外框与画框、多余的肢体与手指、畸形的手部、五官与面部错位、重复的人物、低分辨率、噪点与压缩痕迹、过曝或死黑区域、低质量、JPEG伪影、压缩失真、不对称眼睛、错位牙齿、死亡眼神、异常肤色、残缺身体、杂乱背景",
    count: "1",
    // 画布新建图片/配置节点的默认生图张数。与 count 同样取 1：绝大多数场景只想要一张，
    // 出 3 张既慢又费额度，需要多张时在节点的图片设置里调（配置页仍可改全局默认）。
    canvasImageCount: "1",
};

type ConfigStore = {
    config: AiConfig;
    isConfigOpen: boolean;
    configTab: ConfigTabKey;
    shouldPromptContinue: boolean;
    /** 个人渠道内存态（不持久化）：登录后从服务端拉，保存后整份回写。来源单一，避免与 config 域双写漂移。 */
    personalChannels: PersonalChannelRecord[];
    setPersonalChannels: (channels: PersonalChannelRecord[]) => void;
    updateConfig: <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: ConfigTabKey) => void;
    setConfigDialogOpen: (isOpen: boolean) => void;
    clearPromptContinue: () => void;
};

const VIDEO_KEYWORDS = ["video", "sora", "veo", "kling", "wan", "hailuo"];

export function boolConfig(value: string, fallback: boolean) {
    return value ? value === "true" : fallback;
}
const AUDIO_KEYWORDS = ["audio", "tts", "speech", "voice", "music", "sound"];
const IMAGE_KEYWORDS = ["seedream", "gpt-image", "image", "dall-e", "dalle", "imagen", "flux", "sdxl", "stable-diffusion", "midjourney", "nano-banana"];

/** Best-effort default capability for a freshly fetched model name; user can override in the channel editor. */
export function guessCapability(name: string): ModelCapability {
    const value = name.toLowerCase();
    if (VIDEO_KEYWORDS.some((keyword) => value.includes(keyword))) return "video";
    if (AUDIO_KEYWORDS.some((keyword) => value.includes(keyword))) return "audio";
    if (IMAGE_KEYWORDS.some((keyword) => value.includes(keyword))) return "image";
    return "text";
}

function findChannelModel(config: AiConfig, value: string): { channel: ModelChannel; model: ChannelModel } | null {
    const decoded = decodeChannelModel(value);
    const name = decoded?.model || value;
    const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : config.channels.find((item) => item.models.some((model) => model.name === name));
    const model = channel?.models.find((item) => item.name === name);
    return channel && model ? { channel, model } : null;
}

export function supportsImage8k(
    config: Pick<AiConfig, "channels" | "baseUrl" | "apiFormat" | "model" | "imageModel">,
    modelValue?: string,
): boolean {
    const target = (modelValue || config.model || config.imageModel || "").trim();
    if (!target) return false;
    const customSpec = findCustomImageModelSpec(config.channels, target);
    if (customSpec) {
        return Boolean(customSpec.resolutions?.some((r) => r.toLowerCase() === "8k"));
    }
    const hit = findChannelModel(config as AiConfig, target);
    const bare = baseModelName(hit?.model.name || modelOptionName(target)).toLowerCase();
    return bare.includes("nano-banana-3");
}

export function effectiveImageResolution(
    config: Pick<AiConfig, "channels" | "baseUrl" | "apiFormat" | "model" | "imageModel" | "resolution">,
    modelValue?: string,
    resolutionOverride?: string,
): string {
    const target = (modelValue || config.model || config.imageModel || "").trim();
    const raw = (resolutionOverride ?? config.resolution ?? "auto").trim();
    const customSpec = findCustomImageModelSpec(config.channels, target);
    if (customSpec) {
        const clamped = specImageResolutionFor(raw, customSpec);
        return clamped || "auto";
    }
    if (raw.toLowerCase() === "8k" && !supportsImage8k(config, modelValue)) return "4k";
    return raw || "auto";
}

export function modelCapabilityOf(config: AiConfig, value: string): ModelCapability | undefined {
    return findChannelModel(config, value)?.model.capability;
}

export function modelMatchesCapability(config: AiConfig, value: string, capability?: ModelCapability) {
    if (!capability) return true;
    return modelCapabilityOf(config, value) === capability;
}

export function isDeniedLocalModel(config: AiConfig, value: string | undefined) {
    if (!value || !config.deniedLocalModels?.length) return false;
    const decoded = decodeChannelModel(value);
    return Boolean(decoded && decoded.channelId === LOCAL_COMFY_CHANNEL_ID && config.deniedLocalModels.includes(decoded.model));
}

export function resolveModelForCapability(config: AiConfig, currentModel: string | undefined, capability: ModelCapability) {
    const defaultModel = capability === "image" ? config.imageModel : capability === "video" ? config.videoModel : capability === "audio" ? config.audioModel : config.textModel;
    const fallbackModel = capability === "image" ? defaultConfig.imageModel : capability === "video" ? defaultConfig.videoModel : capability === "audio" ? defaultConfig.audioModel : defaultConfig.textModel;
    if (currentModel && !isDeniedLocalModel(config, currentModel) && modelMatchesCapability(config, currentModel, capability)) return currentModel;
    if (defaultModel && !isDeniedLocalModel(config, defaultModel) && modelMatchesCapability(config, defaultModel, capability)) return defaultModel;
    // 回落前优先挑一个"已填 apiKey"的同能力渠道模型，避免落到内置无 key 默认渠道而误弹配置
    const readyModel = selectableModelsByCapability(config, capability).find((value) => isAiConfigReady(config, value));
    if (readyModel) return readyModel;
    return fallbackModel;
}

/** 内置网关渠道（服务端公共轨）的模型。 */
export function builtinGatewayModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    const gateway = config.channels.find((channel) => channel.id === "gateway");
    if (!gateway) return [];
    if (!capability) return gateway.models.map((model) => encodeChannelModel(gateway.id, model.name));
    return gateway.models.filter((model) => model.capability === capability).map((model) => encodeChannelModel(gateway.id, model.name));
}

export function selectableModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    // default 渠道不进任何模型下拉；gateway（服务端公共轨）会进，供局域网同事零配置使用。
    const deniedLocal = config.deniedLocalModels?.length ? new Set(config.deniedLocalModels) : null;
    const visible = config.channels.filter((channel) => !BUILTIN_CHANNEL_IDS.has(channel.id));
    return visible.flatMap((channel) =>
        channel.models
            .filter((model) => {
                if (capability && model.capability !== capability) return false;
                if (deniedLocal && channel.id === LOCAL_COMFY_CHANNEL_ID && deniedLocal.has(model.name)) return false;
                return true;
            })
            .map((model) => encodeChannelModel(channel.id, model.name)),
    );
}

export const GATEWAY_CHANNEL_ID = "gateway";

/**
 * 本地 ComfyUI 渠道（Qwen-Image 2.1 生图，由 server/comfyGen.js 驱动本机 8001 实例）。
 *
 * 为什么做成「内置渠道」而不是服务端 provider：前端是**按 baseUrl** 把服务端 provider
 * 水合成本机直连渠道的，而本机引擎没有 baseUrl —— 走那条路会被静默丢掉。
 * 它本质上是「本机应用自带的能力」，与 gateway 同一层级，所以在 normalizeChannels 里保证存在。
 *
 * 三条约束，改这里时别漏：
 *   1) `isAiConfigReady` 必须特判为就绪（它没有 baseUrl/apiKey），否则用户一选中就弹渠道配置框；
 *   2) 生成请求必须改走本机 server：图片 → `/api/canvas/generate`（`image.ts` 的本地分支），
 *      视频 → `/api/canvas/video-task`（`video.ts` 的本地分支），否则会去直连一个空 baseUrl 而失败 —— 那比不给选更糟；
 *   3) **不能**放进 BUILTIN_CHANNEL_IDS：那个集合的用途是「从下拉里隐藏」（default 就是），
 *      放进去画布下拉里就看不到它了。
 */
export const LOCAL_COMFY_CHANNEL_ID = "local-comfyui";
/** 本地引擎暴露的模型键（与 server/comfyGen.js 的 MODEL_KEY 一致）。 */
export const LOCAL_COMFY_MODEL = "qwen-image-2.1";
/** 本地视频模型键（与 server/comfyVideo.js 的 MODEL_KEY 一致）—— 同一个 8001 实例、另一份工作流。 */
export const LOCAL_COMFY_VIDEO_MODEL = "minimax-h3";

/**
 * 当前请求是否落在本地 ComfyUI 的**音频**引擎上；是则返回引擎键（ace/music3/sfx），否则 null。
 * 模型键与 server/comfyAudio.js 的 AUDIO_ENGINES 一字对应（comfy-audio-ace/music3/sfx）。
 * 与 isLocalComfyVideo 同理：判据必须是渠道 + 模型两件事，只判渠道会把本地 TTS/生图误伤进来。
 */
export function localComfyAudioEngine(config: AiConfig, value?: string): "ace" | "music3" | "sfx" | null {
    const decoded = decodeChannelModel(value || config.model || config.audioModel);
    if (decoded?.channelId !== LOCAL_COMFY_CHANNEL_ID) return null;
    const name = decoded.model;
    if (name === "comfy-audio-ace") return "ace";
    if (name === "comfy-audio-music3") return "music3";
    if (name === "comfy-audio-sfx") return "sfx";
    return null;
}

/**
 * 当前请求是否落在本地 **TTS**（8002 独立实例）上；dub=IndexTTS 配音·克隆、chat=VibeVoice 多角色对话。
 * 与 server/comfyTTS.js 的 TTS_ENGINES 键一字对应。
 */
export function localComfyTTSEngine(config: AiConfig, value?: string): "dub" | "chat" | null {
    const decoded = decodeChannelModel(value || config.model || config.audioModel);
    if (decoded?.channelId !== LOCAL_COMFY_CHANNEL_ID) return null;
    if (decoded.model === "comfy-tts-dub") return "dub";
    if (decoded.model === "comfy-tts-chat") return "chat";
    return null;
}

export function isLocalComfyChannel(channelId: string | undefined | null) {
    return channelId === LOCAL_COMFY_CHANNEL_ID;
}

/**
 * 当前请求是否落在「本地 ComfyUI」的**视频**模型上。
 * 判据必须是渠道 + 模型两件事：同一个 local-comfyui 渠道下挂着生图与视频两个模型，
 * 只判渠道会把视频也送进 /api/canvas/generate（那边 mode 只认 t2i/i2i，会直接 400）。
 */
export function isLocalComfyVideo(config: AiConfig, value?: string) {
    const decoded = decodeChannelModel(value || config.model || config.videoModel);
    return decoded?.channelId === LOCAL_COMFY_CHANNEL_ID && decoded.model === LOCAL_COMFY_VIDEO_MODEL;
}

export function localComfyChannel(labels?: Record<string, string>): ModelChannel {
    const labelOf = (name: string, fallback: string) => String(labels?.[name] || "").trim() || fallback;
    return createModelChannel({
        id: LOCAL_COMFY_CHANNEL_ID,
        name: i18n.t("config.channels.localComfyName"),
        // baseUrl 填 "/api" 而不是空串：与内置网关渠道同一做法 ——
        // 一是让「配置 → 渠道」列表里显示一个有意义的值（空串会显示成「未填写接口地址」，
        // 看起来像坏了），二是如实表达「请求确实打到本机 server 的 /api」。
        // ⚠️ 它不参与 OpenAI 兼容调用：图片出口是 /api/canvas/generate、视频出口是
        // /api/canvas/video-task（见 image.ts / video.ts 的本地分支）。
        baseUrl: "/api",
        apiKey: "",
        apiFormat: "openai",
        // 生图/视频/音频同一个 8001 实例、各自的工作流，所以是一个渠道挂五个模型；
        // TTS（配音/对话）在 8002 独立实例，但**同一个渠道**——用户在音频下拉里一次看全所有本地能力。
        // label（2026-11-14 用户最终定稿）：**下拉里除了名字什么都不加**，连「（本地）」也不要
        // （用户原话：「本地和内置网关都不需要，显示的名字都是按我修改的名字，不要给我加后缀没用」）。
        // 生图/视频直接用它本身的型号名；音频那几条原带「· 特长」注记也一并去掉 ——
        // 用户要的是「我配什么就显示什么」，方言式注记属于我们自作主张。
        // 值仍是模型键不变；label 会经 modelOptionLabel 流向画布下拉与 Agent 模型列表，改这里一处即可。
        models: [
            { name: LOCAL_COMFY_MODEL, capability: "image", label: labelOf(LOCAL_COMFY_MODEL, "Qwen-Image 2.1 Turbo") },
            { name: LOCAL_COMFY_VIDEO_MODEL, capability: "video", label: labelOf(LOCAL_COMFY_VIDEO_MODEL, "MiniMax-H3") },
            { name: "comfy-audio-ace", capability: "audio", label: labelOf("comfy-audio-ace", "ACE-Step 1.5") },
            { name: "comfy-audio-music3", capability: "audio", label: labelOf("comfy-audio-music3", "MiniMax Music3") },
            { name: "comfy-audio-sfx", capability: "audio", label: labelOf("comfy-audio-sfx", "Stable Audio") },
            { name: "comfy-tts-dub", capability: "audio", label: labelOf("comfy-tts-dub", "IndexTTS-2") },
            { name: "comfy-tts-chat", capability: "audio", label: labelOf("comfy-tts-chat", "VibeVoice") },
        ],
    });
}

/**
 * 画布节点模型下拉的选项：自定义渠道优先，内置网关（gateway）仅补位。
 *
 * 语义：同一模型名若已有自定义渠道提供，则隐藏 gateway 里的同名项——两者往往是同一上游
 * （例如前端自建 openaiCompat 与服务端 providers.json 的 user-openaiCompat），全列出来只会重复。
 * gateway 独有、自定义渠道没有的模型仍然保留（如只有服务端 providers.json 提供的条目）。
 * 同名不同自定义渠道之间不去重：靠 `模型名（渠道名）` 区分，选谁都行。
 *
 * 注意：不能用 isBuiltinChannelModel 区分「是否 gateway」——那个函数判断的是
 * BUILTIN_CHANNEL_IDS（只含 default），gateway 并不在其中。
 */
/**
 * 读当前登录用户的 features（2026-11-13）。
 * 惰性 require user store：本 store 被 user store 反向引用会循环（auth.ts 引 config），
 * 动态取 getState() 规避模块加载环。
 */
function readCurrentUserFeatures(): import("@/services/api/auth").UserFeatures | null {
    try {
        const user = useUserStore.getState().user;
        return user ? parseUserFeatures(user.features) : null;
    } catch {
        return null;
    }
}

export function canvasModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    const isGatewayModel = (model: string) => decodeChannelModel(model)?.channelId === GATEWAY_CHANNEL_ID;
    // 内置网关里标了 gatewayOnly 的渠道是「异步任务协议」：直连拿不到图（提交只返回任务 id），
    // 所以隐藏同名直连渠道的条目，只留网关那条 —— 否则用户会选到一条必然失败的路线。
    // 注意只隐藏「同一个渠道」的直连条目（按渠道名对应），不能按模型名一刀切，
    // 否则 openaiCompat 等同名但直连可用的渠道会被误伤。
    //
    // ⚠️ 这个集合必须来自 config.gatewayOnlyChannels（由 syncGatewayChannel 从服务端**全量**条目
    // 收集），不能从下面「当前可见的网关模型」反推：把某渠道的网关条目整条隐藏后，反推出来
    // 的集合里就没有它了，该渠道的直连条目会立刻冒出来 —— 而它直连必然失败
    //（踩过：隐藏 toapis 的网关条目后，下拉里出现了 `user-toapis.com::gpt-image-2.5-sunburst`）。
    const gatewayOnlyChannels = new Set(config.gatewayOnlyChannels || []);
    if (!gatewayOnlyChannels.size) {
        // 兜底（老配置 / 未经 syncGatewayChannel 的场景）：仍按可见的网关条目反推。
        const gatewayModels = (config.channels.find((item) => item.id === GATEWAY_CHANNEL_ID)?.models || []);
        gatewayModels.filter((model) => model.gatewayOnly && model.sourceChannel).forEach((model) => gatewayOnlyChannels.add(model.sourceChannel as string));
    }
    // 保留旧约定：local-comfyui 同名时优先于非个人（全局）网关条目，个人渠道条目始终共存。
    const localComfyKeys = new Set(
        selectableModelsByCapability(config, capability)
            .filter((model) => decodeChannelModel(model)?.channelId === LOCAL_COMFY_CHANNEL_ID)
            .map((model) => canonicalModelKey(model))
            .filter(Boolean),
    );
    const gatewayModelsByCap = builtinGatewayModelsByCapability(config, capability).filter(
        (model) => isPersonalGatewayModel(config, model) || !localComfyKeys.has(canonicalModelKey(model)),
    );
    // 根治（2026-12-27）：内置网关优先于同名直连渠道（管理员过去走直连会绕过服务端，
    // 导致 /image 工作台、Agent 与 Gemini 协议的可用度 usage_events / 扣费 / 风控全为空）。
    // 按 (是否原生 Gemini 协议) + canonicalModelKey 分桶，避免同名 OpenAI 中转误吞官方 Gemini 入口；
    // local-comfyui 独立后端始终豁免，纯本地未同步到服务端的自定义渠道也照常保留。
    const gatewayNormalKeys = new Set<string>();
    const gatewayGeminiKeys = new Set<string>();
    for (const model of gatewayModelsByCap) {
        const key = canonicalModelKey(model);
        if (!key) continue;
        if (isGeminiProtocolModel(config, model)) gatewayGeminiKeys.add(key);
        else gatewayNormalKeys.add(key);
    }
    const custom = selectableModelsByCapability(config, capability)
        .filter((model) => !isGatewayModel(model))
        .filter((model) => {
            const decoded = decodeChannelModel(model);
            const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : null;
            // ① gatewayOnly 渠道（异步协议，直连拿不到图）整体剔除。
            if (channel && gatewayOnlyChannels.size && gatewayOnlyChannels.has(channel.name)) return false;
            // ② 在网关里被隐藏的渠道/模型，它的**直连**条目也要一起剔除。
            if (channel && isDirectEntryHidden(config.hiddenDirect, channel.baseUrl, modelOptionName(model))) return false;
            // ③ 已有同名内置网关条目时优先走网关（local-comfyui 独立引擎豁免）。
            if (decoded?.channelId !== LOCAL_COMFY_CHANNEL_ID) {
                const key = canonicalModelKey(model);
                const isGemini = channel?.apiFormat === "gemini";
                if (isGemini ? gatewayGeminiKeys.has(key) : gatewayNormalKeys.has(key)) return false;
            }
            return true;
        });
    /**
     * 剩余未进入网关的直连渠道（如纯本地未同步渠道）之间按规范化模型键去重，
     * 保留顺序里的第一条；local-comfyui 与网关条目不互相吞掉。
     */
    const customDeduped: string[] = [];
    const customSeen = new Set<string>();
    for (const model of custom) {
        const decoded = decodeChannelModel(model);
        if (decoded?.channelId === LOCAL_COMFY_CHANNEL_ID) {
            customDeduped.push(model);
            continue;
        }
        const base = canonicalModelKey(model);
        if (customSeen.has(base)) continue;
        customSeen.add(base);
        customDeduped.push(model);
    }
    const all = [...gatewayModelsByCap, ...customDeduped];
    // 模型显示顺序（2026-12-16 用户需求）：严格按管理员后台配置的全局名次（服务端 model-order.json）。
    // 合并后的三段按 rank 升序稳定排序；没 rank 的（老服务端 / 未配置）排最后并保持原相对顺序。
    const rankOfOption = (value: string): number => {
        const decoded = decodeChannelModel(value);
        if (!decoded) return Number.POSITIVE_INFINITY;
        const channel = config.channels.find((item) => item.id === decoded.channelId);
        const model = channel?.models.find((item) => item.name === decoded.model);
        return typeof model?.rank === "number" ? model.rank : Number.POSITIVE_INFINITY;
    };
    // 与管理端「内置网关模型」列表共用同一排序口径（stores/rank-order.ts），别另造一套。
    const allRanked = stableSortByRank(all, rankOfOption);
    // 功能权限过滤（2026-11-13）：被关掉的引擎，模型从下拉里**彻底消失**而不是点了 403。
    // 判据放 model-visibility.ts（可在 node 下跑单测）；features 从 user store 取 ——
    // 本 store 不能直接依赖 user store（会引循环），所以由调用层传入或在此惰性读取。
    const userFeatures = readCurrentUserFeatures();
    const deniedLocal = config.deniedLocalModels?.length ? new Set(config.deniedLocalModels) : null;
    const visible = allRanked.filter((model) => {
        const decoded = decodeChannelModel(model);
        if (deniedLocal && decoded?.channelId === LOCAL_COMFY_CHANNEL_ID && deniedLocal.has(decoded.model)) {
            return false;
        }
        const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : null;
        return !isModelHiddenForFeatures(userFeatures, {
            value: model,
            channelId: decoded?.channelId,
            channelName: channel?.name,
            isGateway: isGatewayModel(model),
            isPersonal: isPersonalGatewayModel(config, model),
        });
    });
    return visible;
}

/** 该模型是否来自内置网关里标记为「只能走网关」的渠道（异步协议，直连拿不到图）。 */export function isGatewayOnlyModel(config: AiConfig, model: string) {
    const decoded = decodeChannelModel(model);
    if (!decoded || decoded.channelId !== GATEWAY_CHANNEL_ID) return false;
    const gateway = config.channels.find((item) => item.id === GATEWAY_CHANNEL_ID);
    return Boolean(gateway?.models.find((item) => item.name === decoded.model)?.gatewayOnly);
}

/** 该模型是否是内置网关里的个人渠道条目（按账号自配、只影响本人）。模型下拉据此豁免同名去重。 */
export function isPersonalGatewayModel(config: AiConfig, model: string) {
    const decoded = decodeChannelModel(model);
    if (!decoded || decoded.channelId !== GATEWAY_CHANNEL_ID) return false;
    const gateway = config.channels.find((item) => item.id === GATEWAY_CHANNEL_ID);
    return Boolean(gateway?.models.find((item) => item.name === decoded.model)?.personal);
}

/** 该模型是否走原生 Gemini 协议（与 OpenAI 兼容同名代理通道隔离去重，避免官方 8K 入口被同名中转隐藏）。 */
export function isGeminiProtocolModel(config: AiConfig, model: string) {
    const decoded = decodeChannelModel(model);
    if (!decoded) return false;
    const channel = config.channels.find((item) => item.id === decoded.channelId);
    if (!channel) return false;
    return channel.apiFormat === "gemini" || channel.models.find((item) => item.name === decoded.model)?.protocol === "gemini";
}

/** 该模型选项是否属于内置渠道（gateway/default）——模型下拉展示层过滤用。 */
export function isBuiltinChannelModel(model: string) {
    const decoded = decodeChannelModel(model);
    return decoded ? BUILTIN_CHANNEL_IDS.has(decoded.channelId) : false;
}

/** The user script (if any) attached to a model; empty string means use the system default call. */
export function resolveModelScript(config: AiConfig, value: string) {
    return findChannelModel(config, value)?.model.script?.trim() || "";
}

function isAiConfigReady(config: AiConfig, model: string) {
    const channel = resolveModelChannel(config, model);
    // 本地 ComfyUI 引擎没有 baseUrl/apiKey（出图请求由本机 server 代发给 ComfyUI），
    // 必须特判为「就绪」，否则用户一选中它就会弹「渠道未配置」对话框。
    if (isLocalComfyChannel(channel.id)) return Boolean(model.trim());
    return Boolean(model.trim() && channel.baseUrl.trim() && channel.apiKey.trim());
}

export const useConfigStore = create<ConfigStore>()(
    persist(
        (set, get) => ({
            config: defaultConfig,
            isConfigOpen: false,
            configTab: "channels",
            shouldPromptContinue: false,
            personalChannels: [],
            setPersonalChannels: (personalChannels) => set({ personalChannels }),
            updateConfig: (key, value) =>
                set((state) => ({
                    config: {
                        ...state.config,
                        [key]: value,
                    },
                })),
            isAiConfigReady: (config, model) => isAiConfigReady(config, model),
            openConfigDialog: (shouldPromptContinue = false, configTab = "channels") => set({ isConfigOpen: true, shouldPromptContinue, configTab }),
            setConfigDialogOpen: (isConfigOpen) => set({ isConfigOpen }),
            clearPromptContinue: () => set({ shouldPromptContinue: false }),
        }),
        {
            name: CONFIG_STORE_KEY,
            // v1：画布默认生图张数 3 → 1。老用户（含本机已登录过的账号）localStorage 里已经
            // 落了旧的默认值 "3"，只改 defaultConfig 盖不住 —— 不迁移的话只有全新用户是 1 张。
            // 判据限定为「恰好等于旧默认值」，用户自己填过的其它数字不动。
            // v2：桥接模式默认 true → false（改为管理员统一控制）。老配置里已落 true，同样得迁移，
            // 否则「默认关闭」只对全新用户成立。迁移后仍由团队默认（服务端）最终决定。
            // v3：画布默认宽高比 "1:1" → "auto"。判据仍限定「恰好等于旧默认值」——
            // 用户自己填过的其它比例不动。⚠️ 分不出「沿用旧默认」和「就是想要方图」这两种 1:1，
            // 这是与 v1 同一笔代价；节点上已经存过的 metadata.size 不受影响（只改新节点的默认）。
            // 本机这套部署里团队默认会下发 size，登录后本来就会覆盖本地值 —— 迁移主要服务
            // 没发布团队默认的部署、以及拉取到默认之前的那段时间。
            version: 3,
            migrate: (persisted, version) => {
                const persistedConfig = ((persisted || {}) as { config?: Partial<AiConfig> }).config || {};
                const next: Partial<AiConfig> = { ...persistedConfig };
                if (version < 1 && persistedConfig.canvasImageCount === "3") next.canvasImageCount = "1";
                if (version < 2) next.bridgeModeEnabled = false;
                if (version < 3 && persistedConfig.size === "1:1") next.size = "auto";
                return { config: { ...defaultConfig, ...next } };
            },
            partialize: (state) => ({ config: state.config }),
            merge: (persisted, current) => {
                const persistedState = (persisted || {}) as Partial<ConfigStore>;
                const persistedConfig = (persistedState.config || {}) as Partial<AiConfig>;
                const config = { ...defaultConfig, ...persistedConfig };
                if (!Array.isArray(persistedConfig.channels)) config.channels = [];
                const channels = normalizeChannels(config);
                const models = modelOptionsFromChannels(channels);
                return {
                    ...current,
                    config: {
                        ...config,
                        channelMode: "local",
                        apiFormat: normalizeApiFormat(config.apiFormat),
                        channels,
                        models,
                        imageModel: normalizeModelOptionValue(config.imageModel || config.model, channels),
                        videoModel: normalizeModelOptionValue(config.videoModel, channels),
                        textModel: normalizeModelOptionValue(config.textModel || config.model, channels),
                        audioModel: normalizeModelOptionValue(config.audioModel || defaultConfig.audioModel, channels),
                        audioVoice: config.audioVoice || defaultConfig.audioVoice,
                        audioFormat: config.audioFormat || defaultConfig.audioFormat,
                        audioSpeed: config.audioSpeed || defaultConfig.audioSpeed,
                        audioInstructions: config.audioInstructions || "",
                        audioLyrics: config.audioLyrics || "",
                        audioSeconds: config.audioSeconds || "60",
                        audioSeed: config.audioSeed || "-1",
                        reasoningEffort: config.reasoningEffort || "auto",
                        videoSeconds: config.videoSeconds || "6",
                        vquality: config.vquality || "720",
                        videoGenerateAudio: config.videoGenerateAudio || "true",
                        videoWatermark: config.videoWatermark || "false",
                        videoVeda: config.videoVeda || "true",
                        videoTier: config.videoTier || "speed",
                        videoSeed: config.videoSeed || "-1",
                        // 缺省「多图参考」：贴两张图默认当参考，首尾帧须显式选（2026-10-27 用户拍板，
                        // 原 fl 缺省会把「只是想当参考的两张图」静默送进首尾帧）；已存的 "fl" 照旧保留。
                        videoRefMode: config.videoRefMode === "fl" ? "fl" : "ref",
                        videoMartialArts: config.videoMartialArts === "true" ? "true" : "false",
                        videoMotionSpeed: config.videoMotionSpeed || "1",
                        canvasImageCount: config.canvasImageCount || defaultConfig.canvasImageCount,
                        resolution: config.resolution || "auto",
                    },
                };
            },
        },
    ),
);

export function useEffectiveConfig() {
    const config = useConfigStore((state) => state.config);
    return useMemo(() => ({ ...config, channelMode: "local" as const }), [config]);
}

/** Normalize a mixed list of raw model names or model objects into deduped ChannelModel entries. */
export function normalizeChannelModels(models: Array<string | ChannelModel> | undefined): ChannelModel[] {
    const seen = new Set<string>();
    const result: ChannelModel[] = [];
    for (const item of models || []) {
        const name = (typeof item === "string" ? item : item?.name || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const capability = typeof item === "string" ? guessCapability(name) : item.capability || guessCapability(name);
        const script = typeof item === "string" ? undefined : item.script?.trim() || undefined;
        // ⚠️ 这里必须把「内置网关」相关的附加字段一起带上：只 push 三个字段的话，
        // label / gatewayOnly / sourceChannel 会在渠道归一化时被静默丢掉，
        // 导致画布下拉既看不到网关专属条目、也认不出该隐藏哪条直连条目
        // （排查过一次：数据链路全对，就是这里被削掉了）。
        const label = typeof item === "string" ? undefined : item.label?.trim() || undefined;
        const protocol = typeof item === "string" ? undefined : item.protocol?.trim() || undefined;
        const videoAdapter = typeof item === "string" ? undefined : item.videoAdapter?.trim() || undefined;
        const gatewayOnly = typeof item === "string" ? undefined : item.gatewayOnly || undefined;
        const sourceChannel = typeof item === "string" ? undefined : item.sourceChannel || undefined;
        // providerId 同样必须带上：屏蔽清单用「providerId::模型名」当条目键，
        // 少了它就只能退回按渠道名匹配，渠道一改名已隐藏的模型就会复活。
        const providerId = typeof item === "string" ? undefined : item.providerId?.trim() || undefined;
        // personal 也要带上：模型下拉按它豁免同名去重（个人渠道条目与本地引擎同名时必须同显）。
        const personal = typeof item === "string" ? undefined : item.personal || undefined;
        // rank（2026-12-16）：全局显示名次；白名单式归一必须显式放行，否则会被静默削掉。
        const rank = typeof item === "string" ? undefined : typeof item.rank === "number" ? item.rank : undefined;
        // 视频模型自定义参数规格：同样是白名单字段，漏放会在归一化时丢失。
        const videoSpec = typeof item === "string" ? undefined : item.videoSpec || undefined;
        // 生图模型自定义参数规格：白名单字段，漏放会在归一化时丢失。
        const imageSpec = typeof item === "string" ? undefined : item.imageSpec || undefined;
        result.push({
            name,
            capability,
            script,
            ...(label ? { label } : {}),
            ...(protocol ? { protocol } : {}),
            ...(videoAdapter ? { videoAdapter } : {}),
            ...(gatewayOnly ? { gatewayOnly: true } : {}),
            ...(sourceChannel ? { sourceChannel } : {}),
            ...(providerId ? { providerId } : {}),
            ...(personal ? { personal: true } : {}),
            ...(rank !== undefined ? { rank } : {}),
            ...(videoSpec ? { videoSpec } : {}),
            ...(imageSpec ? { imageSpec } : {}),
        });
    }
    return result;
}

export function createModelChannel(channel?: Partial<ModelChannel>): ModelChannel {
    const apiFormat = normalizeApiFormat(channel?.apiFormat);
    return {
        id: channel?.id?.trim() || nanoid(),
        name: channel?.name?.trim() || i18n.t("config.channels.newName"),
        baseUrl: channel?.baseUrl?.trim() || defaultBaseUrlForApiFormat(apiFormat),
        apiKey: channel?.apiKey || "",
        apiFormat,
        models: normalizeChannelModels(channel?.models),
        useProxy: Boolean(channel?.useProxy),
    };
}

export function encodeChannelModel(channelId: string, model: string) {
    return `${channelId}${CHANNEL_MODEL_SEPARATOR}${model.trim()}`;
}

export function isChannelModelValue(value: string) {
    return value.includes(CHANNEL_MODEL_SEPARATOR);
}

export function decodeChannelModel(value: string) {
    const index = value.indexOf(CHANNEL_MODEL_SEPARATOR);
    if (index < 0) return null;
    return { channelId: value.slice(0, index), model: value.slice(index + CHANNEL_MODEL_SEPARATOR.length) };
}

export function modelOptionName(value: string) {
    return decodeChannelModel(value)?.model || value;
}

/**
 * 取不带渠道后缀的纯模型名。
 * 内置网关为区分同名模型（多个渠道提供同一个模型名）会存成「模型名（渠道名）」
 * （旧写法为「模型名@渠道id」，仍兼容）。请求时必须带后缀才能精确路由，
 * 但「按模型名去重 / 匹配图标 / 比对默认值」等场景要用纯名。
 */
export function baseModelName(value: string) {
    let out = value;
    const paren = out.lastIndexOf("（");
    if (paren > 0 && out.endsWith("）")) out = out.slice(0, paren);
    const at = out.lastIndexOf("@");
    if (at > 0) out = out.slice(0, at);
    return out;
}

/**
 * 「被隐藏的网关条目」对应到**本机直连渠道**的坐标。
 *
 * 为什么需要：管理员登录时 `hydrateChannelsFromServer()` 会把服务端每个 provider 水合成
 * 本机的一条**直连渠道**，于是「在内置网关里隐藏了 bai」只藏住了经网关那条路线，
 * 直连 `api.b.ai` 那条照样出现在画布下拉里（用户实测报过「隐藏了 bai 还是能看到」）。
 * 判据用 baseUrl 而不是渠道名：本机渠道名可能被改过，同名也可能指向别处。
 */
export type HiddenGatewayDirect = {
    /** 整条渠道被隐藏：对应 baseUrl 的本机直连渠道整体剔除。 */
    providerBaseUrls: string[];
    /** 单条被隐藏：只剔除该 baseUrl 渠道上的这一个模型。 */
    entries: Array<{ baseUrl: string; model: string }>;
};

/** 与 `server/engineCatalog.js#normalizeBaseUrl`、`provider-channels.ts#normalizeBaseUrl` 同口径。 */
export function normalizeBaseUrl(value: string) {
    return String(value || "").trim().toLowerCase().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** 该「本机直连条目」是否因网关里的隐藏而应从下拉剔除。 */
export function isDirectEntryHidden(direct: HiddenGatewayDirect | undefined, baseUrl: string, modelName: string) {
    if (!direct) return false;
    const base = normalizeBaseUrl(baseUrl);
    if (!base) return false;
    if ((direct.providerBaseUrls || []).includes(base)) return true;
    const model = baseModelName(modelName);
    return (direct.entries || []).some((entry) => entry.baseUrl === base && entry.model === model);
}

/**
 * 该模型选项值（`channelId::模型名`）是否已被内置网关的隐藏清单淘汰 —— 任何模型下拉都不该再列出它，
 * 钉选过它的地方也该清掉。两条路都要判，缺一条就会「关了还能看到/还在用」：
 *  · 网关条目：syncGatewayChannel 重建网关渠道时已按清单滤掉隐藏条目 —— 值仍指向网关渠道、
 *    但名字已不在其 models 里，即为被隐藏。网关渠道尚未同步（登录初期）时不算，避免加载竞态误判。
 *  · 本机直连条目（管理员水合渠道）：与 canvasModelsByCapability 第②层同口径，按 baseUrl 判
 *    isDirectEntryHidden —— agent 对话模型下拉（webTextModelOptions）踩过没接这层的坑。
 * 渠道不存在（未水合/已删）返回 false：按「缺席」判定会在加载窗口期把合法选值误清掉。
 */
export function isModelHiddenViaGateway(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    if (!decoded) return false;
    const channel = config.channels.find((item) => item.id === decoded.channelId);
    if (!channel) return false;
    if (decoded.channelId === GATEWAY_CHANNEL_ID) return !channel.models.some((model) => model.name === decoded.model);
    return isDirectEntryHidden(config.hiddenDirect, channel.baseUrl, decoded.model);
}

/** 内置网关条目键里的分隔符（`providerId::模型名`）。与渠道-模型分隔符同形，但用途不同。 */
const GATEWAY_ENTRY_SEPARATOR = "::";
/** 「该渠道的全部模型」通配键的模型名部分。 */
export const GATEWAY_ALL_MODELS = "*";

/**
 * 内置网关条目的稳定键。用 `providerId`（服务端 provider id，如 `user-toapis.com`）而不是渠道名 ——
 * 渠道改名后已隐藏的模型不该悄悄复活。providerId 缺失（老服务端）时退回「模型名（渠道名）」。
 */
export function gatewayEntryKey(entry: { providerId?: string; sourceChannel?: string; model: string }) {
    const base = baseModelName(entry.model);
    const providerId = String(entry.providerId || "").trim();
    if (providerId) return `${providerId}${GATEWAY_ENTRY_SEPARATOR}${base}`;
    const channel = String(entry.sourceChannel || "").trim();
    return channel ? `${base}（${channel}）` : base;
}

/** 「隐藏该渠道全部模型」的键。 */
export function gatewayChannelKey(providerId: string) {
    return `${String(providerId || "").trim()}${GATEWAY_ENTRY_SEPARATOR}${GATEWAY_ALL_MODELS}`;
}

/**
 * 该网关条目是否被隐藏。三种键形态都认：
 *   1. `providerId::模型名` —— 现在写入的形态，精确到「哪个渠道的哪条」；
 *   2. `providerId::*`     —— 整渠道隐藏；
 *   3. 纯模型名 / `模型名（渠道名）` —— 修复前存进去的老数据。
 *      纯模型名的语义是「该模型名的**所有**条目都隐藏」（等于修复前的意图），
 *      用户重新勾选一次即迁移为形态 1。
 */
export function isGatewayEntryHidden(hidden: string[] | undefined, entry: { providerId?: string; sourceChannel?: string; model: string }) {
    const list = hidden || [];
    if (!list.length) return false;
    const base = baseModelName(entry.model);
    const providerId = String(entry.providerId || "").trim();
    const channel = String(entry.sourceChannel || "").trim();
    for (const item of list) {
        const raw = String(item || "").trim();
        if (!raw) continue;
        const sep = raw.indexOf(GATEWAY_ENTRY_SEPARATOR);
        if (sep > 0) {
            const keyProvider = raw.slice(0, sep);
            const keyModel = raw.slice(sep + GATEWAY_ENTRY_SEPARATOR.length);
            if (providerId && keyProvider === providerId && (keyModel === GATEWAY_ALL_MODELS || keyModel === base)) return true;
            continue;
        }
        const paren = raw.lastIndexOf("（");
        if (paren > 0 && raw.endsWith("）")) {
            if (channel && raw === `${base}（${channel}）`) return true;
            continue;
        }
        if (raw === base) return true;
    }
    return false;
}

export function modelOptionLabel(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    if (!decoded) return value;
    const channel = config.channels.find((item) => item.id === decoded.channelId);
    if (!channel) return baseModelName(decoded.model);
    const model = channel.models.find((item) => item.name === decoded.model);
    // 自定义显示名优先（2026-11-14 用户定稿：我配什么就显示什么，零渠道后缀）。
    //   · 内置网关条目：syncGatewayChannel 已写入零后缀 label；
    //   · 直连渠道条目（admin 水合出来的 SR/agnes 等）：有自定义 label 显示 label，
    //     未单独改名时回退裸上游模型名 —— **绝不再拼「（SR）」渠道后缀**，
    //     确保管理员与普通用户下拉逐字一致，且不会覆盖用户配置名。
    // ⚠️ 只改显示：路由值仍是 `channelId::name`，name 一个字不动。
    if (model?.label) return model.label;
    return baseModelName(decoded.model);
}

/** 规范化模型去重键：先剥渠道后缀（`（SR）`），再剥厂商前缀（`openai/` 等），小写归一。 */
export function canonicalModelKey(option: string) {
    const noChannel = baseModelName(modelOptionName(option));
    const raw = String(noChannel || "").trim();
    const withoutVendor = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
    return withoutVendor.toLowerCase();
}

export function dedupeOptionsByLabel(config: AiConfig, options: string[]): string[] {
    const keep = new Map<string, string>();
    for (const option of options) {
        // 个人渠道与原生 Gemini 协议条目各自独立去重，避免被同名 OpenAI 兼容渠道吞掉。
        const key = isPersonalGatewayModel(config, option)
            ? `personal::${option}`
            : isGeminiProtocolModel(config, option)
              ? `gemini::${canonicalModelKey(option)}`
              : canonicalModelKey(option);
        const current = keep.get(key);
        if (!current) {
            keep.set(key, option);
            continue;
        }
        // 已有一条同模型：只有「新的不是 gatewayOnly、旧的却是」才换掉（非 gatewayOnly 优先）。
        if (!isGatewayOnlyModel(config, option) && isGatewayOnlyModel(config, current)) keep.set(key, option);
    }
    const kept = new Set(keep.values());
    return options.filter((option) => kept.has(option));
}

export function modelOptionsFromChannels(channels: ModelChannel[]) {
    return uniqueModelOptions(channels.flatMap((channel) => channel.models.map((model) => encodeChannelModel(channel.id, model.name))));
}

export function normalizeModelOptionValue(value: string | undefined, channels: ModelChannel[]) {
    const model = (value || "").trim();
    if (!model) return "";
    const decoded = decodeChannelModel(model);
    if (decoded) {
        const channel = channels.find((item) => item.id === decoded.channelId);
        return channel && channel.models.some((item) => item.name === decoded.model) ? model : "";
    }
    // 兼容旧格式：内置网关的模型值带「@渠道id」或「（渠道名）」后缀（用于区分同名模型来源）。
    // 已存的旧值（@渠道id）按纯模型名也能匹配到网关里对应的新格式条目，并迁移到新写法。
    const gateway = channels.find((item) => item.id === GATEWAY_CHANNEL_ID);
    if (gateway) {
        const base = baseModelName(model);
        const hit = base !== model && gateway.models.find((item) => item.name === base);
        if (hit) return hit.name;
    }
    const channel = channels.find((item) => item.models.some((entry) => entry.name === model)) || channels[0];
    return channel && channel.models.some((item) => item.name === model) ? encodeChannelModel(channel.id, model) : model;
}

export function resolveModelChannel(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    const model = decoded?.model || value;
    const matched = decoded ? config.channels.find((channel) => channel.id === decoded.channelId) : config.channels.find((channel) => channel.models.some((item) => item.name === model));
    return matched || config.channels[0] || createModelChannel({ id: "default", name: i18n.t("config.channels.defaultName"), baseUrl: config.baseUrl, apiKey: config.apiKey, apiFormat: config.apiFormat, models: config.models.map(modelOptionName).map((name) => ({ name, capability: guessCapability(name) })) });
}

export function resolveModelRequestConfig(config: AiConfig, value: string) {
    const channel = resolveModelChannel(config, value);
    return {
        ...config,
        model: modelOptionName(value || config.model),
        baseUrl: channel.baseUrl,
        apiKey: channel.apiKey,
        apiFormat: channel.apiFormat,
        useProxy: Boolean(channel.useProxy),
    };
}

function normalizeChannels(config: AiConfig) {
    const persistedChannels = Array.isArray(config.channels) ? config.channels : [];
    const channels = persistedChannels.map((channel, index) =>
        createModelChannel({
            ...channel,
            id: channel.id || (index === 0 ? "default" : `channel-${index + 1}`),
            name: channel.name || (index === 0 ? i18n.t("config.channels.defaultName") : i18n.t("config.channels.indexedName", { index: index + 1 })),
            models: normalizeChannelModels(channel.models),
        }),
    );
    if (!channels.length) {
        channels.push(
            createModelChannel({
                id: "default",
                name: i18n.t("config.channels.defaultName"),
                baseUrl: config.baseUrl || defaultConfig.baseUrl,
                apiKey: config.apiKey || "",
                apiFormat: config.apiFormat || defaultConfig.apiFormat,
                models: normalizeChannelModels([config.model, config.imageModel, config.videoModel, config.textModel, config.audioModel].map(modelOptionName)),
            }),
        );
    }
    // Open Edition: do not auto-inject local ComfyUI placeholder channel.
    return channels.filter((channel) => channel.id !== LOCAL_COMFY_CHANNEL_ID);
}

export function defaultBaseUrlForApiFormat(apiFormat: ApiCallFormat) {
    if (apiFormat === "gemini") return GEMINI_BASE_URL;
    if (apiFormat === "ark") return ARK_BASE_URL;
    return OPENAI_BASE_URL;
}

function normalizeApiFormat(apiFormat: unknown): ApiCallFormat {
    return apiFormat === "gemini" || apiFormat === "ark" ? apiFormat : "openai";
}

function uniqueModelOptions(models: string[]) {
    return Array.from(new Set((models || []).map((model) => model.trim()).filter(Boolean)));
}

/**
 * CORS 通用解法：非同源 URL 一律改走本服务端 /api/proxy 转发（Node 侧无 CORS 概念），
 * 任何渠道/中转 baseUrl 都免配置直用；同源（3230 网关、mock、相对路径）保持原样直连。
 */
export function withCorsProxy(url: string) {
    if (!url || url.startsWith("/")) return url;
    try {
        const parsed = new URL(url, window.location.origin);
        if (parsed.origin === window.location.origin) return url;
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url;
        return `/api/proxy?url=${encodeURIComponent(parsed.toString())}`;
    } catch {
        return url;
    }
}

export function buildApiUrl(baseUrl: string, path: string) {
    const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    const apiBaseUrl = lowerBaseUrl.endsWith("/v1") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1`;
    return withCorsProxy(`${apiBaseUrl}${path}`);
}
