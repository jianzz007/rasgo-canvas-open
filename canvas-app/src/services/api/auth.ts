import { apiDelete, apiGet, apiPatch, apiPost } from "@/services/api/request";

export const AUTH_TOKEN_KEY = "infinite-canvas-auth-token-v1";

export type UserRole = "guest" | "user" | "admin";

/**
 * 账号功能开关（2026-11-13）。与服务端 credits.DEFAULT_FEATURES 一一对应。
 * ⚠️ `features` 为 null = **全部允许**（不是全关）；缺省的键也按允许处理。
 */
export type UserFeatures = {
    // 模块入口
    canvas: boolean;
    imageWorkbench: boolean;
    videoWorkbench: boolean;
    filmStudio: boolean;
    smartTools: boolean;
    prompts: boolean;
    skills: boolean;
    assets: boolean;
    agent: boolean;
    // 生成能力与工具
    imageGen: boolean;
    videoGen: boolean;
    audioGen: boolean;
    textGen: boolean;
    matting: boolean;
    upscale: boolean;
    shortFilm: boolean;
    // 外部接入与数据
    mcpAccess: boolean;
    psPlugin: boolean;
    usageStats: boolean;
    // 渠道与积分
    localEngine: boolean;
    cloudEngine: boolean;
    ownChannel: boolean;
    canRecharge: boolean;
};

export const DEFAULT_USER_FEATURES: UserFeatures = {
    canvas: true,
    imageWorkbench: true,
    videoWorkbench: true,
    filmStudio: true,
    smartTools: true,
    prompts: true,
    skills: true,
    assets: true,
    agent: true,
    imageGen: true,
    videoGen: true,
    audioGen: true,
    textGen: true,
    matting: true,
    upscale: true,
    shortFilm: true,
    mcpAccess: true,
    psPlugin: true,
    usageStats: true,
    localEngine: true,
    cloudEngine: true,
    ownChannel: true,
    canRecharge: true,
};

export const USER_FEATURE_LABELS: Record<keyof UserFeatures, string> = {
    canvas: "无限画布",
    imageWorkbench: "生图工作台",
    videoWorkbench: "视频工作台",
    filmStudio: "成片工坊",
    smartTools: "智能工具",
    prompts: "提示词库",
    skills: "技能中心",
    assets: "我的资产",
    agent: "Agent 对话",
    imageGen: "图片生成 / 编辑",
    videoGen: "视频生成",
    audioGen: "音频 / 配音 / 音乐",
    textGen: "文本对话 / 拆镜",
    matting: "抠图 / 去背景",
    upscale: "图片超分",
    shortFilm: "成片合成 / 剪辑导出",
    mcpAccess: "MCP 接入",
    psPlugin: "PS 插件 / Token",
    usageStats: "使用统计",
    cloudEngine: "云端收费渠道",
    localEngine: "本地 GPU 引擎",
    ownChannel: "自定义 API 渠道",
    canRecharge: "兑换码充值",
};

export function listRestrictedFeatureLabels(raw: string | Partial<UserFeatures> | null | undefined, serverRole?: string): string[] {
    const f = parseUserFeatures(raw, serverRole);
    return (Object.keys(DEFAULT_USER_FEATURES) as Array<keyof UserFeatures>)
        .filter((k) => f[k] === false)
        .map((k) => USER_FEATURE_LABELS[k]);
}

/** 解析服务端的 features JSON 字符串。超管或 null/损坏 → 全开（与服务端 parseFeatures 同口径）。 */
export function parseUserFeatures(raw: string | Partial<UserFeatures> | null | undefined, serverRole?: string): UserFeatures {
    if (serverRole === "superadmin" || raw == null || raw === "") return { ...DEFAULT_USER_FEATURES };
    try {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULT_USER_FEATURES };
        const out: UserFeatures = { ...DEFAULT_USER_FEATURES };
        for (const key of Object.keys(DEFAULT_USER_FEATURES) as Array<keyof UserFeatures>) {
            if (key in parsed && typeof (parsed as Record<string, unknown>)[key] === "boolean") {
                out[key] = Boolean((parsed as Record<string, unknown>)[key]);
            }
        }
        return out;
    } catch {
        return { ...DEFAULT_USER_FEATURES };
    }
}

export function countRestrictedFeatures(raw: string | Partial<UserFeatures> | null | undefined, serverRole?: string): number {
    const f = parseUserFeatures(raw, serverRole);
    return (Object.keys(DEFAULT_USER_FEATURES) as Array<keyof UserFeatures>).filter((k) => f[k] === false).length;
}

export type AuthUser = {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string;
    email?: string | null;
    role: UserRole;
    /** 服务端原始角色（superadmin / admin / user）—— 用户管理界面据此区分能否管理账号。 */
    serverRole: string;
    status: string;
    /** 服务端要求下次登录必须改密（bootstrap 默认口令、或被管理员重置过密码）。 */
    mustChangePassword: boolean;
    /** per-user API Token（2026-11-17）是否已启用。只下发布尔，指纹与明文永不出库。 */
    apiTokenEnabled: boolean;
    credits: number;
    /** 功能开关原始 JSON（null = 全开）。展示时用 parseUserFeatures 解析。 */
    features: string | null;
    createdAt: string;
    updatedAt: string;
};

export type AuthSession = {
    token: string;
    user: AuthUser;
};

export type AuthPayload = {
    username: string;
    password: string;
    siteHost?: string;
    twoFactorCode?: string;
    turnstileToken?: string;
};

// 本项目 server 的 auth.publicUser 形状：
// { id, username, displayName, role, status, mustChangePassword, departmentId? }。
// 认证由 HttpOnly cookie（ccs_session）承载，前端不再持有 token。
type ServerUser = {
    id: string;
    username: string;
    displayName?: string;
    email?: string | null;
    role?: string;
    status?: string;
    mustChangePassword?: boolean;
    apiTokenEnabled?: boolean;
    credits?: number;
    features?: string | null;
};

function mapServerUser(raw: ServerUser | null | undefined): AuthUser {
    const serverRole = String(raw?.role || "user");
    const role: UserRole = serverRole === "guest" ? "guest" : serverRole === "superadmin" || serverRole === "admin" ? "admin" : "user";
    const username = raw?.username || "";
    return {
        id: raw?.id || "",
        username,
        displayName: raw?.displayName || username,
        email: raw?.email ?? null,
        avatarUrl: "",
        role,
        serverRole,
        status: raw?.status || "active",
        mustChangePassword: Boolean(raw?.mustChangePassword),
        apiTokenEnabled: Boolean(raw?.apiTokenEnabled),
        // 真余额（2026-11-13 积分系统）：服务端 /api/credits 与登录响应都会带；缺省 0 只作为兜底。
        credits: Number(raw?.credits) || 0,
        features: raw?.features ?? null,
        createdAt: "",
        updatedAt: "",
    };
}

/** 是否具备管理员权限（可进用户管理、改渠道配置）。 */
export function isAdminUser(user: AuthUser | null | undefined) {
    return user?.role === "admin";
}

export async function login(payload: AuthPayload) {
    const data = await apiPost<{ user: ServerUser }>("/api/auth/login", {
        username: payload.username,
        password: payload.password,
        ...(payload.turnstileToken ? { turnstileToken: payload.turnstileToken } : {}),
    });
    if (!data?.user?.id) throw new Error("登录返回数据异常");
    return { token: "", user: mapServerUser(data.user) } satisfies AuthSession;
}

/** 发送注册邮箱验证码（仅 ALLOW_PUBLIC_REGISTER=1 时开放）。 */
export async function sendRegisterCode(email: string, turnstileToken?: string) {
    return apiPost<{ cooldownSec: number; expiresInSec: number; devMode?: boolean }>("/api/auth/register/send-code", {
        email,
        ...(turnstileToken ? { turnstileToken } : {}),
    });
}

/** 校验邮箱验证码并完成注册（成功后服务端直接签发会话 cookie）。 */
export async function registerWithEmail(payload: { email: string; code: string; username: string; password: string; displayName?: string }) {
    const data = await apiPost<{ user: ServerUser }>("/api/auth/register", payload);
    if (!data?.user?.id) throw new Error("注册返回数据异常");
    return { token: "", user: mapServerUser(data.user) } satisfies AuthSession;
}

/** 发送找回密码邮箱验证码（仅 ALLOW_PUBLIC_REGISTER=1 时开放）。 */
export async function sendResetPasswordCode(email: string, turnstileToken?: string) {
    return apiPost<{ cooldownSec: number; expiresInSec: number; devMode?: boolean }>("/api/auth/password/reset/send-code", {
        email,
        ...(turnstileToken ? { turnstileToken } : {}),
    });
}

/** 校验找回密码验证码并重置密码（成功后服务端吊销全部旧会话）。 */
export async function resetPasswordWithEmail(payload: { email: string; code: string; newPassword: string }) {
    return apiPost<{ revoked: number }>("/api/auth/password/reset", payload);
}

/** 登出：服务端会吊销会话行并清 cookie。 */
export async function logout() {
    await apiPost("/api/auth/logout", {});
}

export async function fetchCurrentUser(_token?: string) {
    const data = await apiGet<{ user: ServerUser | null; initialized: boolean; autoLogin: boolean }>("/api/auth/status");
    if (!data?.user?.id) throw new Error("当前未登录");
    return mapServerUser(data.user);
}

/** 本人改密（需验原密码）。成功后服务端会吊销本人其它会话，当前会话保留。 */
export async function changeOwnPassword(oldPassword: string, newPassword: string) {
    const data = await apiPost<{ user: ServerUser }>("/api/auth/password", { oldPassword, newPassword });
    if (!data?.user?.id) throw new Error("改密返回数据异常");
    return mapServerUser(data.user);
}

// ── 用户管理（仅管理员）────────────────────────────────────────────────

export type UserDraft = {
    username: string;
    password: string;
    displayName?: string;
    role?: "user" | "admin" | "superadmin";
};

export async function fetchUsers() {
    const data = await apiGet<{ users: ServerUser[] }>("/api/auth/users");
    return (data?.users || []).map(mapServerUser);
}

export async function createUser(draft: UserDraft) {
    const data = await apiPost<{ user: ServerUser }>("/api/auth/users", draft);
    return mapServerUser(data.user);
}

export async function updateUser(id: string, patch: { role?: string; status?: string; displayName?: string; features?: UserFeatures | null }) {
    const data = await apiPatch<{ user: ServerUser }>(`/api/auth/users/${encodeURIComponent(id)}`, patch);
    return mapServerUser(data.user);
}

/** 管理员重置某用户密码：该用户下次登录必须自己再改一次。 */
export async function resetUserPassword(id: string, password: string) {
    await apiPost(`/api/auth/users/${encodeURIComponent(id)}/password`, { password });
}

export async function deleteUser(id: string) {
    await apiDelete(`/api/auth/users/${encodeURIComponent(id)}`);
}

// ── per-user API Token（2026-11-17，PS 插件等第三方客户端）────────────────

/** 本人生成/重置 API Token。明文只在本次响应里出现一次，服务端只存 SHA-256 指纹。 */
export async function generateApiToken() {
    return apiPost<{ token: string; apiTokenEnabled: boolean }>("/api/auth/api-token", {});
}

/** 本人撤销：旧 token 立即失效。 */
export async function revokeOwnApiToken() {
    return apiDelete<{ revoked: boolean }>("/api/auth/api-token");
}

/** 管理员吊销任意账号的 API Token（用户管理里操作列的吊销入口）。 */
export async function revokeUserApiToken(id: string) {
    return apiDelete<{ revoked: boolean }>(`/api/auth/users/${encodeURIComponent(id)}/api-token`);
}
