import { apiGet, apiPost, apiPut } from "@/services/api/request";

export type ModelAccessMode = "all" | "allowlist" | "hidden";

export type ModelAccessRule = {
    entryKey: string;
    mode: ModelAccessMode;
    users: string[];
    updatedAt: number;
};

export type LocalModelCatalogItem = {
    providerId: string;
    name: string;
    label: string;
    caps: string[];
    channel: string;
    local: true;
};

export type UserModelAccessSummary = {
    denied: number;
    allowlisted: number;
};

export type ModelAccessSnapshot = {
    rules: Record<string, ModelAccessRule>;
    localModels: LocalModelCatalogItem[];
    userSummaries: Record<string, UserModelAccessSummary>;
    stats: {
        allowlistModelCount: number;
        hiddenModelCount: number;
    };
};

export function defaultModelAccessRule(entryKey: string): ModelAccessRule {
    return { entryKey, mode: "all", users: [], updatedAt: 0 };
}

export function getEffectiveModelAccessRule(
    rules: Record<string, ModelAccessRule> | undefined,
    entryKey: string,
    fallbackHidden = false,
): ModelAccessRule {
    const hit = rules?.[entryKey];
    if (hit) return hit;
    if (fallbackHidden) return { entryKey, mode: "hidden", users: [], updatedAt: 0 };
    return defaultModelAccessRule(entryKey);
}

/** 某条模型规则对指定普通用户是否允许使用。 */
export function isModelAllowedForUser(rule: ModelAccessRule, userId: string): boolean {
    if (rule.mode === "hidden") return false;
    if (rule.mode === "allowlist") return Boolean(userId && rule.users.includes(userId));
    return !userId || !rule.users.includes(userId);
}

/** 该规则是否处于「按人受限」状态（白名单模式，或全员模式下排除了至少 1 人）。 */
export function isRuleUserRestricted(rule: ModelAccessRule): boolean {
    return rule.mode === "allowlist" || (rule.mode === "all" && rule.users.length > 0);
}

export function describeModelAccessBadge(rule: ModelAccessRule): {
    tone: "default" | "amber" | "blue" | "muted";
    label: string;
} {
    if (rule.mode === "hidden") return { tone: "muted", label: "已隐藏" };
    if (rule.mode === "allowlist") {
        return { tone: "blue", label: rule.users.length > 0 ? `仅 ${rule.users.length} 人` : "仅管理员" };
    }
    if (rule.users.length > 0) {
        return { tone: "amber", label: `排除 ${rule.users.length} 人` };
    }
    return { tone: "default", label: "全员" };
}

export async function fetchModelAccessSnapshot(): Promise<ModelAccessSnapshot> {
    return apiGet<ModelAccessSnapshot>("/api/admin/model-access", { t: Date.now() });
}

export async function updateModelAccessRule(
    entryKey: string,
    mode: ModelAccessMode,
    users: string[],
): Promise<ModelAccessSnapshot & { rule: ModelAccessRule }> {
    return apiPut<ModelAccessSnapshot & { rule: ModelAccessRule }>("/api/admin/model-access/model", {
        entryKey,
        mode,
        users,
    });
}

export async function updateUserModelAccess(
    userId: string,
    updates: Array<{ entryKey: string; allowed: boolean }>,
): Promise<ModelAccessSnapshot> {
    return apiPut<ModelAccessSnapshot>(`/api/admin/model-access/user/${encodeURIComponent(userId)}`, {
        updates,
    });
}

export async function resetUserModelAccess(userId: string): Promise<ModelAccessSnapshot> {
    return apiPut<ModelAccessSnapshot>(`/api/admin/model-access/user/${encodeURIComponent(userId)}`, {
        reset: true,
    });
}

export async function copyUserModelAccess(
    targetUserId: string,
    sourceUserId: string,
): Promise<ModelAccessSnapshot> {
    return apiPost<ModelAccessSnapshot>(`/api/admin/model-access/user/${encodeURIComponent(targetUserId)}/copy`, {
        sourceUserId,
    });
}
