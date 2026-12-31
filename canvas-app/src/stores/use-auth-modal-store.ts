import { create } from "zustand";

import { isDesktopMode } from "@/lib/desktop";
import { useUserStore } from "@/stores/use-user-store";

export type AuthModalReason = "default" | "expired";
export type AuthModalMode = "login" | "change-password";

export type OpenAuthModalOptions = {
    /** 登录成功后的原地续行回调（例如切换到被拦截的工作台、新建画布等）。 */
    onSuccess?: () => void;
    /** 深链守卫拦截后的回跳路径（仅放行站内相对路径）。 */
    redirectTo?: string;
    /** 触发原因（会话过期时展示轻提示）。 */
    reason?: AuthModalReason;
};

/** 仅放行站内相对路径，拦截协议相对与开放重定向。 */
export function safeAuthRedirect(value: string | null | undefined): string | null {
    if (!value) return null;
    const cleaned = value.replace(/[\t\n\r]/g, "");
    if (!cleaned.startsWith("/") || cleaned.startsWith("//") || cleaned.startsWith("/\\")) {
        return null;
    }
    if (cleaned === "/login" || cleaned.startsWith("/login?")) return null;
    return cleaned;
}

type AuthModalStore = {
    open: boolean;
    mode: AuthModalMode;
    reason: AuthModalReason;
    redirectTo: string | null;
    onSuccess: (() => void) | null;
    openLoginModal: (options?: OpenAuthModalOptions) => void;
    openForcedPasswordModal: (options?: Pick<OpenAuthModalOptions, "onSuccess" | "redirectTo">) => void;
    closeAuthModal: () => void;
    /** 消费并返回挂起的续行信息，同时关闭弹窗。 */
    consumeSuccessAction: () => { onSuccess: (() => void) | null; redirectTo: string | null };
};

export const useAuthModalStore = create<AuthModalStore>()((set, get) => ({
    open: false,
    mode: "login",
    reason: "default",
    redirectTo: null,
    onSuccess: null,
    openLoginModal: (options) => {
        const redirectTo = safeAuthRedirect(options?.redirectTo);
        set({
            open: true,
            mode: "login",
            reason: options?.reason ?? "default",
            redirectTo,
            onSuccess: options?.onSuccess ?? null,
        });
    },
    openForcedPasswordModal: (options) => {
        const prev = get();
        const redirectTo = options?.redirectTo !== undefined ? safeAuthRedirect(options.redirectTo) : prev.redirectTo;
        const onSuccess = options?.onSuccess !== undefined ? options.onSuccess : prev.onSuccess;
        set({
            open: true,
            mode: "change-password",
            reason: "default",
            redirectTo,
            onSuccess,
        });
    },
    closeAuthModal: () =>
        set({
            open: false,
            mode: "login",
            reason: "default",
            redirectTo: null,
            onSuccess: null,
        }),
    consumeSuccessAction: () => {
        const { onSuccess, redirectTo } = get();
        set({
            open: false,
            mode: "login",
            reason: "default",
            redirectTo: null,
            onSuccess: null,
        });
        return { onSuccess, redirectTo };
    },
}));

/**
 * 动作级登录门禁（两种互斥用法，禁止混用）：
 * 1. 无参守卫：`if (!requireLogin()) return;` —— 返回 boolean，未登录时弹出登录窗。
 * 2. 回调包装：`requireLogin(() => doWork());` —— 已登录立即同步执行回调，未登录弹窗并在登录后续行；
 *    显式返回 void，从类型层禁止误写成 `if (!requireLogin(() => self()))` 触发同步无限递归。
 */
export function requireLogin(): boolean;
export function requireLogin(action: () => void): void;
export function requireLogin(action?: () => void): boolean | void {
    if (isDesktopMode()) {
        if (action) {
            action();
            return;
        }
        return true;
    }
    const user = useUserStore.getState().user;
    if (user && !user.mustChangePassword) {
        if (action) {
            action();
            return;
        }
        return true;
    }
    if (user?.mustChangePassword) {
        useAuthModalStore.getState().openForcedPasswordModal({ onSuccess: action });
        return action ? undefined : false;
    }
    useAuthModalStore.getState().openLoginModal({ onSuccess: action });
    return action ? undefined : false;
}
