import { App } from "antd";
import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { fetchCurrentUser } from "@/services/api/auth";
import { safeAuthRedirect, useAuthModalStore } from "@/stores/use-auth-modal-store";
import { useUserStore } from "@/stores/use-user-store";

/**
 * 兼容历史书签或外链直接访问 /login：
 * 不再展示独立登录页，统一落回首页并在首页弹出登录窗口（同时兼容 token / error / redirect 参数）。
 */
export default function LoginPage() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const setSession = useUserStore((state) => state.setSession);
    const user = useUserStore((state) => state.user);
    const isReady = useUserStore((state) => state.isReady);

    useEffect(() => {
        const token = searchParams.get("token");
        const error = searchParams.get("error");
        const redirect = safeAuthRedirect(searchParams.get("redirect"));
        if (error) message.error(error);

        if (token) {
            void fetchCurrentUser(token)
                .then((signedUser) => {
                    setSession(token, signedUser);
                    if (signedUser.mustChangePassword) {
                        useAuthModalStore.getState().openForcedPasswordModal({ redirectTo: redirect ?? undefined });
                        navigate("/", { replace: true });
                        return;
                    }
                    navigate(redirect || "/", { replace: true });
                })
                .catch(() => {
                    useAuthModalStore.getState().openLoginModal({ redirectTo: redirect ?? undefined });
                    navigate("/", { replace: true });
                });
            return;
        }

        if (!isReady) return;

        if (user) {
            navigate(redirect || "/", { replace: true });
            return;
        }

        useAuthModalStore.getState().openLoginModal({ redirectTo: redirect ?? undefined });
        navigate("/", { replace: true });
    }, [isReady, message, navigate, searchParams, setSession, user]);

    return null;
}
