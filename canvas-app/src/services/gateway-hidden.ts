/**
 * 内置网关「隐藏条目」清单的纯函数。
 *
 * 为什么单独一个文件：这里是这套机制里唯一有判断逻辑的地方（diff、迁移、分组），
 * 必须能脱离浏览器直接跑用例 —— 上一版的 diff 就栽在「按纯模型名比对」上，
 * 而那个 bug 只要跑一次用例就能看出来。
 *
 * 背景：内置网关的模型清单是**每个「模型 × 渠道」一条**（`publicModelEntries()`），
 * 同名模型可能由多家提供（如 `gpt-image-2.5-sunburst` 同时来自 openaiCompat / toapis / duomi）。
 * 老实现把「删除意图」记成**纯模型名**，于是：
 *   - 删了 toapis 那条 → 因为 openaiCompat 还有同名模型，被判定成「没删」→ 同步后复活；
 *   - 一旦真按名屏蔽 → 别家的同名条目一起被误伤。
 * 现在按**条目键**记（`providerId::模型名`），并兼容老的纯模型名（展开成该模型的所有条目）。
 */

import { baseModelName, GATEWAY_ALL_MODELS, gatewayChannelKey, gatewayEntryKey, isDirectEntryHidden, isModelHiddenViaGateway, normalizeBaseUrl, type HiddenGatewayDirect } from "@/stores/use-config-store";

/** 服务端下发的一条「模型 × 渠道」条目（只取本模块用得到的字段）。 */
export type GatewayEntryRef = {
    /** 纯模型名，如 `gpt-image-2.5-sunburst`。 */
    name: string;
    /**
     * 服务端展示名（2026-11-14）：自定义名优先，无自定义名时为上游模型名；
     * 同名多线路时服务端已追加「（线路 N）」消歧后缀。
     * 只在**展示层**消费 —— 路由值、屏蔽清单键、分组键一律用 name/channel/providerId，
     * 绝不能用它（否则改个显示名就会让已隐藏条目复活）。
     */
    label?: string;
    /** 来源渠道名，如 `toapis`（用于展示与兜底匹配）。 */
    channel: string;
    /** 服务端 provider id，如 `user-toapis.com`（条目键的主键，渠道改名不影响）。 */
    providerId?: string;
    /** 该渠道的上游地址。用它把「网关里的隐藏」对应到「本机直连渠道」的同一条目。 */
    baseUrl?: string;
};

/**
 * 「这条**本机直连**条目该不该从下拉里去掉」的坐标 —— 见 `collectHiddenDirect`。
 * 类型与判定函数都放在 store 里（`HiddenGatewayDirect` / `isDirectEntryHidden`），
 * 因为 `canvasModelsByCapability` 也要用同一份口径，避免两处漂移。
 */

/** 条目在内置网关里的展示/路由名：`模型名（渠道名）`。 */
export function gatewayEntryDisplayName(entry: GatewayEntryRef) {
    return `${entry.name}（${entry.channel}）`;
}

/** 该条目的稳定键（与 `isGatewayEntryHidden` 的匹配口径一致）。 */
export function entryKeyOf(entry: GatewayEntryRef) {
    return gatewayEntryKey({ providerId: entry.providerId, sourceChannel: entry.channel, model: entry.name });
}

/** 该条目所属渠道的分组键。有 providerId 用它，否则退回渠道名（老服务端不下发 providerId 时）。 */
export function providerKeyOf(entry: GatewayEntryRef) {
    const providerId = String(entry.providerId || "").trim();
    return providerId || `name:${entry.channel}`;
}

/** 渠道分组键 → 服务端 provider id（拿不到时返回空串，此时只能逐条隐藏）。 */
function providerIdOfKey(providerKey: string) {
    return providerKey.startsWith("name:") ? "" : providerKey;
}

/**
 * 按来源渠道分组，供 UI 做分类 tabs。
 * 顺序按首次出现（服务端已按 sort 排好，保持稳定即可）。
 */
export function groupGatewayEntries(entries: GatewayEntryRef[]) {
    const groups: Array<{ providerKey: string; channel: string; providerId: string; entries: GatewayEntryRef[] }> = [];
    const byKey = new Map<string, (typeof groups)[number]>();
    for (const entry of entries) {
        const key = providerKeyOf(entry);
        let group = byKey.get(key);
        if (!group) {
            group = { providerKey: key, channel: entry.channel, providerId: String(entry.providerId || ""), entries: [] };
            byKey.set(key, group);
            groups.push(group);
        }
        group.entries.push(entry);
    }
    return groups;
}

/**
 * 把老格式（纯模型名 / `模型名（渠道名）`）展开成条目键，并去重。
 *
 * 纯模型名的语义是「该模型名的**所有**条目都隐藏」—— 那正是修复前的行为，
 * 展开成逐条键后行为完全一致，但用户此后可以单独把某一条加回来。
 * 认不出的字符串原样保留（宁可多留一条无害的键，也不要悄悄丢掉用户的隐藏意图）。
 */
export function expandHiddenGatewayModels(hidden: string[], entries: GatewayEntryRef[]): string[] {
    const out = new Set<string>();
    for (const raw of hidden || []) {
        const item = String(raw || "").trim();
        if (!item) continue;
        // 已经是条目键（`providerId::模型名` 或 `providerId::*`）：原样保留。
        if (item.includes("::")) {
            out.add(item);
            continue;
        }
        const paren = item.lastIndexOf("（");
        if (paren > 0 && item.endsWith("）")) {
            // `模型名（渠道名）`：找出对应条目换成键。
            const hit = entries.find((entry) => gatewayEntryDisplayName(entry) === item);
            out.add(hit ? entryKeyOf(hit) : item);
            continue;
        }
        // 纯模型名：展开成该模型的所有条目。
        const matched = entries.filter((entry) => baseModelName(entry.name) === item);
        if (!matched.length) out.add(item);
        else matched.forEach((entry) => out.add(entryKeyOf(entry)));
    }
    return [...out];
}

/**
 * 由「整渠道隐藏集合 + 单条隐藏集合」算出最终清单。
 *
 * 整渠道隐藏写通配键 `providerId::*`，并**不写**该渠道的逐条键 —— 两者并存会让
 * 「把渠道重新打开」时残留旧键，表现为「开了但还是少几个模型」。
 * 拿不到 providerId（老服务端）时退回逐条键，至少别丢掉隐藏意图。
 *
 * `carryOver` 是**认不出的旧键**（对应当前条目表里已不存在的模型，如 `mock-*`）——
 * 界面上无法表达它们，但也不能因为用户点了一次保存就把他的隐藏意图丢掉，故原样带走。
 */
export function buildHiddenGatewayModels(
    entries: GatewayEntryRef[],
    hiddenProviders: Iterable<string>,
    hiddenEntries: Iterable<string>,
    carryOver: Iterable<string> = [],
): string[] {
    const offProviders = new Set(hiddenProviders);
    const offEntries = new Set(hiddenEntries);
    const out: string[] = [];
    for (const providerKey of offProviders) {
        const providerId = providerIdOfKey(providerKey);
        if (providerId) {
            out.push(gatewayChannelKey(providerId));
            continue;
        }
        entries.filter((entry) => providerKeyOf(entry) === providerKey).forEach((entry) => out.push(entryKeyOf(entry)));
    }
    for (const entry of entries) {
        if (offProviders.has(providerKeyOf(entry))) continue;
        const key = entryKeyOf(entry);
        if (offEntries.has(key)) out.push(key);
    }
    for (const key of carryOver) out.push(String(key || "").trim());
    return [...new Set(out.filter(Boolean))];
}

/**
 * 「被隐藏的网关条目」对应到**本机直连渠道**的坐标。
 *
 * 为什么要这一步：管理员登录时 `hydrateChannelsFromServer()` 会把服务端每个 provider 水合成
 * 本机的一条**直连渠道**，于是「在内置网关里隐藏了 bai」只藏住了经网关那条路线，
 * 直连 `api.b.ai` 那条照样出现在画布下拉里 —— 用户实测报过「隐藏了 bai 还是能看到」。
 * （toapis 之所以没复发，是因为它是 `gatewayOnly` 渠道，本来就会连直连条目一起隐藏，
 * 把这个问题掩盖了；普通渠道如 bai 就会漏。）
 *
 * 用 baseUrl 对应而不是渠道名：本机直连渠道的名字可能被用户改过，同名也可能指向别处 ——
 * 只有 baseUrl 能可靠表达「这是服务端那同一个上游」。
 */
export function collectHiddenDirect(entries: GatewayEntryRef[], hidden: string[]): HiddenGatewayDirect {
    const { hiddenProviders, hiddenEntries } = readHiddenState(entries, hidden);
    const providerBaseUrls = new Set<string>();
    const single = new Map<string, { baseUrl: string; model: string }>();
    for (const entry of entries) {
        const baseUrl = normalizeBaseUrl(entry.baseUrl || "");
        if (!baseUrl) continue;
        if (hiddenProviders.has(providerKeyOf(entry))) {
            providerBaseUrls.add(baseUrl);
            continue;
        }
        if (hiddenEntries.has(entryKeyOf(entry))) {
            const model = baseModelName(entry.name);
            single.set(`${baseUrl}::${model}`, { baseUrl, model });
        }
    }
    return { providerBaseUrls: [...providerBaseUrls], entries: [...single.values()] };
}

/** 该「本机直连条目」是否因网关里的隐藏而应从下拉剔除（实现见 use-config-store，两边共用一个口径）。 */
export { isDirectEntryHidden };

/** 该模型选项值（网关条目或直连孪生条目）是否已被隐藏清单淘汰（实现见 use-config-store；agent 对话模型下拉用）。 */
export { isModelHiddenViaGateway };

/**
 * 从当前清单反解出 UI 需要的两个集合（打开配置面板时用）。
 * 与 `isGatewayEntryHidden` 同口径：条目被逐条键或所属渠道的通配键命中，都算隐藏。
 *
 * 同时返回 `carryOver`：清单里那些**对不上任何当前条目**的键（模型已下线、渠道已删、
 * 或老数据的 `mock-*`）。它们不出现在界面上，但保存时要原样带走。
 */
export function readHiddenState(entries: GatewayEntryRef[], hidden: string[]) {
    const expanded = new Set(expandHiddenGatewayModels(hidden, entries));
    const hiddenProviders = new Set<string>();
    const hiddenEntries = new Set<string>();
    const matchedKeys = new Set<string>();
    for (const entry of entries) {
        const providerKey = providerKeyOf(entry);
        const providerId = providerIdOfKey(providerKey);
        const entryKey = entryKeyOf(entry);
        if (providerId && expanded.has(gatewayChannelKey(providerId))) {
            hiddenProviders.add(providerKey);
            matchedKeys.add(gatewayChannelKey(providerId));
            // 该渠道的逐条键已被通配键覆盖，也要算「已表达」，否则会被当成孤儿键 carryOver 带走
            // （无害但会在清单里留垃圾，且下次打开界面又看不见）。
            matchedKeys.add(entryKey);
            continue;
        }
        if (expanded.has(entryKey)) {
            hiddenEntries.add(entryKey);
            matchedKeys.add(entryKey);
        }
    }
    const carryOver = [...expanded].filter((key) => !matchedKeys.has(key));
    return { hiddenProviders, hiddenEntries, carryOver };
}

