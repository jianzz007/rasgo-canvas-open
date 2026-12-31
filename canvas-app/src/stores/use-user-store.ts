import { create } from "zustand";
import { persist } from "zustand/middleware";

import { AUTH_TOKEN_KEY, changeOwnPassword, fetchCurrentUser, login, logout, type AuthPayload, type AuthUser } from "@/services/api/auth";

export type LocalUser = AuthUser;

type UserStore = {
    token: string;
    user: AuthUser | null;
    isReady: boolean;
    isLoading: boolean;
    setSession: (token: string, user: AuthUser) => void;
    clearSession: () => void;
    hydrateUser: () => Promise<void>;
    login: (payload: AuthPayload) => Promise<AuthUser>;
    logout: () => Promise<void>;
    changePassword: (oldPassword: string, newPassword: string) => Promise<AuthUser>;
    /** 用户管理里改了自己（改展示名/角色）后同步顶部显示；非本人则忽略。 */
    patchUser: (user: AuthUser) => void;
};

export const useUserStore = create<UserStore>()(
    persist(
        (set, get) => ({
            token: "",
            user: null,
            isReady: false,
            isLoading: false,
            setSession: (token, user) => set({ token, user, isReady: true }),
            clearSession: () => set({ token: "", user: null, isReady: true }),
            hydrateUser: async () => {
                // 会话由 HttpOnly cookie 承载，与本地 token 无关：无条件向服务端确认当前用户。
                set({ isLoading: true });
                try {
                    const user = await fetchCurrentUser();
                    if (user.role === "guest") {
                        set({ token: "", user: null, isReady: true, isLoading: false });
                        return;
                    }
                    set({ user, isReady: true, isLoading: false });
                } catch {
                    set({ token: "", user: null, isReady: true, isLoading: false });
                }
            },
            login: async (payload) => {
                set({ isLoading: true });
                try {
                    const session = await login(payload);
                    set({ token: session.token, user: session.user, isReady: true, isLoading: false });
                    return session.user;
                } catch (error) {
                    set({ isLoading: false });
                    throw error;
                }
            },
            logout: async () => {
                // 先让服务端吊销会话行（即使请求失败也要清本地状态，否则界面卡在"已登录"）。
                try {
                    await logout();
                } finally {
                    set({ token: "", user: null, isReady: true });
                }
            },
            changePassword: async (oldPassword, newPassword) => {
                const user = await changeOwnPassword(oldPassword, newPassword);
                // 服务端已把 mustChangePassword 置 0，用返回的最新用户覆盖本地，避免还被强制改密页拦住。
                set({ user });
                return user;
            },
            patchUser: (user) => {
                if (get().user?.id === user.id) set({ user });
            },
        }),
        {
            name: AUTH_TOKEN_KEY,
            partialize: (state) => ({ token: state.token }),
            onRehydrateStorage: () => (state) => {
                if (state) state.isReady = false;
            },
        },
    ),
);
