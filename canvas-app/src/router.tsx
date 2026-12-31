import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, createBrowserRouter, Outlet, useParams } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import { CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { LoginModal } from "@/components/layout/login-modal";
import { RequireAuth } from "@/components/layout/require-auth";
import { RouteErrorBoundary } from "@/components/layout/route-error-boundary";
import { SessionInit } from "@/components/layout/session-init";
import UserLayout from "@/layouts/user-layout";
import LoginPage from "@/pages/login";
import ChangePasswordPage from "@/pages/change-password";

// ── 路由级懒加载：Dashboard（首页 + 全站左侧边栏主壳）/ 画布 / 评估页均为独立 chunk，避免首屏全量拉取 ──
const DashboardPage = lazy(() => import("@/pages/dashboard"));
const CanvasProjectPage = lazy(() => import("@/pages/canvas/project"));
// Ant Design X 组件验证页（临时评估用，按需懒加载不拖首屏）
const XLabPage = lazy(() => import("@/pages/xlab"));

function withSuspense(node: ReactNode, fallback?: ReactNode) {
    return <Suspense fallback={fallback ?? null}>{node}</Suspense>;
}

// 旧链接兼容：历史书签 /canvas/canvas/:id → 现路由 /canvas/:id
function LegacyCanvasRedirect() {
    const { id } = useParams<{ id: string }>();
    return <Navigate to={`/canvas/${encodeURIComponent(id || "")}`} replace />;
}

export const router = createBrowserRouter(
    [
        {
            element: (
                <>
                    <AnalyticsTracker />
                    <SessionInit />
                    <LoginModal />
                    <Outlet />
                </>
            ),
            errorElement: <RouteErrorBoundary />,
            children: [
                // 主壳（RASGO Dashboard：统一左侧菜单 + 右侧内容）：覆盖首页及各工作台/内容页，彻底告别顶部菜单栏。
                {
                    path: "/",
                    element: withSuspense(<DashboardPage />),
                    children: [
                        { index: true, element: null },
                        { path: "create", element: null },
                        { path: "image", element: null },
                        { path: "video", element: null },
                        { path: "studio", element: null },
                        { path: "tools", element: null },
                        { path: "prompts", element: null },
                        { path: "skills", element: null },
                        { path: "assets", element: null },
                        { path: "canvas", element: null },
                        { path: "config", element: null },
                        { path: "stats", element: null },
                    ],
                },
                // 兼容历史 /login 书签：自动回落首页并弹出登录窗口。
                { path: "/login", element: <LoginPage /> },
                // 改密页要有登录态才能用（需要原密码），但必须放在 RequireAuth 之外 ——
                // 否则 mustChangePassword=true 的用户会被守卫无限重定向到改密页。
                { path: "/change-password", element: <ChangePasswordPage /> },
                // ── 以下画布编辑器与实验页深链需登录（未登录回首页并弹登录窗，登录后回跳） ──
                {
                    element: <RequireAuth />,
                    children: [
                        {
                            element: (
                                <UserLayout>
                                    <Outlet />
                                </UserLayout>
                            ),
                            children: [
                                { path: "/canvas/:id", element: withSuspense(<CanvasProjectPage />, <CanvasRefreshShell />) },
                                // Ant Design X 组件验证页（临时评估用，可随时删除）
                                { path: "/xlab", element: withSuspense(<XLabPage />) },
                                // 旧链接兼容（base 曾为 /canvas/，画布 URL 曾是 /canvas/canvas/:id）
                                { path: "/canvas/canvas/:id", element: <LegacyCanvasRedirect /> },
                            ],
                        },
                    ],
                },
            ],
        },
        // 未匹配地址一律静默回落首页，不再展示 404 页。
        { path: "*", element: <Navigate to="/" replace /> },
    ],
    { basename: import.meta.env.BASE_URL },
);

export default router;