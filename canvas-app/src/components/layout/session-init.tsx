import axios from "axios";
import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { syncGatewayChannel } from "@/services/gateway-channel";
import { hydrateChannelsFromServer } from "@/services/api/provider-channels";
import { loadPersonalChannels } from "@/services/api/user-channels";
import { startUserDataSync, stopUserDataSync } from "@/services/user-data-sync";
import { startAgentMemorySync, stopAgentMemorySync } from "@/lib/agent/agent-memory-sync";
import { isAdminUser } from "@/services/api/auth";
import { fetchCredits } from "@/services/api/credits";
import { isDesktopMode } from "@/lib/desktop";
import { applyUserStorageScope } from "@/lib/user-scoped-storage";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useAuthModalStore } from "@/stores/use-auth-modal-store";
import { useConfigStore } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useTeamDefaultsStore } from "@/stores/use-team-defaults-store";
import { useUserStore } from "@/stores/use-user-store";

export function SessionInit() {
    const hydrateUser = useUserStore((state) => state.hydrateUser);
    const clearSession = useUserStore((state) => state.clearSession);
    const token = useUserStore((state) => state.token);
    const userId = useUserStore((state) => state.user?.id);
    const role = useUserStore((state) => state.user?.role);
    const isReady = useUserStore((state) => state.isReady);
    const settings = useSettingsStore((state) => state.settings);
    const loadSettings = useSettingsStore((state) => state.load);
    const syncProjects = useCanvasStore((state) => state.syncProjects);
    const resetProjects = useCanvasStore((state) => state.resetProjects);
    const navigate = useNavigate();
    const location = useLocation();

    useEffect(() => {
        void hydrateUser();
    }, [hydrateUser]);

    // 浏览器本地存储按用户分区（配置里含明文 API Key，asset/对话线程也不该串号）。
    // 必须早于下方 loadSettings/syncGatewayChannel —— 它们读写的就是被切走的那份配置。
    useEffect(() => {
        if (!isReady) return;
        let cancelled = false;
        void applyUserStorageScope(userId).then(async () => {
            if (cancelled) return;
            // 未登录态停留在首页时只切到匿名存储分区、清掉个人渠道并拉取公开脱敏云端模型清单，
            // 绝不发任何需要会话鉴权的 /api/* 同步请求，避免首屏 401 报错。
            if (!userId) {
                if (isDesktopMode()) {
                    void loadPersonalChannels();
                    void loadSettings();
                    void syncProjects();
                    return;
                }
                useConfigStore.getState().setPersonalChannels([]);
                void loadSettings();
                return;
            }
            // ① 按账号恢复本地上次的数据（配置 / 资产 / 工作台历史）。
            // localStorage 与 IndexedDB 都按 origin 隔离，同一账号换网址进来会是空的 ——
            // 这一步把「跟账号走」的那几块数据拉回来并覆盖本地。
            // 顺序：必须最早，后面的渠道水合 / 团队默认要能覆盖它带上来的值。
            await startUserDataSync();
            if (cancelled) return;
            // 项目记忆跨设备同步（2026-10-25）：pull→merge→回写，之后本地写盘防抖 push。
            // 放 startUserDataSync 之后、渠道水合之前 —— 记忆只被 agent 运行时读，无先后依赖，
            // 但必须已登录（未登录内部自动跳过）。
            void startAgentMemorySync();
            // ② 管理员：渠道清单以服务端 providers.json 为准（覆盖 ① 里的本地渠道）。
            if (isAdminUser(useUserStore.getState().user)) await hydrateChannelsFromServer();
            // 个人渠道内存态（「我的渠道」Tab 展示用；下拉可用性走 settings 的个人条目，不依赖这一步）。
            void loadPersonalChannels();
            void loadSettings(token || undefined);
        });
        return () => {
            cancelled = true;
        };
    }, [isReady, loadSettings, token, userId, role]);

    // 后端返回 401 说明会话已失效，清理本地会话并在首页原地弹出登录窗；只认自家 /api，
    // 用户自配渠道返回的 401 属于对方的鉴权失败，不能拿来登出。
    useEffect(() => {
        const onExpired = (config: { url?: string } | undefined, status: number | undefined) => {
            if (status !== 401 || !config?.url?.startsWith("/api")) return;
            if (isDesktopMode()) return;
            // ⚠️ 判据必须是 user 而不是 token：会话走 HttpOnly cookie，token 恒为空字符串，
            // 用 token 判会让这个拦截器永远不生效（会话过期后界面停在空白页而不是弹窗登录）。
            if (!useUserStore.getState().user) return;
            clearSession();
            const isHome = location.pathname === "/";
            useAuthModalStore.getState().openLoginModal({
                reason: "expired",
                redirectTo: isHome ? undefined : location.pathname + location.search,
            });
            if (!isHome) {
                navigate("/", { replace: true });
            }
        };
        const interceptor = axios.interceptors.response.use(
            (response) => {
                onExpired(response.config, response.status);
                return response;
            },
            (error) => {
                onExpired(error?.config, error?.response?.status);
                return Promise.reject(error);
            },
        );
        return () => axios.interceptors.response.eject(interceptor);
    }, [clearSession, location.pathname, location.search, navigate]);

    useEffect(() => {
        if (!isReady) return;
        syncGatewayChannel(token, settings);
    }, [isReady, settings, token]);

    // 团队默认（管理员统一配置的偏好）。
    // 套用后必须**再跑一次** syncGatewayChannel：它按 config.hiddenGatewayModels 过滤网关模型清单，
    // 而团队默认里正带着管理员设的屏蔽清单 —— 只套用不重跑的话，管理员屏蔽的模型在同事这边照样出现。
    // 顺序也不能反：先用团队默认覆盖本地偏好，再让 syncGatewayChannel 按新的屏蔽清单重建网关渠道。
    useEffect(() => {
        if (!isReady || !userId) return;
        void useTeamDefaultsStore
            .getState()
            .load()
            .then(() => {
                // 顺序（2026-10-29 修缮）：先把网关渠道建起来（settings 已到时）再套用团队默认 ——
                // applyToConfig 按当前渠道表校验默认模型，网关渠道不在时会把下发的默认值清成空串。
                // 套用后**再跑一次** syncGatewayChannel：它按 config.hiddenGatewayModels 过滤网关模型清单，
                // 而团队默认里正带着管理员设的屏蔽清单 —— 只套用不重跑的话，管理员屏蔽的模型在同事这边照样出现。
                syncGatewayChannel(token, useSettingsStore.getState().settings);
                useTeamDefaultsStore.getState().applyToConfig(userId);
                syncGatewayChannel(token, useSettingsStore.getState().settings);
            });
    }, [isReady, userId, settings, token]);

    // 画布项目列表必须跟着登录态走：登录 / 换账号后重新拉取，登出后清空。
    // 不能在 store 模块加载时拉一次就完事 —— 模块由 router 静态引入，登录页一渲染它就跑了，
    // 那时还没会话，401 会被记成「已加载完成 + 0 个项目」，之后登录成功也不会重试，
    // 结果是首页能列出项目、点进去却判成「项目不存在」被弹回画布库。
    useEffect(() => {
        if (!isReady) return;
        if (!userId) {
            // 登出：停掉同步，避免把上一个账号的数据继续往服务端写。
            stopUserDataSync();
        stopAgentMemorySync();
            resetProjects();
            return;
        }
        void syncProjects();
    }, [isReady, resetProjects, syncProjects, userId]);

    // 登录就绪 & 窗口切回前台时自动刷新积分余额，无需手动点开「我的积分」才更新。
    useEffect(() => {
        if (!isReady || !userId) return;
        let inFlight = false;
        const syncCredits = () => {
            if (inFlight) return;
            inFlight = true;
            void fetchCredits()
                .then((account) => {
                    const store = useUserStore.getState();
                    if (store.user && store.user.id === userId && store.user.credits !== account.balance) {
                        store.patchUser({ ...store.user, credits: account.balance });
                    }
                })
                .catch(() => {})
                .finally(() => {
                    inFlight = false;
                });
        };
        syncCredits();
        const onFocus = () => syncCredits();
        const onVisibility = () => {
            if (document.visibilityState === "visible") syncCredits();
        };
        window.addEventListener("focus", onFocus);
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            window.removeEventListener("focus", onFocus);
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [isReady, userId]);

    return null;
}
