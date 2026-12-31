import { getVendorBModelSpec, isVendorBSpecVideoModel, vendorBDurationFor } from "./vendorB-video";
import { getVendorAModelSpec, isVendorASpecVideoModel, vendorADurationFor } from "./vendorA-video";
import { findCustomVideoModelSpec, specDurationFor, type VideoModelSpec } from "./video-model-spec";

type ChannelLike = Parameters<typeof findCustomVideoModelSpec>[0];

export type VideoModelDefaults = {
    videoSeconds?: string;
    vquality?: string;
    videoRefMode?: "ref" | "fl";
    videoGenerateAudio?: "true" | "false";
};

/** 与 video-settings-panel 的 normalizeVideoResolutionValue 同口径（规格里可能写 1080p / 2k / 4k）。 */
function normalizeResolutionValue(value: string): string {
    const normalized = String(value || "")
        .trim()
        .toLowerCase();
    if (normalized === "480p" || normalized === "low") return "480";
    if (normalized === "720p" || normalized === "auto" || normalized === "high" || normalized === "medium" || normalized === "hd") return "720";
    if (normalized === "fhd") return "1080";
    if (normalized === "2k" || normalized === "qhd") return "1440";
    if (normalized === "4k" || normalized === "uhd") return "2160";
    const resolution = normalized.replace(/p$/i, "");
    return /^\d+$/.test(resolution) ? resolution : "720";
}

function customDefaultSeconds(spec: VideoModelSpec): string {
    if (spec.duration.mode === "enum") {
        const def = spec.duration.default;
        if (def === "auto") return "-1";
        const numeric = typeof def === "number" ? def : spec.duration.options.find((o): o is number => typeof o === "number");
        return String(numeric ?? 6);
    }
    return String(spec.duration.default ?? spec.duration.min);
}

/**
 * 切换视频模型时该模型的默认参数（画幅比例无 default 字段，不在此列）。
 * 优先级：管理员自定义 videoSpec > 渠道固定规格模型 > 无（返回空对象，保留当前 config 值）。
 */
export function videoModelDefaults(channels: ChannelLike | undefined, model: string): VideoModelDefaults {
    const custom = findCustomVideoModelSpec(channels, model);
    if (custom) {
        return {
            videoSeconds: customDefaultSeconds(custom),
            ...(custom.resolutions?.length ? { vquality: normalizeResolutionValue(custom.defaultResolution || custom.resolutions[0]) } : {}),
            ...(custom.refs?.defaultRefMode ? { videoRefMode: custom.refs.defaultRefMode } : {}),
            ...(custom.generateAudio?.enabled ? { videoGenerateAudio: custom.generateAudio.default === false ? "false" : "true" } : {}),
        };
    }
    if (isVendorBSpecVideoModel(model)) {
        const spec = getVendorBModelSpec(model);
        return {
            videoSeconds: String(spec.defaultSeconds),
            ...(spec.resolutions?.length ? { vquality: normalizeResolutionValue(spec.defaultResolution || spec.resolutions[0]) } : {}),
        };
    }
    if (isVendorASpecVideoModel(model)) {
        const spec = getVendorAModelSpec(model);
        return {
            videoSeconds: String(spec.defaultSeconds ?? spec.minSeconds),
            ...(spec.resolutions.length ? { vquality: normalizeResolutionValue(spec.defaultResolution || spec.resolutions[0]) } : {}),
        };
    }
    return {};
}

/** 估算积分时按当前模型规格解析实际生效秒数（与请求适配器的取值同口径）。 */
export function resolvedVideoDurationSeconds(channels: ChannelLike | undefined, model: string, raw: string): number {
    const custom = findCustomVideoModelSpec(channels, model);
    if (custom) {
        const dur = specDurationFor(raw, custom);
        if (dur !== "auto") return dur;
        if (custom.duration.mode === "enum") {
            return custom.duration.options.find((o): o is number => typeof o === "number") ?? 6;
        }
        return custom.duration.default ?? custom.duration.min;
    }
    if (isVendorBSpecVideoModel(model)) return vendorBDurationFor(raw, getVendorBModelSpec(model));
    if (isVendorASpecVideoModel(model)) return vendorADurationFor(raw, getVendorAModelSpec(model));
    const seconds = Math.floor(Number(raw) || 6);
    return Math.max(1, Math.min(120, seconds));
}

const LEGACY_DURATION_MIGRATION_KEY = "rasgo:video-default-6-migrated:v1";

/**
 * 一次性迁移老配置里残留的出厂值 "6"：等待 channels 水合完成后执行一次，并写入 localStorage 持久化标记，
 * 确保用户之后手动设为 6 秒时不会被刷新或重进页面反复覆盖。
 */
export function maybeMigrateLegacyVideoSeconds(
    config: { videoSeconds?: string; videoModel?: string; model?: string; channels?: ChannelLike },
    updateSeconds: (seconds: string) => void,
): boolean {
    if (typeof window === "undefined") return false;
    try {
        if (window.localStorage.getItem(LEGACY_DURATION_MIGRATION_KEY) === "1") return false;
    } catch {
        return false;
    }
    if (!Array.isArray(config.channels) || config.channels.length === 0) return false;
    try {
        window.localStorage.setItem(LEGACY_DURATION_MIGRATION_KEY, "1");
    } catch {
        /* ignore quota errors */
    }
    if (String(config.videoSeconds || "").trim() !== "6") return false;
    const defaults = videoModelDefaults(config.channels, config.videoModel || config.model || "");
    if (defaults.videoSeconds && defaults.videoSeconds !== "6") {
        updateSeconds(defaults.videoSeconds);
        return true;
    }
    return false;
}
