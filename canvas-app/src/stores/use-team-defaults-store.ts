import { create } from "zustand";

import { fetchTeamDefaults, pickTeamPreferences, saveTeamDefaults, type PublishResult, type TeamDefaults } from "@/services/api/team-defaults";
import { canvasModelsByCapability, decodeChannelModel, GATEWAY_CHANNEL_ID, isDeniedLocalModel, normalizeModelOptionValue, useConfigStore } from "@/stores/use-config-store";

/**
 * 团队默认（管理员统一配置的偏好）。
 *
 * 背景：偏好设置此前只存在各自浏览器的 localStorage 里（键带 userId 后缀），服务端完全不知道，
 * 于是「管理员改完，同事看不到」是必然结果。现在管理员那一份落在服务端 data/team-defaults.json，
 * 成员登录后拉取并**强制套用**。
 *
 * 边界：套用只覆盖白名单里的偏好字段，**不碰 channels / API Key**（凭据仍各自浏览器 +
 * 服务端 providers.json），也不碰 audioVoice 这类纯个人口味。
 */
export type DefaultModelKey = "imageModel" | "videoModel" | "textModel" | "audioModel";

const DEFAULT_MODEL_KEYS: readonly DefaultModelKey[] = ["imageModel", "videoModel", "textModel", "audioModel"];

function overrideStorageKey(userId?: string) {
    return `rasgo:user-default-models:${userId || "guest"}`;
}

export function readUserDefaultModelOverrides(userId?: string): Set<DefaultModelKey> {
    try {
        const raw = localStorage.getItem(overrideStorageKey(userId));
        if (!raw) return new Set();
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return new Set();
        return new Set(list.filter((k): k is DefaultModelKey => DEFAULT_MODEL_KEYS.includes(k as DefaultModelKey)));
    } catch {
        return new Set();
    }
}

export function markUserDefaultModelOverride(userId: string | undefined, key: DefaultModelKey) {
    try {
        const next = readUserDefaultModelOverrides(userId);
        next.add(key);
        localStorage.setItem(overrideStorageKey(userId), JSON.stringify(Array.from(next)));
    } catch {
        // ignore storage errors
    }
}

type TeamDefaultsStore = {
    defaults: TeamDefaults | null;
    loaded: boolean;
    load: () => Promise<void>;
    /** 把下发的团队默认写进本地 config；保留用户自己覆盖过的默认模型（若仍有效）。 */
    applyToConfig: (userId?: string) => void;
    /** 管理员：把当前 config 里的白名单字段发布为团队默认；返回被丢弃的默认模型字段。 */
    publish: () => Promise<PublishResult>;
};

/**
 * 值是否指向内置网关、而渠道表里此刻还没有 gateway 渠道。
 * 只用于 applyToConfig 的竞态豁免：网关渠道由 syncGatewayChannel 重建（settings 到位才有），
 * 校验时缺它不等于值失效。
 */
function pointsAtPendingGateway(value: string | undefined, channels: { id: string }[]) {
    const decoded = decodeChannelModel((value || "").trim());
    return Boolean(decoded && decoded.channelId === GATEWAY_CHANNEL_ID && !channels.some((channel) => channel.id === GATEWAY_CHANNEL_ID));
};

export const useTeamDefaultsStore = create<TeamDefaultsStore>()((set, get) => ({
    defaults: null,
    loaded: false,
    load: async () => {
        try {
            set({ defaults: await fetchTeamDefaults(), loaded: true });
        } catch {
            // 服务端不支持（老版本）或未登录时静默：本地配置照常可用。
            set({ defaults: null, loaded: true });
        }
    },
    applyToConfig: (userId) => {
        const preferences = get().defaults?.preferences;
        if (!preferences || !Object.keys(preferences).length) return;
        const userOverrides = readUserDefaultModelOverrides(userId);
        useConfigStore.setState((state) => {
            const config = { ...state.config, ...preferences };
            // 下发的默认模型可能指向已被删除的渠道（管理员换过渠道后），这里按当前渠道表校验，
            // 无效值清空 —— 否则会带着一个解析不到的模型 id 一路传到生成请求里。
            // 例外：值指向内置网关而渠道表里**还没有** gateway 渠道（全新浏览器上团队默认
            // 抢在 /api/settings 前套用的竞态窗口）时保留原值 —— 清空会被 syncGatewayChannel
            // 的兜底顶成「第一个可用模型」，勾选的团队默认就丢了；settings 到位后网关渠道
            // 重建，pickModel 按原值复核（session-init 里套用前后各跑一遍同步）。
            const capByKey = { imageModel: "image", videoModel: "video", textModel: "text", audioModel: "audio" } as const;
            for (const key of DEFAULT_MODEL_KEYS) {
                // 若当前用户已自行选过该类默认模型且模型仍有效（或正在等网关渠道挂载），保留个人选择不被团队默认覆盖。
                if (userOverrides.has(key)) {
                    const currentValue = (state.config[key] || "").trim();
                    if (currentValue) {
                        const currentNormalized = normalizeModelOptionValue(currentValue, config.channels);
                        if (!currentNormalized && pointsAtPendingGateway(currentValue, config.channels)) {
                            config[key] = currentValue;
                            continue;
                        }
                        if (currentNormalized && !isDeniedLocalModel(config, currentNormalized)) {
                            config[key] = currentNormalized;
                            continue;
                        }
                    }
                }
                if (!(key in preferences)) continue;
                const value = preferences[key];
                const normalized = normalizeModelOptionValue(value, config.channels);
                if (!normalized && pointsAtPendingGateway(value, config.channels)) {
                    config[key] = value as string;
                    continue;
                }
                if (normalized && isDeniedLocalModel(config, normalized)) {
                    config[key] = canvasModelsByCapability(config, capByKey[key])[0] || "";
                    continue;
                }
                config[key] = normalized;
            }
            return { config };
        });
    },
    publish: async () => {
        const { preferences, skippedModels, switchedModels } = pickTeamPreferences(useConfigStore.getState().config);
        const record = await saveTeamDefaults(preferences);
        set({ defaults: record, loaded: true });
        return { record, skippedModels, switchedModels };
    },
}));
