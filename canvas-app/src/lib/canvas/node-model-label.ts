import type { TFunction } from "i18next";

import { UPSCALE_MODEL_OPTIONS } from "@/services/api/upscale";
import { baseModelName, decodeChannelModel, type AiConfig } from "@/stores/use-config-store";

type ModelEntryLike = {
    name: string;
    label?: string;
    sourceChannel?: string;
    providerId?: string;
    ref?: string;
};

function stripVendorPrefix(value: string): string {
    const trimmed = value.trim();
    const slash = trimmed.lastIndexOf("/");
    return slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
}

function extractTrailingTag(raw: string): string {
    const trimmed = raw.trim();
    const full = trimmed.match(/[（(]([^（）()]+)[）)]\s*$/);
    if (full?.[1]) return full[1].trim();
    const at = trimmed.lastIndexOf("@");
    if (at > 0) return trimmed.slice(at + 1).trim();
    return "";
}

function modelMatchesCandidate(model: ModelEntryLike, candidates: Set<string>): boolean {
    const names = [model.name, baseModelName(model.name), stripVendorPrefix(baseModelName(model.name))];
    return names.some((n) => n && candidates.has(n.trim().toLowerCase()));
}

/**
 * 统一解析对外展示的模型名称（自定义 `label` 优先，始终剥离渠道后缀/路由前缀，绝不暴露内部渠道名或 ID）：
 * 1. 超分模型 id（`hat` / `x4plus` / `adcsr`…）→ i18n 本地名；
 * 2. 精确 `channelId::modelName`（含网关按 `providerId::modelName` 匹配）→ 自定义 `label`；
 * 3. 带 `（渠道名/providerId/aliasId）` 后缀（统计事件、历史记录）→ 按渠道标签精确匹配自定义 `label`；
 * 4. 裸模型名 / 剥厂商前缀 / `minimax-h3-local` 别名 → 跨渠道查找自定义 `label`；
 * 5. 未配置自定义名或渠道已删除 → 返回剥离内部前缀/后缀后的纯模型名（已存自定义名原样保留）。
 */
export function resolveDisplayModelName(
    config: Pick<AiConfig, "channels"> | null | undefined,
    model: string | undefined,
    options?: { t?: TFunction },
): string {
    const rawInput = String(model || "").trim();
    if (!rawInput) return "";

    const upscale = UPSCALE_MODEL_OPTIONS.find((item) => item.id === rawInput);
    if (upscale) return options?.t ? options.t(`canvas.editors.${upscale.labelKey}`) : rawInput;

    const decoded = decodeChannelModel(rawInput);
    const body = decoded ? decoded.model : rawInput;
    const tag = extractTrailingTag(body);
    const cleanBase = baseModelName(body).replace(/\s*\([^()]*\)\s*$/, "").trim() || body.trim();
    const vendorStripped = stripVendorPrefix(cleanBase);

    const candidates = new Set<string>();
    const addCandidate = (value: string) => {
        const lower = value.trim().toLowerCase();
        if (lower) candidates.add(lower);
    };
    addCandidate(body);
    addCandidate(cleanBase);
    addCandidate(vendorStripped);
    if (cleanBase.toLowerCase() === "minimax-h3-local") addCandidate("minimax-h3");

    const channels = config?.channels || [];

    // 1) 精确 channelId::modelName 命中
    if (decoded) {
        const exactChannel = channels.find((item) => item.id === decoded.channelId);
        if (exactChannel) {
            const hit = (exactChannel.models || []).find(
                (entry) => entry.name === decoded.model || modelMatchesCandidate(entry as ModelEntryLike, candidates),
            );
            const custom = hit?.label?.trim();
            if (custom) return custom;
        }
        // 2) providerId::modelName（如老日志/服务端事件）命中网关渠道中的对应条目
        const wantedProvider = decoded.channelId.trim().toLowerCase();
        for (const channel of channels) {
            for (const rawEntry of channel.models || []) {
                const entry = rawEntry as ModelEntryLike;
                const pid = String(entry.providerId || "").trim().toLowerCase();
                if (pid && pid === wantedProvider && modelMatchesCandidate(entry, candidates)) {
                    const custom = entry.label?.trim();
                    if (custom) return custom;
                }
            }
        }
    }

    // 3) 尾部渠道标签（如 `gpt-image-2.6-4k（ikun-gpt）` / `（SR）` / `（aliasId）`）精确匹配
    if (tag) {
        const lowerTag = tag.toLowerCase();
        for (const channel of channels) {
            const chMatches =
                String(channel.id || "").trim().toLowerCase() === lowerTag ||
                String(channel.name || "").trim().toLowerCase() === lowerTag;
            for (const rawEntry of channel.models || []) {
                const entry = rawEntry as ModelEntryLike;
                if (!modelMatchesCandidate(entry, candidates)) continue;
                const entryMatches =
                    chMatches ||
                    String(entry.sourceChannel || "").trim().toLowerCase() === lowerTag ||
                    String(entry.providerId || "").trim().toLowerCase() === lowerTag ||
                    String(entry.ref || "").trim().toLowerCase() === lowerTag;
                if (entryMatches) {
                    const custom = entry.label?.trim();
                    if (custom) return custom;
                }
            }
        }
    }

    // 4) 跨渠道裸模型名兜底
    for (const channel of channels) {
        for (const rawEntry of channel.models || []) {
            const entry = rawEntry as ModelEntryLike;
            if (!modelMatchesCandidate(entry, candidates)) continue;
            const custom = entry.label?.trim();
            if (custom) return custom;
        }
    }

    return cleanBase || rawInput;
}

/**
 * 把节点 / 日志 / 结果详情里的模型字段渲染成对外展示名（自定义 `label` 优先，零渠道后缀）。
 */
export function nodeModelLabel(config: AiConfig, model: string | undefined, t: TFunction) {
    return resolveDisplayModelName(config, model, { t });
}
