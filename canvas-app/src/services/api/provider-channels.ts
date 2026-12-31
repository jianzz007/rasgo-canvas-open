import type { ImageModelSpec } from "@/lib/image/image-model-spec";
import type { VideoModelSpec } from "@/lib/video/video-model-spec";
import { apiDelete, apiGet } from "@/services/api/request";
import { createModelChannel, decodeChannelModel, GATEWAY_CHANNEL_ID, LOCAL_COMFY_CHANNEL_ID, modelOptionsFromChannels, normalizeModelOptionValue, useConfigStore, type ModelCapability, type ModelChannel } from "@/stores/use-config-store";

/**
 * 服务端渠道清单（管理员可读）→ 本地 config.channels。
 *
 * 解决的痛点：渠道此前只存在各自浏览器的 localStorage 里，而 localStorage **按 origin 隔离** ——
 * 在 http://127.0.0.1:3230 配好的渠道，换到 https://xxx.trycloudflare.com 打开就是一片空白
 * （尽管两边共用同一个服务端 data/providers.json）。管理员需要「换个域名进来也能看到同一份配置」。
 *
 * 边界：只在**管理员**登录时水合（`GET /api/canvas/providers` 就是 requireAdmin），
 * 普通用户仍只从内置网关选模型；本地独有的渠道（gemini / ark 协议、相对路径、以及内置占位
 * default）原样保留，服务端认领的渠道则用服务端数据覆盖。
 */
export type ServerProvider = {
    id: string;
    name: string;
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    apiFormat: string;
    source: string;
    sort: number;
    /**
     * `label`（2026-11-14）：管理员在「内置网关模型」里给模型起的**自定义显示名**。
     * 服务端 `/api/canvas/providers` 的 `toPublic` 是整条 models 原样透传，所以这里一直有它；
     * 但前端水合成直连渠道时只搬了 name，于是管理员自己下拉里看到的永远是上游原名 ——
     * 「改完名看不到效果」的真正原因（测试审查员实测：下拉是 `gpt-image-2（SR）` 而非「GPT 图像 2（SR）」）。
     */
    models: Array<{ name: string; caps: string[]; label?: string; rank?: number; videoSpec?: VideoModelSpec; imageSpec?: ImageModelSpec }>;
};

export async function fetchServerProviders() {
    const data = await apiGet<{ providers: ServerProvider[] }>("/api/canvas/providers");
    return Array.isArray(data.providers) ? data.providers : [];
}

/** 与 server/engineCatalog.js 的 normalizeBaseUrl 同口径：忽略大小写、尾部斜杠与 /v1。 */
export function normalizeBaseUrl(value: string) {
    return String(value || "").trim().toLowerCase().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * 上游是不是「只有服务端本机能访问」的回环地址（127.0.0.1 / localhost / 0.0.0.0 / ::1）。
 * 这类 provider（如本机 Flow gflow `http://127.0.0.1:8010/v1`）**绝不能水合成浏览器直连渠道**：
 *   · 外网用户的浏览器访问不到服务器的回环地址；
 *   · 本机管理员浏览器一旦直连它，请求就**绕过 3230**，既不计 usage_events 也不受服务端限额闸约束
 *     （2026-12-11 生产实测：banana-3 直连 8010 出图成功却无任何 usage 行）。
 * 只保留它的**内置网关条目**（baseUrl=/api），由服务端出站 → 记账 + 过闸，外网也才可达。
 */
export function isServerLocalBaseUrl(value: string) {
    let host = "";
    try {
        host = new URL(String(value || "").trim()).hostname.toLowerCase();
    } catch {
        return false;
    }
    return host === "127.0.0.1" || host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "[::1]";
}

export type ProviderDeleteResult = {
    /** false = 服务端本来就没有这条（幂等，不算失败）。 */
    removed: boolean;
    providerId: string;
    name: string;
};

/**
 * 从服务端 data/providers.json 删掉这条渠道（按 baseUrl 匹配，与这里的水合同一口径）。
 *
 * 必须走服务端：界面「渠道」列表里的条目是水合进来的服务端 provider，只删本机 config 那份的话，
 * 下次登录 `hydrateChannelsFromServer()` 会照原样把它灌回来（表现就是「删了刷新又出现」）。
 */
export async function deleteServerProvider(baseUrl: string, providerId?: string): Promise<ProviderDeleteResult> {
    const params = new URLSearchParams();
    if (baseUrl.trim()) params.set("baseUrl", baseUrl.trim());
    if (providerId?.trim()) params.set("providerId", providerId.trim());
    return apiDelete<ProviderDeleteResult>(`/api/canvas/providers?${params.toString()}`);
}

/** 服务端 caps（image/video/audio/llm）→ 前端能力枚举；llm 对应 text。 */
function capabilityFromCaps(caps: string[] | undefined): ModelCapability {
    if (caps?.includes("image")) return "image";
    if (caps?.includes("video")) return "video";
    if (caps?.includes("audio")) return "audio";
    return "text";
}

function toModelChannel(provider: ServerProvider, existing?: ModelChannel): ModelChannel {
    return createModelChannel({
        // 沿用已有渠道的 id：本地渠道 id 是随机 nanoid，而 config 里已存的默认模型值
        // 形如「<nanoid>::模型名」，换 id 会让它们全部失效。隧道侧没有本地渠道，
        // 直接用 provider.id（与服务端路由用的 id 一致，便于排查）。
        id: existing?.id || provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        apiFormat: provider.apiFormat === "gemini" || provider.apiFormat === "ark" ? provider.apiFormat : "openai",
        // label 必须一起搬（2026-11-14）：直连渠道条目不读 label 的话，管理员改完显示名
        // 在自己下拉里看不到变化（直连条目在去重时胜出，gateway 条目的 label 被丢弃）。
        // ⚠️ 只影响**显示**：路由值仍是 `channelId::name`，name 一个字不动。
        models: provider.models.map((model) => ({
            name: model.name,
            capability: capabilityFromCaps(model.caps),
            ...(String(model.label || "").trim() ? { label: String(model.label).trim() } : {}),
            ...(typeof model.rank === "number" ? { rank: model.rank } : {}),
            ...(model.videoSpec ? { videoSpec: model.videoSpec } : {}),
            ...(model.imageSpec ? { imageSpec: model.imageSpec } : {}),
        })),
    });
}

/** 本地独有、服务端不管的渠道：内置占位、网关、以及 ark/相对路径的自定义渠道（openai/gemini 均已由服务端同步接管）。 */
function isLocalOnlyChannel(channel: ModelChannel) {
    if (channel.id === GATEWAY_CHANNEL_ID || channel.id === "default") return true;
    if (channel.apiFormat !== "openai" && channel.apiFormat !== "gemini") return true;
    return !/^https?:\/\//i.test(channel.baseUrl.trim());
}

/** 把已保存的旧直连模型值迁移到对应的内置网关条目（如 user-api.vendorA.com::gpt-image-2.6-4k → gateway::gpt-image-2.6-4k（ikun-gpt））。 */
export function migrateDirectModelToGateway(value: string | undefined, channels: ModelChannel[]): string {
    const raw = (value || "").trim();
    if (!raw) return "";
    const decoded = decodeChannelModel(raw);
    if (!decoded || decoded.channelId === GATEWAY_CHANNEL_ID || decoded.channelId === LOCAL_COMFY_CHANNEL_ID) return raw;
    const gateway = channels.find((item) => item.id === GATEWAY_CHANNEL_ID);
    if (!gateway) return raw;
    const bare = decoded.model.trim();
    const baseChannelId = decoded.channelId.replace(/#\d+$/, "");
    const byProvider = gateway.models.find(
        (m) => m.providerId === baseChannelId && m.name.replace(/（[^（）]*）$/, "").trim() === bare,
    );
    if (byProvider) return `${GATEWAY_CHANNEL_ID}::${byProvider.name}`;
    const directChannel = channels.find((item) => item.id === decoded.channelId);
    if (directChannel) {
        const byChannelName = gateway.models.find(
            (m) => m.sourceChannel === directChannel.name && m.name.replace(/（[^（）]*）$/, "").trim() === bare,
        );
        if (byChannelName) return `${GATEWAY_CHANNEL_ID}::${byChannelName.name}`;
    }
    return raw;
}

export async function hydrateChannelsFromServer() {
    let providers: ServerProvider[];
    try {
        providers = await fetchServerProviders();
    } catch {
        // 未登录 / 非管理员 / 老服务端（无此路由）：静默放弃，本地配置照常可用。
        return;
    }
    const usable = providers.filter((provider) => provider.enabled !== false && provider.models.length > 0 && !isServerLocalBaseUrl(provider.baseUrl));
    // 服务端**显式停用**的渠道：必须从本地配置里删掉，不能当成「本地独有」保留。
    // 场景：内置 Mock（测试用）在 providers.json 里被置 enabled=false（不上线给用户看），
    // 但管理员浏览器里可能还留着上一轮水合进来的那份 —— 只按「服务端有没有」判断的话，
    // 它会因为不在 usable 里而被当成本地渠道留下来，界面上照旧显示。
    const disabledBaseUrls = new Set(
        providers.filter((provider) => provider.enabled === false).map((provider) => normalizeBaseUrl(provider.baseUrl)).filter(Boolean),
    );
    // 回环（server-only）上游：不建浏览器直连渠道，只走内置网关（baseUrl=/api）。旧的水合直连孪生也要清掉。
    const serverLocalBaseUrls = new Set(
        providers.filter((provider) => isServerLocalBaseUrl(provider.baseUrl)).map((provider) => normalizeBaseUrl(provider.baseUrl)).filter(Boolean),
    );

    useConfigStore.setState((state) => {
        const serverBaseUrls = new Set(usable.map((provider) => normalizeBaseUrl(provider.baseUrl)));
        const serverProviderIds = new Set(providers.map((provider) => provider.id));
        // 服务端没有的渠道**保留**：仅限本机新建、还没填 key 因而没同步上去的渠道（id 为随机 nanoid）。
        // 已经对应服务端 providerId 的旧址副本（如编辑过 Base URL 后留下的 `providerId#2` 幽灵渠道）
        // 必须淘汰，否则它会绕过 hiddenDirect，把后台已关掉的模型重新顶回下拉。
        const kept = state.config.channels.filter((channel) => {
            if (isLocalOnlyChannel(channel)) return true;
            const baseUrl = normalizeBaseUrl(channel.baseUrl);
            if (baseUrl && disabledBaseUrls.has(baseUrl)) return false; // 服务端已停用 → 移除
            // 回环上游：只走网关，浏览器直连渠道一律不保留（清掉旧的直连孪生，杜绝绕过服务端）
            if (baseUrl && serverLocalBaseUrls.has(baseUrl)) return false;
            const baseChannelId = channel.id.replace(/#\d+$/, "");
            if (serverProviderIds.has(channel.id) || serverProviderIds.has(baseChannelId)) return false;
            return !serverBaseUrls.has(baseUrl);
        });
        // 匹配已有本地渠道时优先按 provider.id 精准认领（支持同一 baseUrl 多条分组渠道不互相串台），
        // 且每个本地条目至多被认领一次；未命中 id 时才按唯一 baseUrl 回退。
        const byId = new Map(state.config.channels.map((channel) => [channel.id, channel]));
        const claimedIds = new Set<string>();
        const serverBaseCounts = new Map<string, number>();
        for (const provider of usable) {
            const key = normalizeBaseUrl(provider.baseUrl);
            serverBaseCounts.set(key, (serverBaseCounts.get(key) || 0) + 1);
        }
        const byBaseUrl = new Map(state.config.channels.map((channel) => [normalizeBaseUrl(channel.baseUrl), channel]));
        const serverInfo = usable.map((provider) => {
            const byIdMatch = byId.get(provider.id);
            let existing = byIdMatch && !claimedIds.has(byIdMatch.id) ? byIdMatch : undefined;
            if (!existing && (serverBaseCounts.get(normalizeBaseUrl(provider.baseUrl)) || 0) === 1) {
                const candidate = byBaseUrl.get(normalizeBaseUrl(provider.baseUrl));
                if (candidate && !claimedIds.has(candidate.id)) existing = candidate;
            }
            if (existing) claimedIds.add(existing.id);
            // priority：渠道 id 与服务端 provider id 一致的最该保留原 id（模型默认值按它存），
            // 其次才是「按 baseUrl 对上了」的，最后是服务端新冒出来的（如改地址后残留的旧 provider）。
            const priority = !existing ? 0 : existing.id === provider.id ? 2 : 1;
            return { channel: toModelChannel(provider, existing), priority };
        });
        // 渠道 id 必须唯一（2026-11-23 用户报障「删渠道点删除没反应」）：
        // 编辑渠道改过 Base URL 时，旧 provider 会以「新渠道」姿态重新水合，而它的 id
        // 恰好等于被编辑那条的 id —— 两条同 id 的渠道在列表里会让编辑/删除都认错行。
        // 按 priority 先把「原主」的 id 占住，撞车的（含两条都按 baseUrl 匹配上的情形）再加 #N 后缀。
        const usedIds = new Set<string>();
        const assignedIds = new Map<{ channel: ModelChannel; priority: number }, string>();
        for (const item of [...serverInfo].sort((a, b) => b.priority - a.priority)) {
            let id = item.channel.id;
            if (usedIds.has(id)) {
                let seq = 2;
                id = `${item.channel.id}#${seq}`;
                while (usedIds.has(id)) {
                    seq += 1;
                    id = `${item.channel.id}#${seq}`;
                }
            }
            usedIds.add(id);
            assignedIds.set(item, id);
        }
        const uniqueId = (channel: ModelChannel) => {
            if (!usedIds.has(channel.id)) {
                usedIds.add(channel.id);
                return channel;
            }
            let seq = 2;
            let id = `${channel.id}#${seq}`;
            while (usedIds.has(id)) {
                seq += 1;
                id = `${channel.id}#${seq}`;
            }
            usedIds.add(id);
            return { ...channel, id };
        };
        const fromServer = serverInfo.map((item) => {
            const id = assignedIds.get(item) || item.channel.id;
            return id === item.channel.id ? item.channel : { ...item.channel, id };
        });
        const channels = [...fromServer, ...kept.map(uniqueId)];
        const config = { ...state.config, channels, models: modelOptionsFromChannels(channels) };
        // 渠道集合变了，已选默认模型要按新渠道表复核，并把旧直连值自动迁到内置网关条目（统一走 /api 记录可用度/统计/扣费）。
        for (const key of ["model", "imageModel", "videoModel", "textModel", "audioModel"] as const) {
            const normalized = normalizeModelOptionValue(config[key], channels);
            config[key] = migrateDirectModelToGateway(normalized, channels);
        }
        return { config };
    });
}
