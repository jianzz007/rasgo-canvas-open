/**
 * 模型可见性判据（2026-11-13）：按账号 features 决定哪些模型/渠道**根本不该出现**。
 *
 * 与「请求时 403」的区别：403 是「点了才报错」，这里是从列表里彻底消失 ——
 * 用户看不到本地模型，就不会去点、也不会疑惑为什么有入口却用不了。
 * 服务端另有同口径过滤（aiGateway 下发模型目录时按 features 剔），两层都要，防前端绕过。
 *
 * 单独成模块的理由与 image-routing 一致：`use-config-store.ts` 顶层拉 zustand/i18n，
 * node 下跑不了用例；把纯函数放这里就能直接测。
 */

export type FeatureFlags = {
    localEngine?: boolean;
    audioGen?: boolean;
    cloudEngine?: boolean;
    ownChannel?: boolean;
    canRecharge?: boolean;
};

/** 本地引擎的渠道标识。本地模型经这些渠道进入下拉，关掉 localEngine 就整体不可见。 */
export const LOCAL_CHANNEL_IDS = ["local-comfyui"];

/**
 * 本地引擎渠道的内部模型名前缀。有些场景（如 MCP 传 `local-comfyui::qwen-image-2.1`）
 * 模型值自带渠道前缀，光看 channelId 会漏，所以名字也判一道。
 */
export const LOCAL_MODEL_PREFIXES = ["local-comfyui::", "comfy-audio-", "comfy-tts-", "comfy-video-", "h3_video"];

/** 是否为本地音频 / 配音模型（对外版关 localEngine 时只要 audioGen 未关仍需可见）。 */
export function isLocalAudioModel(model: string | undefined): boolean {
    const value = String(model || "").toLowerCase();
    return value.includes("comfy-audio-") || value.includes("comfy-tts-");
}

/** 该模型/渠道是否属于「本地引擎」（qwen 生图 / H3 视频 / TTS 配音）。 */
export function isLocalEngineModel(model: string | undefined, channelId?: string, channelName?: string): boolean {
    if (channelId && LOCAL_CHANNEL_IDS.includes(String(channelId).toLowerCase())) return true;
    const name = String(channelName || "").toLowerCase();
    if (name.includes("本地") || name.includes("local-comfyui")) return true;
    const value = String(model || "").toLowerCase();
    return LOCAL_MODEL_PREFIXES.some((prefix) => value.startsWith(prefix) || value.includes(prefix));
}

/**
 * 该模型是否应该对当前用户**隐藏**。
 *
 * 规则：
 *   - localEngine === false → 本地生图/视频模型隐藏（qwen/H3），本地音频/配音若 audioGen !== false 仍保留；
 *   - audioGen === false → 本地音频/配音模型隐藏；
 *   - cloudEngine === false → 云端（内置网关）模型全部隐藏；
 *   - ownChannel === false → 个人自带渠道的条目隐藏（channelId 以 `user-` 开头）。
 *
 * ⚠️ `features` 为 null/undefined = 全部允许（与服务端 DEFAULT_FEATURES 同口径），
 * 不能因为「没数据」就把所有人的模型清空。
 */
export function isModelHiddenForFeatures(
    features: FeatureFlags | null | undefined,
    model: { value?: string; channelId?: string; channelName?: string; isGateway?: boolean; isPersonal?: boolean },
): boolean {
    if (!features) return false;
    const isLocalAudio = isLocalAudioModel(model.value);
    if (isLocalAudio && features.audioGen === false) return true;
    // 本地引擎（对外版关 localEngine 时仍保留未关 audioGen 的音频/配音模型）
    if (features.localEngine === false && isLocalEngineModel(model.value, model.channelId, model.channelName)) {
        if (!(isLocalAudio && features.audioGen !== false)) return true;
    }
    // 云端（内置网关）
    if (features.cloudEngine === false && (model.isGateway || model.channelId === "gateway")) return true;
    // 个人自带渠道
    if (features.ownChannel === false && (model.isPersonal || String(model.channelId || "").startsWith("user-"))) return true;
    return false;
}

/** 个人渠道是否可见（配置页「我的渠道」tab 用）。 */
export function isOwnChannelVisible(features: FeatureFlags | null | undefined): boolean {
    if (!features) return true;
    return features.ownChannel !== false;
}

/**
 * 重名消歧（B1，2026-11-13）：同一展示名出现在多个渠道时，给第 2 个及之后追加「（线路 N）」。
 *
 * 为什么需要：多个渠道可能有同一个模型（SR/vendorD/toapis 都有 gpt-image-2.5），
 * 填了同样的 label 后下拉里会出现 6 个一模一样的「GPT 图像 2.5」，用户无法区分。
 * 「线路 N」不暴露渠道真名（SR/vendorD 是商业信息），但至少让用户知道是不同线路。
 *
 * 规则：第 1 个保持原样，第 2 个起 `原label（线路 2）`、`（线路 3）`…
 * 输入顺序即「线路」编号顺序（由调用方按渠道 sort 排好）。
 */
export function disambiguateLabels<T extends { label: string }>(items: T[]): T[] {
    const seen = new Map<string, number>();
    return items.map((item) => {
        const base = String(item.label || "").trim();
        if (!base) return item;
        const count = (seen.get(base) || 0) + 1;
        seen.set(base, count);
        if (count === 1) return item;
        return { ...item, label: `${base}（线路 ${count}）` };
    });
}
