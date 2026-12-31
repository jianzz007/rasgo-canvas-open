import { useEffect } from "react";
import { Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";

import { isDesktopMode } from "@/lib/desktop";
import { useAuthModalStore } from "@/stores/use-auth-modal-store";
import { useUserStore } from "@/stores/use-user-store";

/**
 * 深链拦截过渡壳：未登录访问 /canvas/:id、/image 等子路由时，回到首页并原地打开登录弹窗，
 * 登录成功后自动跳回原目标路径，不再跳往独立 /login 页。
 */
function RedirectHomeWithLogin({ redirectTo }: { redirectTo: string }) {
    const navigate = useNavigate();

    useEffect(() => {
        useAuthModalStore.getState().openLoginModal({ redirectTo });
        navigate("/", { replace: true });
    }, [navigate, redirectTo]);

    return null;
}

/**
 * 子路由守卫：未登录回首页弹出登录窗，未改默认密码交由强制改密处理。
 *
 * 必须等 isReady 再判定 —— 会话确认是异步的（GET /api/auth/status），
 * 提前渲染会先闪一下未登录态、把用户弹回首页。
 */
export function RequireAuth() {
    const isReady = useUserStore((state) => state.isReady);
    const user = useUserStore((state) => state.user);
    const hydrateUser = useUserStore((state) => state.hydrateUser);
    const location = useLocation();

    // 直接深链进来（如刷新 /canvas/xxx）时 SessionInit 也会 hydrate；这里兜底，
    // 免得两个 effect 的时序让守卫先看到「未 ready + 未登录」。
    useEffect(() => {
        if (!isReady) void hydrateUser();
    }, [hydrateUser, isReady]);

    if (!isReady) {
        return (
            <div className="flex h-dvh items-center justify-center bg-background text-sm text-neutral-500 dark:text-neutral-400">
                正在加载…
            </div>
        );
    }
    if (isDesktopMode()) {
        return <Outlet />;
    }
    if (!user) {
        return <RedirectHomeWithLogin redirectTo={location.pathname + location.search} />;
    }
    if (user.mustChangePassword && location.pathname !== "/change-password") {
        return <Navigate to="/" replace />;
    }
    return <Outlet />;
}
