import { fetchUserData, saveUserData } from "@/services/api/user-data";
import { guessCapability, useConfigStore, type ChannelModel, type ModelChannel, type ModelCapability, type PersonalChannelRecord } from "@/stores/use-config-store";

/**
 * 个人模型渠道（2026-10-26 拍板 B 方案）：管理员/普通用户都可以给自己配「只影响本人」的渠道。
 *
 * - 存储：服务端 user_data 的 'user-channels' 域（整份快照，PUT 即全量替换），跟账号走、跨设备一致；
 * - 转发：与内置网关同轨 —— 模型条目经 /api/settings 下发（channel=渠道名、personal=true），
 *   前端选中后走 `gateway::模型名（渠道名）`，服务端解析全局找不到时落查个人渠道（先全局后个人）；
 * - 协议：仅 openai-compat（网关轨只实现了这条协议），编辑器里也锁死这一项；
 * - 限制：渠道名不得与全局渠道/本机渠道/其它个人渠道重名 —— 条目值靠「（渠道名）」路由，
 *   重名会被全局优先解析吞掉（服务端 personalEntries 也会跳过重名渠道作硬防线）。
 */

/** capability → 服务端 caps（服务端的文本能力叫 llm）。 */
function capsOf(capability: ModelCapability): string[] {
    return [capability === "text" ? "llm" : capability];
}

/** 编辑器表单形态（ModelChannel）→ 存储形态（provider 条目）。 */
export function toPersonalRecord(channel: ModelChannel): PersonalChannelRecord {
    return {
        id: channel.id,
        name: channel.name.trim(),
        base_url: channel.baseUrl.trim(),
        api_key: channel.apiKey.trim(),
        protocol: "openai-compat",
        enabled: true,
        models: channel.models.map((model) => ({ model: model.name.trim(), caps: capsOf(model.capability) })),
    };
}

/** 存储形态 → 编辑器表单形态（caps 里没有认识的文本能力时按 text 兜底）。 */
export function fromPersonalRecord(record: PersonalChannelRecord): ModelChannel {
    const capabilityOf = (caps: string[]): ModelCapability => {
        if (caps.includes("image")) return "image";
        if (caps.includes("video")) return "video";
        if (caps.includes("audio")) return "audio";
        return "text";
    };
    return {
        id: record.id,
        name: record.name,
        baseUrl: record.base_url,
        apiKey: record.api_key,
        apiFormat: "openai",
        models: (record.models || []).map((model) => ({ name: model.model, capability: capabilityOf(model.caps) })),
    };
}

export async function fetchPersonalChannels(): Promise<PersonalChannelRecord[]> {
    const snapshot = await fetchUserData<PersonalChannelRecord[]>("user-channels");
    // hasContent 语义：服务端可能存着 []（真值！）—— 它表示「确实没有个人渠道」，与 null（从没写过）同用。
    return Array.isArray(snapshot.data) ? snapshot.data : [];
}

/** 整份保存 + 更新内存态。调用方负责随后重拉 settings（个人条目经它进网关渠道/下拉）。 */
export async function savePersonalChannels(records: PersonalChannelRecord[]): Promise<void> {
    await saveUserData("user-channels", records);
    useConfigStore.getState().setPersonalChannels(records);
}

/** 登录后拉一次，供「我的渠道」Tab 展示（下拉可用性走 settings 的个人条目，不依赖这一步）。 */
export async function loadPersonalChannels(): Promise<void> {
    try {
        const records = await fetchPersonalChannels();
        useConfigStore.getState().setPersonalChannels(records);
    } catch {
        // 拉不到就当没有：不影响任何现有链路，下次打开配置页再试。
    }
}

/** 新建个人渠道的空白草稿（编辑器里限 openai，这里直接落死）。 */
export function createPersonalChannelDraft(): ModelChannel {
    return {
        id: `uc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name: "",
        baseUrl: "",
        apiKey: "",
        apiFormat: "openai",
        models: [],
    };
}

export type PersonalChannelValidationError = { field: string; message: string };

/**
 * 保存前校验。globalChannelNames 来自当前 settings 的全局条目（availableModelEntries 里
 * personal !== true 的 channel 集合）—— 普通用户拿不到 /api/canvas/providers（admin-only），
 * 用清单反推足够。
 */
export function validatePersonalChannel(
    channel: ModelChannel,
    { globalChannelNames, ownChannelNames }: { globalChannelNames: string[]; ownChannelNames: string[] },
): PersonalChannelValidationError[] {
    const errors: PersonalChannelValidationError[] = [];
    const name = channel.name.trim();
    if (!name) errors.push({ field: "name", message: "渠道名称不能为空" });
    if (!/^https?:\/\//i.test(channel.baseUrl.trim())) errors.push({ field: "baseUrl", message: "Base URL 必须以 http(s):// 开头" });
    if (!channel.apiKey.trim()) errors.push({ field: "apiKey", message: "API Key 不能为空" });
    const models = channel.models.filter((model) => model.name.trim());
    if (!models.length) errors.push({ field: "models", message: "至少添加一个模型" });
    const lower = name.toLowerCase();
    if (globalChannelNames.some((existing) => existing.trim().toLowerCase() === lower)) {
        errors.push({ field: "name", message: "与团队全局渠道重名，换一个名字（重名条目会被全局渠道接管）" });
    }
    if (ownChannelNames.some((existing) => existing.trim().toLowerCase() === lower)) {
        errors.push({ field: "name", message: "与已有个人渠道重名" });
    }
    return errors;
}

/** 给「我的渠道」列表用的展示信息（与服务端 personalEntries 的条目口径一致）。 */
export function personalChannelModelCount(record: PersonalChannelRecord): number {
    return (record.models || []).length;
}

/** 猜模型能力的复用出口（编辑器添加模型时默认能力）。 */
export { guessCapability };

export type { ChannelModel };
