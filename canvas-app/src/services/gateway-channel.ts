import type { PublicSettings } from "@/services/api/settings";
import { baseModelName, canvasModelsByCapability, createModelChannel, decodeChannelModel, encodeChannelModel, GATEWAY_CHANNEL_ID, guessCapability, isDirectEntryHidden, isGatewayEntryHidden, LOCAL_COMFY_CHANNEL_ID, localComfyChannel, modelOptionsFromChannels, normalizeBaseUrl, normalizeModelOptionValue, resolveModelChannel, useConfigStore, type AiConfig, type ModelCapability, type ModelChannel } from "@/stores/use-config-store";
import { collectHiddenDirect } from "@/services/gateway-hidden";

// GATEWAY_CHANNEL_ID 统一定义在 use-config-store（gateway-channel 与 store 都要用，
// 避免双份字面量漂移）；此处不再重复导出。

/** 该模型是否走内置网关（即请求经由本站后端转发，而非用户自配渠道直连）。 */
export function isGatewayModel(config: AiConfig, model: string) {
    return resolveModelChannel(config, model).id === GATEWAY_CHANNEL_ID;
}

/** 服务端 caps（llm/image/video/audio）→ 前端能力枚举；服务端的文本能力叫 llm。 */
function capabilityFromCaps(caps: string[] | undefined): ModelCapability {
    if (caps?.includes("image")) return "image";
    if (caps?.includes("video")) return "video";
    if (caps?.includes("audio")) return "audio";
    return "text";
}

/**
 * 后端 /api/v1 本身就是 OpenAI 兼容网关，登录后把它作为内置渠道注入渠道列表，
 * 图像/视频/文本/音频调用即自动经由后端转发，无需改动各 api 模块。
 * 独立版以 cookie 会话鉴权（token 恒为空），Bearer 值仅作占位，服务端以 cookie 验权。
 *
 * 注意：本函数会按服务端下发的全量模型重建 gateway 渠道，因此必须尊重
 * config.hiddenGatewayModels（用户在配置页删掉的模型），否则删除会被同步冲刷掉。
 */
export function syncGatewayChannel(token: string, settings: PublicSettings | null) {
    // settings 还没拉到时必须按兵不动：按「无模型」重建会把已有的网关渠道整个拆掉，
    // 而 pickModel 又会顺势把 imageModel/videoModel 清空 —— 等 settings 到位重建后，
    // 空值兜底落到的服务端 default*Model 是「第一个可用模型」，不是团队默认
    //（2026-10-29 用户报障：新建节点下拉显示的是第一个模型，勾选的默认被每次加载冲掉）。
    // 渠道表维持 localStorage 里的现状（本来就带上一轮建好的网关渠道），等真 settings 到位再重建。
    if (!settings) return;
    useConfigStore.setState((state) => {
        const rest = state.config.channels.filter((channel) => channel.id !== GATEWAY_CHANNEL_ID);
        const hidden = state.config.hiddenGatewayModels || [];
        // 优先用「模型 × 渠道」条目：同名模型来自不同渠道时各显示一条，值即展示文本
        // 「模型名（渠道名）」，例：gpt-image-2.5-sunburst（openaiCompat）与 gpt-image-2.5-sunburst（toapis）。
        // 服务端会解析括号里的渠道名把请求精确路由过去（其余渠道仍作故障转移）。
        // 老服务端不下发该字段时退回按模型名去重渲染，行为与之前完全一致。
        //
        // 屏蔽按**条目**判定（`providerId::模型名`），不是按模型名 —— 同名模型分属多个渠道时，
        // 屏蔽按**条目**判定（`providerId::模型名`），不是按模型名 —— 同名模型分属多个渠道时，
        // 按名屏蔽既删不掉（别家还有同名条目）又会误伤（把别家的同名条目一起藏了）。
        const allEntries = settings?.modelChannel.availableModelEntries || [];
        // 全量条目（含隐藏项，供下方 hiddenDirect 判断 admin 直连孪生；老服务端无此字段则退化）。
        const allEntriesAll = settings?.modelChannel.allModelEntries || allEntries;
        const entries = allEntries.filter((entry) => !entry.hidden && !isGatewayEntryHidden(hidden, { providerId: entry.providerId, sourceChannel: entry.channel, model: entry.name }));
        // 「只能走网关」的来源渠道清单必须从**全量**条目收集，且不受屏蔽影响 ——
        // 见 AiConfig.gatewayOnlyChannels 的注释（隐藏某渠道的网关条目后，它的直连条目会冒出来）。
        // 键改走 entry.ref（2026-11-14 脱敏拍板②）：非 admin 条目的 channel 显示名是「线路 N」，
        // 不能再当集合键——isGatewayOnlyModel 拿它比对直连渠道名会全部落空，被隐藏的直连条目复活。
        // ref：admin=渠道真名（与直连渠道名同源，可比）；非 admin=aliasId（该用户本就没有水合
        // 直连渠道，集合为空也无副作用）；老服务端无 ref 退回 channel（行为与改动前一致）。
        const entryRefOf = (entry: { ref?: string; channel: string }) => (entry.ref ? entry.ref : entry.channel);
        const gatewayOnlyChannels = Array.from(new Set(allEntriesAll.filter((entry) => entry.gatewayOnly).map((entry) => entryRefOf(entry))));
        // 被隐藏的渠道/模型 → 本机直连渠道里该剔除什么（否则「隐藏了 bai」只藏住经网关那条，
        // 直连 api.b.ai 那条照样在画布下拉里出现）。用 baseUrl 对应，与渠道水合同一口径。
        const hiddenDirect = collectHiddenDirect(
            allEntriesAll.map((entry) => ({ name: entry.name, channel: entry.channel, providerId: entry.providerId, baseUrl: entry.baseUrl })),
            hidden,
        );
        // 并入服务端标记的团队级隐藏（entry.hidden）：让 admin 的「直连孪生」条目也一并剔除，
        // 否则网关那条没了、本机直连那条仍在（历史踩过的「隐藏了还能看到」）。baseUrl 仅 admin 下发。
        for (const entry of allEntriesAll) {
            if (!entry.hidden || !entry.baseUrl) continue;
            const baseUrl = normalizeBaseUrl(entry.baseUrl);
            if (!baseUrl) continue;
            const model = baseModelName(entry.name);
            if (!hiddenDirect.entries.some((it) => it.baseUrl === baseUrl && it.model === model)) {
                hiddenDirect.entries.push({ baseUrl, model });
            }
        }
        const models = entries.length
            ? entries.map((entry) => {
                  // ⚠️ name 是**发给服务端的路由值**，必须是「模型名（渠道名）」这种服务端能解析的形式
                  // （服务端按括号里的渠道名精确路由）。展示用的「内置网关 · 」前缀只能放在 label 里，
                  // 否则服务端解析不出渠道、退回按 sort 排序，请求会静默落到别的渠道（踩过一次：
                  // 值写成「模型名（内置网关 · toapis）」时，实际是 openaiCompat 在出图）。
                  // 脱敏（2026-11-14 拍板①）：括号段改走 ref —— 非 admin=aliasId（服务端 providerByRef
                  // 按真名→id→aliasId 解析，路由不坏），admin/个人渠道/老服务端=渠道真名。
                  // 显示文本（2026-11-14 用户最终定稿）：
                  //   · **只显示用户在后台配的自定义名，不加任何后缀** —— 「（线路 N）」「（内置网关）」
                  //     「（SR）」全部不显示。用户原话：「本地和内置网关都不需要，显示的名字都是按我
                  //     修改的名字，不要给我加后缀没用」。
                  //   · 没配名字的回退上游模型名（个人渠道同理，那是用户自己配的名字）。
                  //   · 服务端为区分同名模型加的「（线路 N）」尾巴也在显示层剥掉（路由值不动）。
                  // 规格变更史：①「模型原名（渠道真名）」→ ②「自定义名（渠道真名）」→
                  //   ③「自定义名 + 重名补上游名/线路号」→ ④「自定义名 + （内置网关）标记」→
                  //   ⑤（当前）「自定义名」，**零后缀**。
                  // ⚠️ 路由值 name 一个字都不动：永远是「模型名（ref）」，显示名只在 label 上变。
                  const ref = entryRefOf(entry);
                  const name = `${entry.name}（${ref}）`;
                  const rawPrimary = entry.personal ? entry.name : (String(entry.label || "").trim() || entry.name);
                  // 剥掉服务端加的同名消歧尾巴「（线路 N）」——只影响显示。
                  const label = rawPrimary.replace(/（线路 \d+）$/, "").trim() || entry.name;
                  return { name, label, capability: capabilityFromCaps(entry.caps), sourceChannel: entry.channel, providerId: entry.providerId, ...(entry.protocol ? { protocol: entry.protocol } : {}), ...(entry.videoAdapter ? { videoAdapter: entry.videoAdapter } : {}), ...(entry.gatewayOnly ? { gatewayOnly: true } : {}), ...(entry.personal ? { personal: true } : {}), ...(typeof entry.rank === "number" ? { rank: entry.rank } : {}), ...(entry.videoSpec ? { videoSpec: entry.videoSpec } : {}), ...(entry.imageSpec ? { imageSpec: entry.imageSpec } : {}) };
              })
            : (settings?.modelChannel.availableModels || []).filter((name) => !hidden.includes(name)).map((name) => ({ name, capability: guessCapability(name) }));
        const gateway =
            models.length > 0
                ? createModelChannel({
                      id: GATEWAY_CHANNEL_ID,
                      name: "内置网关",
                      baseUrl: "/api",
                      apiKey: token || "gateway",
                      apiFormat: "openai",
                      models,
                  })
                : null;
        // ⚠️ 直连渠道（admin 水合的那些）也要把隐藏模型**物理剔除**：否则某些取值路径
        // （如 selectableModelsByCapability 直接列 channel.models、或持久化旧渠道残留）会绕过
        // hiddenDirect，把隐藏模型漏到画布/生图下拉（admin 实测「漏在最下面」）。这里从源头删掉，
        // 任何下拉取值都看不到；渠道编辑器另有 allModelEntries（含 hidden）可重新显示。
        // 直连渠道挂全局名次（2026-12-17 修）：之前只有网关条目（:99）与本地渠道（localChannelRanked）挂了 rank，
        // admin 水合的直连渠道模型一直无 rank，画布/生图下拉排序对它们失效。按服务端条目回挂：
        // ① 渠道 id（去掉 #N 去重后缀）= entry.providerId；② 对不上时按 baseUrl（仅 admin 条目带；直连渠道沿用旧 nanoid id 时靠它）。
        // 模型名 = entry.name；没命中或条目无 rank 保持原样、不凭空造；挂法与本地渠道同口径 { ...model, rank }。隐藏过滤原样在前。
        const rankedEntries = allEntriesAll.filter((entry) => typeof entry.rank === "number");
        const directRankOf = (channel: ModelChannel, modelName: string): number | undefined => {
            const baseId = channel.id.replace(/#\d+$/, "");
            const byId = rankedEntries.find((entry) => entry.name === modelName && (entry.providerId === channel.id || entry.providerId === baseId));
            if (byId) return byId.rank;
            const channelBaseUrl = normalizeBaseUrl(channel.baseUrl);
            if (!channelBaseUrl) return undefined;
            const byBaseUrl = rankedEntries.find((entry) => entry.name === modelName && Boolean(entry.baseUrl) && normalizeBaseUrl(entry.baseUrl || "") === channelBaseUrl);
            return byBaseUrl?.rank;
        };
        const restFiltered: ModelChannel[] = rest.map((channel) => ({
            ...channel,
            models: (channel.models || [])
                .filter((model) => !isDirectEntryHidden(hiddenDirect, channel.baseUrl, model.name))
                .map((model) => {
                    if (channel.id === LOCAL_COMFY_CHANNEL_ID) return model;
                    const rank = directRankOf(channel, model.name);
                    return typeof rank === "number" ? { ...model, rank } : model;
                }),
        }));
        const channels: ModelChannel[] = gateway ? [gateway, ...restFiltered] : restFiltered;
        const deniedLocalModels = Array.isArray(settings?.modelChannel.deniedLocalModels)
            ? settings.modelChannel.deniedLocalModels.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            : [];
        const deniedLocalSet = new Set(deniedLocalModels);
        // 本地模型自定义名（2026-12-16）：服务端下发 [模型名] → 自定义名；据此重建本地渠道并把
        // 本地模型 rank 挂上（settings.modelChannel.localModelRanks，键 local-comfyui::模型名）。
        const localModelLabels = settings?.modelChannel.localModelLabels || {};
        const localModelRanks = settings?.modelChannel.localModelRanks || {};
        // Open Edition: keep only channels explicitly added by the user (no auto-injected local ComfyUI).
        const channelsWithLocal = channels.filter((channel) => channel.id !== LOCAL_COMFY_CHANNEL_ID);
        const config = {
            ...state.config,
            channels: channelsWithLocal,
            models: modelOptionsFromChannels(channelsWithLocal),
            gatewayOnlyChannels,
            hiddenDirect,
            deniedLocalModels,
            localModelLabels,
            imageModel: pickModel(state.config.imageModel, channels, gateway, settings?.modelChannel.defaultImageModel),
            videoModel: pickModel(state.config.videoModel, channels, gateway, settings?.modelChannel.defaultVideoModel),
            textModel: pickModel(state.config.textModel, channels, gateway, settings?.modelChannel.defaultTextModel),
            model: pickModel(state.config.model, channels, gateway, settings?.modelChannel.defaultModel),
        };
        // 被隐藏的渠道/模型可能正是当前选中的默认模型：它已从渠道表里消失，而 Select 找不到
        // 匹配项时会回落到第一项显示 —— 界面上看着换了模型，store 里其实还是旧值（用户以为生效了）。
        // 所以这里按新渠道表复核一遍，失效的换成该能力下第一个可用项（没有就清空）。
        //
        // ⚠️ 判据必须是「该值在 channels 里还解析得到」（normalizeModelOptionValue），**不能**拿
        // canvasModelsByCapability 去 includes —— 那是**下拉**列表，会按纯模型名把网关条目与
        // 同名直连条目去重，于是 `gateway::gpt-image-2.5（openaiCompat）` 这种合法默认值会被误判成失效。
        for (const key of DEFAULT_MODEL_KEYS) {
            const value = config[key];
            if (!value) continue;
            const decoded = decodeChannelModel(value);
            const isDeniedLocal = Boolean(
                decoded && decoded.channelId === LOCAL_COMFY_CHANNEL_ID && deniedLocalSet.has(decoded.model),
            );
            if (!isDeniedLocal && normalizeModelOptionValue(value, channels)) continue;
            config[key] = canvasModelsByCapability(config, CAPABILITY_BY_MODEL_KEY[key])[0] || "";
        }
        if (config.audioModel) {
            const decodedAudio = decodeChannelModel(config.audioModel);
            const isDeniedLocalAudio = Boolean(
                decodedAudio && decodedAudio.channelId === LOCAL_COMFY_CHANNEL_ID && deniedLocalSet.has(decodedAudio.model),
            );
            if (isDeniedLocalAudio || !normalizeModelOptionValue(config.audioModel, channels)) {
                config.audioModel = canvasModelsByCapability(config, "audio")[0] || "";
            }
        }
        return { config };
    });
}

/** 默认模型字段 → 能力（复核「这个值还在不在可选列表里」时用）。 */
const CAPABILITY_BY_MODEL_KEY = {
    imageModel: "image",
    videoModel: "video",
    textModel: "text",
    audioModel: "audio",
} as const;
const DEFAULT_MODEL_KEYS = Object.keys(CAPABILITY_BY_MODEL_KEY) as Array<keyof typeof CAPABILITY_BY_MODEL_KEY>;

/**
 * 保留用户已配置好的渠道选择；选择失效、或仍指向没填 apiKey 的渠道时，
 * 回落到后台配置的默认模型，避免登录后仍指向不可用的自带渠道。
 */function pickModel(current: string, channels: ModelChannel[], gateway: ModelChannel | null, fallback: string | undefined) {
    const normalized = normalizeModelOptionValue(current, channels);
    const decoded = normalized ? decodeChannelModel(normalized) : null;
    const usable = decoded ? channels.find((channel) => channel.id === decoded.channelId)?.apiKey.trim() : "";
    if (normalized && usable) return normalized;
    const name = (fallback || "").trim();
    if (!gateway || !name) return normalized;
    // 默认模型是纯模型名，而内置网关的模型值带「@渠道id」后缀，这里按纯名比对。
    const hit = gateway.models.find((model) => baseModelName(model.name) === name);
    return hit ? encodeChannelModel(gateway.id, hit.name) : normalized;
}
