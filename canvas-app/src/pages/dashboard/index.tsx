import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { App, Dropdown, Tooltip, type MenuProps } from "antd";
import { Bell, ChartColumn, Check, Download, FolderOpen, Key, KeyRound, Languages, LoaderCircle, LogIn, LogOut, Menu, Moon, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pencil, Pin, PinOff, Plug, Plus, RefreshCw, Settings2, Trash2, UserCog, X, Zap } from "lucide-react";

let localAgentPanelImport: Promise<typeof import("@/components/agent/local-agent-panel")> | null = null;
function loadLocalAgentPanel() {
    if (!localAgentPanelImport) {
        localAgentPanelImport = import("@/components/agent/local-agent-panel");
    }
    return localAgentPanelImport;
}
let canvasProjectPreload: Promise<unknown> | null = null;
function preloadCanvasProject() {
    if (!canvasProjectPreload) {
        canvasProjectPreload = import("@/pages/canvas/project").catch(() => {
            canvasProjectPreload = null;
        });
    }
    return canvasProjectPreload;
}
const LocalAgentPanel = lazy(() => loadLocalAgentPanel().then((m) => ({ default: m.LocalAgentPanel })));
import { BlurText } from "@/components/dashboard/blur-text";
import { SidebarNavIcon, type SidebarNavIconId } from "@/components/dashboard/sidebar-icons";
const InspirationStrip = lazy(() => import("@/components/dashboard/inspiration-strip").then((m) => ({ default: m.InspirationStrip })));
import { NodeGenComposer } from "@/components/dashboard/node-gen-composer";
import { BackToTopButton } from "@/components/ui/back-to-top";
import { writePendingNodeGen, type PendingNodeGenPayload } from "@/lib/canvas/pending-node-gen";
import { getDesktopApi, isDesktopMode, runDesktopSync } from "@/lib/desktop";
import { DASHBOARD_SWITCH_VIEW_EVENT, isVideoPrompt, type DashboardTargetView } from "@/lib/workbench-handoff";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
const ApiTokenPanel = lazy(() => import("@/components/layout/api-token-panel").then((m) => ({ default: m.ApiTokenPanel })));
const McpConnectModal = lazy(() => import("@/components/layout/mcp-connect-modal").then((m) => ({ default: m.McpConnectModal })));
const AppConfigModal = lazy(() => import("@/components/layout/app-config-modal").then((m) => ({ default: m.AppConfigModal })));
const AnnouncementModal = lazy(() => import("@/components/canvas/announcement-modal").then((m) => ({ default: m.AnnouncementModal })));
const ChangePasswordModal = lazy(() => import("@/components/layout/change-password-modal").then((m) => ({ default: m.ChangePasswordModal })));
const CreditsPanel = lazy(() => import("@/components/credits/credits-panel").then((m) => ({ default: m.CreditsPanel })));
import { fetchAnnouncements, markAnnouncementsRead, type AnnouncementItem } from "@/services/api/announcements";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { requireLogin, useAuthModalStore } from "@/stores/use-auth-modal-store";
import { useAgentStore } from "@/stores/use-agent-store";
import { useConfigStore } from "@/stores/use-config-store";
import { useImageWorkbenchStore } from "@/stores/use-image-workbench-store";
import { useVideoWorkbenchStore } from "@/stores/use-video-workbench-store";
import { useSmartToolsStore } from "@/stores/use-smart-tools-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { useIsMobile } from "@/hooks/use-is-mobile";

const LazyImagePage = lazy(() => import("@/pages/image"));
const LazyVideoPage = lazy(() => import("@/pages/video"));
const LazyStudioPage = lazy(() => import("@/pages/studio"));
const LazyToolsPage = lazy(() => import("@/pages/tools"));
const LazyPromptsPage = lazy(() => import("@/pages/prompts"));
const LazySkillsPage = lazy(() => import("@/pages/skills"));
const LazyAssetsPage = lazy(() => import("@/pages/assets"));
const LazyCanvasPage = lazy(() => import("@/pages/canvas"));
const LazyConfigPage = lazy(() => import("@/pages/config"));
const LazyStatsPage = lazy(() => import("@/pages/stats"));
import { isAdminUser, parseUserFeatures } from "@/services/api/auth";
import { fetchCredits } from "@/services/api/credits";
import { changeAppLocale, type AppLocale } from "@/i18n";
import { subscribeProjectsChanged } from "@/lib/canvas/projects-sync";
import type { CanvasAppProject } from "./api";

// 创作页提交的 prompt 暂存：Dashboard → 画布（同 SPA 内 zustand store 共享，
// sessionStorage 兜底防刷新丢失；画布挂载后读取并预填 Agent 面板）。
export const PENDING_COMPOSER_PROMPT_KEY = "rasgo:pending-composer-prompt";

/** 左侧项目栏每批渐增条数（首屏先渲染这么多，滚到底再追加）。 */
const PROJECT_RENDER_BATCH = 40;
const SIDEBAR_COLLAPSED_KEY = "rasgo:sidebar-collapsed";

const workbenchLinks: ReadonlyArray<{ id: Exclude<SidebarNavIconId, "create">; labelKey: string }> = [
    // 生图工作台 / 视频工作台 / 智能工具：复用既有独立视图（右侧内嵌保活，不跳走）。
    { id: "image", labelKey: "dashboard.imageWorkbench" },
    { id: "video", labelKey: "dashboard.videoWorkbench" },
    { id: "studio", labelKey: "dashboard.filmStudio" },
    { id: "tools", labelKey: "dashboard.smartTools" },
    { id: "prompts", labelKey: "dashboard.prompts" },
    { id: "skills", labelKey: "dashboard.skills" },
    { id: "assets", labelKey: "dashboard.assets" },
];

type ViewKey = (typeof workbenchLinks)[number]["id"] | "config" | "stats" | "create" | "canvas";

const PATH_TO_VIEW: Record<string, ViewKey> = {
    "/": "create",
    "/create": "create",
    "/image": "image",
    "/video": "video",
    "/studio": "studio",
    "/tools": "tools",
    "/prompts": "prompts",
    "/skills": "skills",
    "/assets": "assets",
    "/canvas": "canvas",
    "/config": "config",
    "/stats": "stats",
};

const VIEW_TO_PATH: Record<ViewKey, string> = {
    create: "/",
    image: "/image",
    video: "/video",
    studio: "/studio",
    tools: "/tools",
    prompts: "/prompts",
    skills: "/skills",
    assets: "/assets",
    canvas: "/canvas",
    config: "/config",
    stats: "/stats",
};

/** 对外官网域名 `/` 被 Nginx 留作官网展示，工作台内切回创作页走 `/create` 以防刷新跳回官网。 */
function resolveCreatePath(): string {
    if (typeof window === "undefined") return "/";
    if (window.location.pathname.startsWith("/create") || /(^|\.)rasgoai\.top$/i.test(window.location.hostname)) {
        return "/create";
    }
    return "/";
}

const PRIVATE_VIEWS = new Set<ViewKey>(["assets", "canvas", "config", "stats"]);

function viewFromPathname(pathname: string): ViewKey {
    const normalized = pathname.replace(/\/+$/, "") || "/";
    return PATH_TO_VIEW[normalized] ?? "create";
}

// 与 web 版一致的删除确认文案
function deleteConfirmText(locale: string, name: string) {
    return locale === "en-US" ? `Delete "${name}"? This cannot be undone.` : `确定删除「${name}」？此操作不可恢复。`;
}

export default function Dashboard() {
    const navigate = useNavigate();
    const location = useLocation();
    const [searchParams] = useSearchParams();
    const { t, i18n } = useTranslation();
    const locale = i18n.language as AppLocale;
    const theme = useThemeStore((state) => state.theme);
    const setTheme = useThemeStore((state) => state.setTheme);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const { message } = App.useApp();

    const isReady = useUserStore((state) => state.isReady);
    const currentUser = useUserStore((state) => state.user);
    const isAuthenticated = Boolean(currentUser);
    const openLoginModal = useAuthModalStore((state) => state.openLoginModal);
    const storeProjects = useCanvasStore((state) => state.projects);
    const projects = useMemo<CanvasAppProject[]>(
        () => storeProjects.map((project) => ({
            id: project.id,
            title: project.title,
            // store 里存 ISO 字符串，这里统一成时间戳供排序直接用
            createdAt: Date.parse(project.createdAt) || 0,
            updatedAt: Date.parse(project.updatedAt) || 0,
            doc: null,
            // 节点数来自 ?summary=1 的轻量列表（store 里已取回），列表行要显示。
            nodeCount: project.nodeCount,
            pinnedAt: project.pinnedAt ?? null,
        })),
        [storeProjects],
    );
    const [creating, setCreating] = useState(false);
    const creatingRef = useRef(false);
    const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
        try {
            return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
        } catch {
            return false;
        }
    });
    const isMobile = useIsMobile();
    const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
    const effectiveSidebarCollapsed = isMobile ? false : sidebarCollapsed;
    const toggleSidebar = useCallback(() => {
        setSidebarCollapsed((prev) => {
            const next = !prev;
            try {
                localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
            } catch {}
            return next;
        });
    }, []);
    const [openProjectMenuId, setOpenProjectMenuId] = useState<string | null>(null);
    const [hoveredProjectId, setHoveredProjectId] = useState<string | null>(null);
    // 左侧项目栏渐进渲染：避免超多项目账号首屏挂载数千个 DOM 与 Dropdown 实例拖慢首页响应
    const [projectRenderLimit, setProjectRenderLimit] = useState(PROJECT_RENDER_BATCH);
    // 当前视图与路由保持同步（支持 /、/image、/video、/prompts、/skills、/assets、/canvas、/config、/stats 直链与刷新）
    const view = useMemo(() => viewFromPathname(location.pathname), [location.pathname]);
    const setView = useCallback(
        (next: ViewKey, options?: { replace?: boolean }) => {
            const targetPath = next === "create" ? resolveCreatePath() : VIEW_TO_PATH[next];
            const currentNormalized = location.pathname.replace(/\/+$/, "") || "/";
            if (currentNormalized !== targetPath) {
                navigate(targetPath, options);
            }
        },
        [location.pathname, navigate],
    );
    // 访问过的生图/视频工作台/智能工具只藏不卸：切到其它左侧菜单或切换主题时，正在进行的生成不会中断或丢状态。
    const [mountedWorkbenches, setMountedWorkbenches] = useState<Array<"image" | "video" | "studio" | "tools">>([]);
    const imageRunning = useImageWorkbenchStore((state) => state.running || state.toolJobs.length > 0);
    const videoRunning = useVideoWorkbenchStore((state) => state.running);
    const toolsRunning = useSmartToolsStore((state) => state.runningJobs.length > 0);
    const configDialogOpen = useConfigStore((state) => state.isConfigOpen);

    useEffect(() => {
        if (view !== "image" && view !== "video" && view !== "studio" && view !== "tools") return;
        setMountedWorkbenches((prev) => (prev.includes(view) ? prev : [...prev, view]));
    }, [view]);

    useEffect(() => {
        const validViews = new Set<DashboardTargetView>(["image", "video", "tools", "prompts", "skills", "assets", "create"]);
        const onSwitchView = (event: Event) => {
            const target = (event as CustomEvent<DashboardTargetView>).detail;
            if (validViews.has(target)) {
                setView(target);
            }
        };
        window.addEventListener(DASHBOARD_SWITCH_VIEW_EVENT, onSwitchView);
        return () => window.removeEventListener(DASHBOARD_SWITCH_VIEW_EVENT, onSwitchView);
    }, [setView]);

    useEffect(() => {
        if (!isMobile && mobileDrawerOpen) setMobileDrawerOpen(false);
    }, [isMobile, mobileDrawerOpen]);

    useEffect(() => {
        setMobileDrawerOpen(false);
    }, [location.pathname]);

    const viewLabels: Record<string, string> = {
        create: t("dashboard.create"),
        all: t("dashboard.allCanvases"),
        image: t("dashboard.imageWorkbench"),
        video: t("dashboard.videoWorkbench"),
        studio: t("dashboard.filmStudio"),
        tools: t("dashboard.smartTools"),
        prompts: t("dashboard.prompts"),
        skills: t("dashboard.skills"),
        assets: t("dashboard.assets"),
        config: t("dashboard.config"),
        stats: "使用统计",
    };
    // 置顶项优先（pinnedAt 倒序），其余按创建时间新→旧固定排序，避免打开/编辑导致漂移。
    const sortedProjects = useMemo(
        () => [...projects].sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0) || (b.createdAt || 0) - (a.createdAt || 0)),
        [projects],
    );
    const visibleProjects = useMemo(() => sortedProjects.slice(0, projectRenderLimit), [sortedProjects, projectRenderLimit]);

    async function refresh() {
        // 拉服务端最新（别的设备可能建过、改过名）。
        // 结果直接落进 store，左栏订阅着它，不需要再往组件 state 里搬一次。
        await useCanvasStore.getState().syncProjects();
    }
    // 用 canvas store 建项目：本地 store 立即可见（SPA 内 navigate 不刷新页面，openProject 才有项目可查）+ 服务端同步
    const canvasCreateProject = useCanvasStore((state) => state.createProject);
    const canvasRenameProject = useCanvasStore((state) => state.renameProject);
    const canvasPinProject = useCanvasStore((state) => state.pinProject);
    const canvasDeleteProjects = useCanvasStore((state) => state.deleteProjects);

    useEffect(() => {
        const onUseSkill = (event: Event) => {
            const name = (event as CustomEvent<{ name?: string }>).detail?.name?.trim();
            if (!name) return;
            requireLogin(async () => {
                if (!useCanvasStore.getState().hydrated) {
                    await useCanvasStore.getState().syncProjects();
                }
                const id = canvasCreateProject(name);
                useAgentStore.getState().setAgentState({ prompt: `$${name} ` });
                navigate(`/canvas/${id}?mode=new`);
            });
        };
        window.addEventListener("rasgo:use-skill-in-canvas", onUseSkill);
        return () => window.removeEventListener("rasgo:use-skill-in-canvas", onUseSkill);
    }, [canvasCreateProject, navigate]);

    useEffect(() => {
        if (!isReady || !isAuthenticated) return;
        void refresh();
        // 画布库很可能就是首页主区里的 iframe（另一个 JS 上下文），在那边改名/删除后
        // 会通过 BroadcastChannel 通知过来；左栏跟着重拉一次，不用整页刷新。
        return subscribeProjectsChanged(() => { void useCanvasStore.getState().syncProjects(); });
    }, [isAuthenticated, isReady]);

    // ① 登出瞬间回落首页并清理私有视图与工作台缓存，避免影响未登录访客自由浏览生图/视频工作台；
    // ② 未登录直接访问私有深链（/assets、/canvas、/config、/stats）时回到首页并原地打开登录弹窗。
    const prevAuthRef = useRef(isAuthenticated);
    useEffect(() => {
        const wasAuth = prevAuthRef.current;
        prevAuthRef.current = isAuthenticated;
        if (!isReady || isAuthenticated) return;
        if (wasAuth) {
            if (PRIVATE_VIEWS.has(view)) {
                setView("create", { replace: true });
            }
            setMountedWorkbenches([]);
            setPasswordOpen(false);
            setCreditsOpen(false);
            setApiTokenOpen(false);
            return;
        }
        if (PRIVATE_VIEWS.has(view) && !isDesktopMode()) {
            useAuthModalStore.getState().openLoginModal({ redirectTo: location.pathname + location.search });
            setView("create", { replace: true });
        }
    }, [isAuthenticated, isReady, location.pathname, location.search, setView, view]);

    // ── 项目操作 ──
    function openProject(id: string) {
        requireLogin(() => navigate(`/canvas/${id}`));
    }
    function createAndOpen(title?: string) {
        if (creatingRef.current) return;
        requireLogin(async () => {
            if (creatingRef.current) return;
            creatingRef.current = true;
            setCreating(true);
            try {
                // 刚完成弹窗登录时先等首次项目列表水合完毕（与 SessionInit 同请求自动去重），
                // 避免新建项目瞬间被未返回的空列表冲刷。
                if (!useCanvasStore.getState().hydrated) {
                    await useCanvasStore.getState().syncProjects();
                }
                const id = canvasCreateProject(title || t("dashboard.untitledCanvas"));
                navigate(`/canvas/${id}`);
            } catch (err: any) {
                window.alert(err.message || t("dashboard.createFailed"));
            } finally {
                creatingRef.current = false;
                setCreating(false);
            }
        });
    }
    async function handleRename(p: CanvasAppProject) {
        const next = window.prompt(t("dashboard.rename"), p.title);
        if (next === null) return;
        const trimmed = next.trim();
        if (!trimmed || trimmed === p.title) return;
        // 走 store 的 renameProject：它先**本地改名**（左栏订阅着 store，改完立刻显示新名字），
        // 再把请求发给服务端，成功后广播给画布库/别的标签页。
        // 以前这里改成「调接口 + refresh()」，左栏要等第二趟请求回来才动 —— 慢或失败就一直是旧名。
        await canvasRenameProject(p.id, trimmed);
    }
    async function handleTogglePin(p: CanvasAppProject) {
        await canvasPinProject(p.id, !p.pinnedAt);
    }
    function handleDelete(p: CanvasAppProject) {
        if (!window.confirm(deleteConfirmText(locale, p.title))) return;
        // 同样走 store：它先把这张从列表里摘掉（左栏立刻消失），再通知服务端。
        canvasDeleteProjects([p.id]);
    }

    // ── 创作视图：对话框 ──
    const [promptText, setPromptText] = useState("");
    const [sending, setSending] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // textarea 自适应高度
    useEffect(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = Math.min(el.scrollHeight, 200) + "px";
    }, [promptText]);

    const handleComposerSubmit = async (prompt?: string) => {
        const text = (prompt ?? promptText).trim();
        if (!text || sending) return;
        if (!requireLogin()) return;
        setSending(true);
        try {
            const title = text.length > 30 ? text.slice(0, 30) + "…" : text;
            // 用 canvas store 建项目（本地立即可见 + 服务端同步），保证 SPA navigate 后画布 openProject 能找到
            const id = canvasCreateProject(title);
            // 1) prompt 写入共享 agent store + sessionStorage 兜底（画布挂载后读取预填）
            useAgentStore.getState().setAgentState({ prompt: text });
            try { sessionStorage.setItem(PENDING_COMPOSER_PROMPT_KEY, text); } catch { /* ignore */ }
            // 2) navigate 画布；?mode=new 触发既有 effect 打开 Agent 面板并读取 pending prompt
            navigate(`/canvas/${id}?mode=new`);
        } catch (err: any) {
            window.alert(err.message || t("dashboard.createFailed"));
            setSending(false);
        }
    };

    // ── 创作页「图片 / 视频」模式提交：建项目 → 写交接负载 → 跳画布（画布侧建节点并触发生成） ──
    function handleNodeGenSubmit(payload: PendingNodeGenPayload) {
        if (!requireLogin()) return;
        try {
            const title = payload.prompt.length > 30 ? payload.prompt.slice(0, 30) + "…" : payload.prompt;
            const id = canvasCreateProject(title);
            writePendingNodeGen(payload);
            navigate(`/canvas/${id}?mode=nodegen`);
        } catch (err: any) {
            window.alert(err.message || t("dashboard.createFailed"));
        }
    }

    // ── start-bridge 一键连接 ──
    const agentConnect = useMemo(() => {
        const u = searchParams.get("agentUrl");
        const token = searchParams.get("agentToken");
        return u && token ? { u, token } : null;
    }, [searchParams]);
    const [connectSrc, setConnectSrc] = useState("");
    useEffect(() => {
        if (!agentConnect || connectSrc || !isReady || !isAuthenticated) return;
        const qs = `agentUrl=${encodeURIComponent(agentConnect.u)}&agentToken=${encodeURIComponent(agentConnect.token)}`;
        const latest = [...projects].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        setConnectSrc(latest?.id ? `/canvas/canvas/${latest.id}?${qs}` : `/canvas/canvas?${qs}`);
    }, [agentConnect, connectSrc, isAuthenticated, isReady, projects]);

    // ── 侧边栏用户区（antd Dropdown） ──
    // 账号信息统一走 useUserStore（SessionInit 已经 hydrate 过），不要在这里再拉一次接口，
    // 否则登出/换账号后这里会残留上一个人的名字。
    const userFeatures = useMemo(
        () => parseUserFeatures(currentUser?.features, currentUser?.serverRole),
        [currentUser?.features, currentUser?.serverRole],
    );
    const visibleWorkbenchLinks = useMemo(
        () =>
            workbenchLinks.filter((item) => {
                if (item.id === "image") return userFeatures.imageWorkbench;
                if (item.id === "video") return userFeatures.videoWorkbench;
                if (item.id === "studio") return userFeatures.filmStudio;
                if (item.id === "tools") return userFeatures.smartTools;
                if (item.id === "prompts") return userFeatures.prompts;
                if (item.id === "skills") return userFeatures.skills;
                if (item.id === "assets") return userFeatures.assets;
                return true;
            }),
        [
            userFeatures.assets,
            userFeatures.filmStudio,
            userFeatures.imageWorkbench,
            userFeatures.prompts,
            userFeatures.skills,
            userFeatures.smartTools,
            userFeatures.videoWorkbench,
        ],
    );

    useEffect(() => {
        const isViewAllowed = (v: ViewKey) => {
            if (v === "create" || v === "canvas") return userFeatures.canvas;
            if (v === "image") return userFeatures.imageWorkbench;
            if (v === "video") return userFeatures.videoWorkbench;
            if (v === "studio") return userFeatures.filmStudio;
            if (v === "tools") return userFeatures.smartTools;
            if (v === "prompts") return userFeatures.prompts;
            if (v === "skills") return userFeatures.skills;
            if (v === "assets") return userFeatures.assets;
            if (v === "stats") return userFeatures.usageStats;
            return true;
        };
        if (isViewAllowed(view)) return;
        const firstAllowed =
            (userFeatures.canvas && "create") ||
            (userFeatures.imageWorkbench && "image") ||
            (userFeatures.videoWorkbench && "video") ||
            (userFeatures.filmStudio && "studio") ||
            (userFeatures.smartTools && "tools") ||
            (userFeatures.prompts && "prompts") ||
            (userFeatures.skills && "skills") ||
            (userFeatures.assets && "assets") ||
            "config";
        setView(firstAllowed, { replace: true });
    }, [setView, userFeatures, view]);
    const logout = useUserStore((state) => state.logout);
    const admin = isAdminUser(currentUser);
    const username = currentUser?.displayName || currentUser?.username || "";
    const [passwordOpen, setPasswordOpen] = useState(false);
    // 积分面板（2026-11-13）：首页侧边栏头像下拉也能进，与画布页两个入口各挂一份。
    const [creditsOpen, setCreditsOpen] = useState(false);
    // PS 插件面板入口（2026-11-17）：与画布页头像菜单同一入口语义，入口名同为「PS插件」。
    const [apiTokenOpen, setApiTokenOpen] = useState(false);
    // MCP 接入独立入口：与画布页头像菜单保持一致。
    const [mcpOpen, setMcpOpen] = useState(false);
    const userMenuItems: MenuProps["items"] = [
        {
            key: "lang",
            icon: <Languages size={16} />,
            label: t("dashboard.interfaceLanguage"),
            children: [
                { key: "lang-zh-CN", label: <span className="rd-option-with-check">{t("dashboard.zhCN")}{locale === "zh-CN" && <Check size={14} />}</span> },
                { key: "lang-en-US", label: <span className="rd-option-with-check">{t("dashboard.enUS")}{locale === "en-US" && <Check size={14} />}</span> },
            ],
        },
        {
            key: "theme",
            icon: <Moon size={16} />,
            label: t("dashboard.interfaceTheme"),
            children: [
                { key: "theme-light", label: <span className="rd-option-with-check">{t("dashboard.light")}{theme === "light" && <Check size={14} />}</span> },
                { key: "theme-dark", label: <span className="rd-option-with-check">{t("dashboard.dark")}{theme === "dark" && <Check size={14} />}</span> },
            ],
        },
        { type: "divider" as const },
        {
            key: "prefs",
            icon: <Settings2 size={16} />,
            label: t("dashboard.preferences"),
        },
        { key: "stats", icon: <ChartColumn size={16} />, label: "使用统计" },
        ...(userFeatures.psPlugin ? [{ key: "api-token", icon: <Key size={16} />, label: "PS插件" }] : []),
        ...(userFeatures.mcpAccess ? [{ key: "mcp", icon: <Plug size={16} />, label: "MCP 接入" }] : []),
        ...(isDesktopMode()
            ? [
                  { type: "divider" as const },
                  { key: "desktop-sync", icon: <RefreshCw size={16} />, label: "立即同步" },
                  { key: "desktop-datadir", icon: <FolderOpen size={16} />, label: "数据目录" },
                  { key: "desktop-migratedir", icon: <FolderOpen size={16} />, label: "迁移目录" },
                  { key: "desktop-update", icon: <Download size={16} />, label: "检查更新" },
              ]
            : []),
    ];
    function handleUserMenuClick({ key }: { key: string }) {
        if (key === "lang-zh-CN") applyLocale("zh-CN");
        else if (key === "lang-en-US") applyLocale("en-US");
        else if (key === "theme-light") applyTheme("light");
        else if (key === "theme-dark") applyTheme("dark");
        else if (key === "prefs") setView("config");
        // 使用统计：与偏好设置同一机制——内嵌显示在右侧（用户拍板「不要弹窗」）。
        else if (key === "stats") setView("stats");
        else if (key === "password") setPasswordOpen(true);
        else if (key === "credits") setCreditsOpen(true);
        else if (key === "api-token") setApiTokenOpen(true);
        else if (key === "mcp") setMcpOpen(true);
        // 用户管理在配置弹窗的第 5 个 Tab；首页的「配置」是内嵌视图，直接把 Tab 一起带过去，
        // 免得用户还要自己再点一次标签页。
        else if (key === "users") {
            openConfigDialog(false, "users");
        } else if (key === "desktop-sync") {
            void runDesktopSync().then((res) => {
                if (res.ok) {
                    const c = res.conflicts?.length || 0;
                    if (c > 0) message.warning(`同步完成，${c} 个画布存在冲突`);
                    else message.success("同步完成");
                    void useCanvasStore.getState().syncProjects();
                } else {
                    message.warning(res.error || "同步失败");
                }
            });
        } else if (key === "desktop-datadir") {
            void getDesktopApi()?.openDataDir?.();
        } else if (key === "desktop-migratedir") {
            void getDesktopApi()?.chooseDataDir?.().then((res) => {
                if (res?.ok && res.changed) message.success("已切换数据目录，重启客户端后生效");
            });
        } else if (key === "desktop-update") {
            void getDesktopApi()?.checkForUpdates?.().then((res) => {
                if (!res) return;
                if (res.status === "available") message.info(res.message || "发现新版本");
                else if (res.status === "error") message.error(res.message || "检查更新失败");
                else message.success(res.message || "已是最新版本");
            });
        } else if (key === "logout") {
            void logout();
        }
    }
    function applyLocale(next: AppLocale) {
        void changeAppLocale(next);
    }
    function applyTheme(next: "light" | "dark") {
        setTheme(next);
    }

    if (!isReady) return <div className="rd-dashboard app-layout"><div className="main-area" style={{ display: "flex", alignItems: "center", justifyContent: "center", color: "var(--rd-text-3)" }}>{t("dashboard.loading")}</div></div>;

    return (
        <div className="rd-dashboard app-layout">
            {/* 移动端精简顶栏（方案 A：<768px 展示，桌面端 display:none） */}
            <header className="mobile-topbar">
                <div className="mobile-topbar-left">
                    <button
                        type="button"
                        className="mobile-icon-btn"
                        aria-label={t("topNav.openMenu", { defaultValue: "打开菜单" })}
                        aria-expanded={mobileDrawerOpen}
                        onClick={() => setMobileDrawerOpen(true)}
                    >
                        <Menu size={20} />
                    </button>
                    {view === "create" ? (
                        <div className="sidebar-brand">
                            <div className="logo-mark" aria-hidden="true">
                                <span className="logo-mark-glyph" />
                            </div>
                            <div className="logo-text">Rasgo</div>
                        </div>
                    ) : (
                        <span className="mobile-topbar-title">{viewLabels[view] || "Rasgo"}</span>
                    )}
                </div>
                <div className="mobile-topbar-right">
                    {userFeatures.canvas ? (
                        <button
                            type="button"
                            className="mobile-new-canvas-pill"
                            disabled={creating}
                            onClick={() => {
                                setMobileDrawerOpen(false);
                                void createAndOpen();
                            }}
                        >
                            <Plus size={14} />
                            <span>画布</span>
                        </button>
                    ) : null}
                    {isAuthenticated ? (
                        <Dropdown
                            placement="bottomRight"
                            trigger={["click"]}
                            onOpenChange={(open) => {
                                if (!open) return;
                                void fetchCredits()
                                    .then((account) => {
                                        const store = useUserStore.getState();
                                        if (store.user && store.user.credits !== account.balance) {
                                            store.patchUser({ ...store.user, credits: account.balance });
                                        }
                                    })
                                    .catch(() => {});
                            }}
                            menu={{ items: userMenuItems, onClick: handleUserMenuClick }}
                        >
                            <button type="button" className="mobile-avatar-btn" aria-label={username}>
                                <span className="user-avatar">{username.slice(0, 1).toUpperCase()}</span>
                            </button>
                        </Dropdown>
                    ) : (
                        <button type="button" className="mobile-login-pill" onClick={() => openLoginModal()}>
                            {t("dashboard.login")}
                        </button>
                    )}
                </div>
            </header>

            {/* 移动端抽屉遮罩 */}
            <div
                className={mobileDrawerOpen ? "mobile-sidebar-backdrop open" : "mobile-sidebar-backdrop"}
                aria-hidden={!mobileDrawerOpen}
                onClick={() => setMobileDrawerOpen(false)}
            />

            {/* 左侧边栏（桌面固定可折叠 / 移动端左侧滑出抽屉） */}
            <aside className={`${effectiveSidebarCollapsed ? "sidebar collapsed" : "sidebar"}${mobileDrawerOpen ? " mobile-open" : ""}`}>
                <div className="sidebar-logo">
                    <div className="sidebar-brand">
                        <div className="logo-mark" aria-hidden="true">
                            <span className="logo-mark-glyph" />
                        </div>
                        {!effectiveSidebarCollapsed ? (
                            <div>
                                <div className="logo-text">Rasgo</div>
                            </div>
                        ) : null}
                    </div>
                    <Tooltip placement="right" title={effectiveSidebarCollapsed ? t("common.expand") : undefined}>
                        <button
                            type="button"
                            className="sidebar-toggle-btn"
                            onClick={toggleSidebar}
                            aria-label={effectiveSidebarCollapsed ? t("common.expand") : t("common.collapse")}
                            aria-expanded={!effectiveSidebarCollapsed}
                            title={effectiveSidebarCollapsed ? undefined : t("common.collapse")}
                        >
                            {effectiveSidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
                        </button>
                    </Tooltip>
                    <button
                        type="button"
                        className="mobile-drawer-close"
                        onClick={() => setMobileDrawerOpen(false)}
                        aria-label={t("common.close", { defaultValue: "关闭" })}
                    >
                        <X size={18} />
                    </button>
                </div>

                {/* 顶部主导航：创作 / 工作台 / 提示词库 / 技能中心 / 我的资产（定制双态面线图标 + 切换微动效） */}
                <div className="sidebar-main-nav">
                    {userFeatures.canvas ? (
                        <Tooltip placement="right" title={effectiveSidebarCollapsed ? t("dashboard.create") : undefined}>
                            <button
                                type="button"
                                className={view === "create" ? "nav-item active create-nav" : "nav-item create-nav"}
                                aria-label={t("dashboard.create")}
                                onClick={() => {
                                    setMobileDrawerOpen(false);
                                    setView("create");
                                }}
                            >
                                <SidebarNavIcon id="create" active={view === "create"} />
                                {!effectiveSidebarCollapsed ? <span>{t("dashboard.create")}</span> : null}
                            </button>
                        </Tooltip>
                    ) : null}
                    {visibleWorkbenchLinks.map(({ id, labelKey }) => {
                        const label = t(labelKey as any);
                        const isRunning =
                            (id === "image" && imageRunning && view !== "image") ||
                            (id === "video" && videoRunning && view !== "video") ||
                            (id === "tools" && toolsRunning && view !== "tools");
                        return (
                            <Tooltip key={id} placement="right" title={effectiveSidebarCollapsed ? label : undefined}>
                                <button
                                    type="button"
                                    className={view === id ? "nav-item active create-nav" : "nav-item create-nav"}
                                    aria-label={label}
                                    onClick={() => {
                                        setMobileDrawerOpen(false);
                                        // 「我的资产」属于私有数据，点击即弹登录；生图/视频工作台与提示词库放开自由浏览。
                                        if (id === "assets") {
                                            requireLogin(() => setView("assets"));
                                            return;
                                        }
                                        setView(id);
                                    }}
                                >
                                    <SidebarNavIcon id={id} active={view === id} />
                                    {!effectiveSidebarCollapsed ? <span>{label}</span> : null}
                                    {isRunning ? (
                                        effectiveSidebarCollapsed ? (
                                            <span className="nav-running-dot" aria-hidden="true" />
                                        ) : (
                                            <LoaderCircle size={13} className="ml-auto animate-spin text-neutral-400" />
                                        )
                                    ) : null}
                                </button>
                            </Tooltip>
                        );
                    })}
                </div>

                {/* 项目列表 */}
                {userFeatures.canvas ? (
                    effectiveSidebarCollapsed ? (
                        <div className="collapsed-project-section">
                            <div className="collapsed-divider" aria-hidden="true" />
                            <Tooltip placement="right" title={t("dashboard.newCanvas")}>
                                <button
                                    type="button"
                                    className="collapsed-new-canvas-btn"
                                    aria-label={t("dashboard.newCanvas")}
                                    disabled={creating}
                                    onMouseEnter={() => void preloadCanvasProject()}
                                    onFocus={() => void preloadCanvasProject()}
                                    onClick={() => createAndOpen()}
                                >
                                    <Plus size={16} />
                                </button>
                            </Tooltip>
                        </div>
                    ) : (
                <div className="project-section">
                    <div className="project-header">
                        <span className="project-header-title">{t("dashboard.allCanvases")}</span>
                        <span className="project-header-actions">
                            <button type="button" title={t("dashboard.newCanvas")} disabled={creating} onMouseEnter={() => void preloadCanvasProject()} onFocus={() => void preloadCanvasProject()} onClick={() => { setMobileDrawerOpen(false); void createAndOpen(); }}><Plus size={14} /></button>
                        </span>
                    </div>
                    <div
                        className="project-list"
                        onScroll={(event) => {
                            const el = event.currentTarget;
                            if (
                                projectRenderLimit < sortedProjects.length &&
                                el.scrollTop + el.clientHeight >= el.scrollHeight - 160
                            ) {
                                setProjectRenderLimit((prev) => Math.min(prev + PROJECT_RENDER_BATCH, sortedProjects.length));
                            }
                        }}
                    >
                        {visibleProjects.map((p) => {
                            const menuOpen = openProjectMenuId === p.id;
                            const mountDropdown = menuOpen || hoveredProjectId === p.id || isMobile;
                            return (
                                <div
                                    key={p.id}
                                    className={menuOpen ? "project-row menu-open" : "project-row"}
                                    onClick={() => {
                                        setMobileDrawerOpen(false);
                                        openProject(p.id);
                                    }}
                                    onMouseEnter={() => {
                                        setHoveredProjectId(p.id);
                                        void preloadCanvasProject();
                                    }}
                                    onMouseLeave={() => setHoveredProjectId((cur) => (cur === p.id ? null : cur))}
                                >
                                    <span className="project-name" title={p.title}>
                                        {p.pinnedAt ? <Pin size={11} className="project-pin-icon" aria-hidden /> : null}
                                        {p.title}
                                    </span>
                                    <span className="project-row-actions" onClick={(e) => e.stopPropagation()}>
                                        {mountDropdown ? (
                                            <Dropdown
                                                trigger={["click"]}
                                                placement="bottomRight"
                                                open={menuOpen}
                                                onOpenChange={(nextOpen) => setOpenProjectMenuId(nextOpen ? p.id : null)}
                                                menu={{
                                                    items: [
                                                        {
                                                            key: "pin",
                                                            icon: p.pinnedAt ? <PinOff size={13} /> : <Pin size={13} />,
                                                            label: p.pinnedAt ? t("dashboard.unpin", { defaultValue: "取消置顶" }) : t("dashboard.pin", { defaultValue: "置顶" }),
                                                            onClick: ({ domEvent }) => {
                                                                domEvent.stopPropagation();
                                                                void handleTogglePin(p);
                                                            },
                                                        },
                                                        {
                                                            key: "rename",
                                                            icon: <Pencil size={13} />,
                                                            label: t("dashboard.rename"),
                                                            onClick: ({ domEvent }) => {
                                                                domEvent.stopPropagation();
                                                                void handleRename(p);
                                                            },
                                                        },
                                                        { type: "divider" },
                                                        {
                                                            key: "delete",
                                                            icon: <Trash2 size={13} />,
                                                            label: t("dashboard.delete"),
                                                            danger: true,
                                                            onClick: ({ domEvent }) => {
                                                                domEvent.stopPropagation();
                                                                handleDelete(p);
                                                            },
                                                        },
                                                    ],
                                                }}
                                            >
                                                <button type="button" aria-label={t("assets.moreActions", { defaultValue: "更多操作" })}>
                                                    <MoreHorizontal size={14} />
                                                </button>
                                            </Dropdown>
                                        ) : (
                                            <button type="button" aria-label={t("assets.moreActions", { defaultValue: "更多操作" })}>
                                                <MoreHorizontal size={14} />
                                            </button>
                                        )}
                                    </span>
                                </div>
                            );
                        })}
                        {(isAuthenticated || isDesktopMode()) && !sortedProjects.length && <div className="project-empty">{t("dashboard.emptyHint")}</div>}
                    </div>
                </div>
                    )
                ) : <div className="flex-1" />}

                <div className="sidebar-footer user-footer">
                    {isAuthenticated ? (
                        <Dropdown
                            placement="topRight"
                            trigger={["click"]}
                            onOpenChange={(open) => {
                                if (!open) return;
                                void fetchCredits()
                                    .then((account) => {
                                        const store = useUserStore.getState();
                                        if (store.user && store.user.credits !== account.balance) {
                                            store.patchUser({ ...store.user, credits: account.balance });
                                        }
                                    })
                                    .catch(() => {});
                            }}
                            menu={{ items: userMenuItems, onClick: handleUserMenuClick }}
                        >
                            <button
                                type="button"
                                className="user-bar"
                                aria-label={username}
                                title={effectiveSidebarCollapsed ? username : undefined}
                            >
                                <span className="user-avatar">{username.slice(0, 1).toUpperCase()}</span>
                                {!effectiveSidebarCollapsed ? <span className="user-name">{username}</span> : null}
                            </button>
                        </Dropdown>
                    ) : isDesktopMode() ? (
                        <div className={effectiveSidebarCollapsed ? "flex w-full flex-col items-center gap-1.5" : "flex w-full items-center gap-1.5"}>
                            <Tooltip placement="right" title={effectiveSidebarCollapsed ? t("dashboard.login") : undefined}>
                                <button
                                    type="button"
                                    className={effectiveSidebarCollapsed ? "sidebar-login-btn" : "sidebar-login-btn flex-1"}
                                    aria-label={t("dashboard.login")}
                                    onClick={() => openLoginModal()}
                                >
                                    <LogIn size={15} />
                                    {!effectiveSidebarCollapsed ? <span>{t("dashboard.login")}</span> : null}
                                </button>
                            </Tooltip>
                            <button
                                type="button"
                                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-neutral-500 transition hover:bg-black/5 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-white"
                                onClick={() => {
                                    setMobileDrawerOpen(false);
                                    setView("config");
                                }}
                                title={t("navigation.config")}
                                aria-label={t("navigation.config")}
                            >
                                <Settings2 size={15} />
                            </button>
                        </div>
                    ) : (
                        <Tooltip placement="right" title={effectiveSidebarCollapsed ? t("dashboard.login") : undefined}>
                            <button
                                type="button"
                                className="sidebar-login-btn"
                                aria-label={t("dashboard.login")}
                                onClick={() => openLoginModal()}
                            >
                                <LogIn size={15} />
                                {!effectiveSidebarCollapsed ? <span>{t("dashboard.login")}</span> : null}
                            </button>
                        </Tooltip>
                    )}
                </div>
            </aside>

            {/* 主区：全部子视图同上下文按需懒加载，消除多 iframe 重复解析 JS 与重复建 Store 的开销；
                生图/视频工作台访问后保活（只藏不卸），切菜单或进画布再返回不中断后台任务。 */}
            <div className="main-area">
                {mountedWorkbenches.includes("image") ? (
                    <div className={view === "image" ? "content embed min-h-0" : "hidden"}>
                        <Suspense fallback={null}>
                            <LazyImagePage />
                        </Suspense>
                    </div>
                ) : null}
                {mountedWorkbenches.includes("video") ? (
                    <div className={view === "video" ? "content embed min-h-0" : "hidden"}>
                        <Suspense fallback={null}>
                            <LazyVideoPage />
                        </Suspense>
                    </div>
                ) : null}
                {mountedWorkbenches.includes("studio") ? (
                    <div className={view === "studio" ? "content embed min-h-0" : "hidden"}>
                        <Suspense fallback={null}>
                            <LazyStudioPage />
                        </Suspense>
                    </div>
                ) : null}
                {mountedWorkbenches.includes("tools") ? (
                    <div className={view === "tools" ? "content embed min-h-0" : "hidden"}>
                        <Suspense fallback={null}>
                            <LazyToolsPage />
                        </Suspense>
                    </div>
                ) : null}
                {view === "create" ? (
                    <CreateView
                        sending={sending}
                        onSubmit={(prompt) => handleComposerSubmit(prompt)}
                        onSubmitNodeGen={handleNodeGenSubmit}
                    />
                ) : view === "prompts" ? (
                    <div className="content embed min-h-0">
                        <Suspense fallback={null}>
                            <LazyPromptsPage />
                        </Suspense>
                    </div>
                ) : view === "skills" ? (
                    <div className="content embed min-h-0">
                        <Suspense fallback={null}>
                            <LazySkillsPage />
                        </Suspense>
                    </div>
                ) : view === "assets" && (isAuthenticated || isDesktopMode()) ? (
                    <div className="content embed min-h-0">
                        <Suspense fallback={null}>
                            <LazyAssetsPage />
                        </Suspense>
                    </div>
                ) : view === "canvas" && (isAuthenticated || isDesktopMode()) ? (
                    <div className="content embed min-h-0">
                        <Suspense fallback={null}>
                            <LazyCanvasPage />
                        </Suspense>
                    </div>
                ) : view === "config" && (isAuthenticated || isDesktopMode()) ? (
                    <div className="content embed min-h-0">
                        <Suspense fallback={null}>
                            <LazyConfigPage />
                        </Suspense>
                    </div>
                ) : view === "stats" && isAuthenticated ? (
                    <div className="content embed min-h-0">
                        <Suspense fallback={null}>
                            <LazyStatsPage />
                        </Suspense>
                    </div>
                ) : view !== "image" && view !== "video" && view !== "studio" && view !== "tools" ? (
                    <div className="content">
                        <div className="empty-state">
                            <div className="big">▦</div>
                            <p>{t("dashboard.welcomeHint")}</p>
                        </div>
                    </div>
                ) : null}
            </div>

            {/* Agent 一键连接（隐藏） */}
            {connectSrc && (
                <iframe
                    src={connectSrc}
                    title="canvas-agent-connect"
                    style={{ position: "absolute", width: 1, height: 1, opacity: 0, border: 0, pointerEvents: "none" }}
                />
            )}

            {/* 首页不渲染 AppTopNav（全屏自有布局），配置/改密/积分/Token 弹窗按打开态懒加载挂载。 */}
            <Suspense fallback={null}>
                {configDialogOpen ? <AppConfigModal /> : null}
                {passwordOpen ? <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} /> : null}
                {creditsOpen ? <CreditsPanel open={creditsOpen} onClose={() => setCreditsOpen(false)} /> : null}
                {apiTokenOpen ? <ApiTokenPanel open={apiTokenOpen} onClose={() => setApiTokenOpen(false)} /> : null}
                {mcpOpen ? <McpConnectModal open={mcpOpen} onClose={() => setMcpOpen(false)} /> : null}
            </Suspense>
        </div>
    );
}

// ── 创作视图（顶部 Banner + 三模式切换：Agent / 图片 / 视频） ──
type CreateMode = "agent" | "image" | "video";
/** 技能页「使用」→ 创作 Agent 的一次性标记（pages/skills/index.tsx 写入，同一字面量）。 */
const OPEN_AGENT_ONCE_KEY = "rasgo:create-open-agent";

function CreateView({
    sending, onSubmit, onSubmitNodeGen,
}: {
    sending: boolean
    onSubmit: (prompt: string) => void
    onSubmitNodeGen: (payload: PendingNodeGenPayload) => void
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const isAuthenticated = useUserStore((state) => Boolean(state.user));
    const currentUser = useUserStore((state) => state.user);
    const userFeatures = useMemo(
        () => parseUserFeatures(currentUser?.features, currentUser?.serverRole),
        [currentUser?.features, currentUser?.serverRole],
    );
    const allowedModes = useMemo<CreateMode[]>(() => {
        const list: CreateMode[] = [];
        if (userFeatures.imageGen) list.push("image");
        if (userFeatures.videoGen) list.push("video");
        if (userFeatures.agent) list.push("agent");
        return list;
    }, [userFeatures.agent, userFeatures.imageGen, userFeatures.videoGen]);
    const [externalPrompt, setExternalPrompt] = useState<{ text: string; nonce: number } | null>(null);
    // 回填被 NodeGenComposer 消费后清空，避免 Agent ↔ 图片/视频切换导致重挂载时重复回填旧提示词
    const handleExternalPromptConsumed = useCallback((nonce: number) => {
        setExternalPrompt((prev) => (prev && prev.nonce === nonce ? null : prev));
    }, []);
    // 默认落「图片」（用户拍板）：进来就是生图表单；Agent 排最后但随时可切。
    // 例外：技能页「使用」写了一次性标记 rasgo:create-open-agent 时直接落 Agent 模式（2026-12-09 方案 A），
    // 输入框预填由技能页写进 agent store 的 prompt。标记在挂载后的 effect 里删（初始化函数保持无副作用）。
    const [mode, setMode] = useState<CreateMode>(() => {
        try { return sessionStorage.getItem(OPEN_AGENT_ONCE_KEY) === "1" ? "agent" : "image"; } catch { return "image"; }
    });
    useEffect(() => {
        try { sessionStorage.removeItem(OPEN_AGENT_ONCE_KEY); } catch { /* ignore */ }
    }, []);
    // Agent 面板是否曾经打开过：初始如果直接落 agent 立刻为 true，否则切到 agent 时在同一次事件里同步置 true
    // （避免原先放 useEffect 慢一帧导致 0px 塌陷）；一旦挂上就与 NodeGenComposer 双向「只藏不卸」，零销毁重建。
    const [agentEverOpened, setAgentEverOpened] = useState(() => mode === "agent");
    const [mediaMode, setMediaMode] = useState<"image" | "video">(() => (mode === "video" ? "video" : "image"));

    const handleModeChange = useCallback((next: CreateMode) => {
        if (!allowedModes.includes(next)) return;
        if (next === "agent") {
            void loadLocalAgentPanel();
            setAgentEverOpened(true);
        } else {
            setMediaMode(next);
        }
        setMode(next);
    }, [allowedModes]);

    useEffect(() => {
        if (!allowedModes.length) return;
        if (!allowedModes.includes(mode)) {
            const fallback = allowedModes[0];
            if (fallback === "agent") {
                void loadLocalAgentPanel();
                setAgentEverOpened(true);
            } else {
                setMediaMode(fallback);
            }
            setMode(fallback);
        }
    }, [allowedModes, mode]);

    // 首屏渲染稳定后静默预热 LocalAgentPanel chunk（不影响首屏 FCP，点击 Agent 时 0ms 瞬切）
    useEffect(() => {
        if (agentEverOpened) return;
        let timer: number | undefined;
        let idleId: number | undefined;
        const warm = () => {
            void loadLocalAgentPanel().catch(() => undefined);
        };
        const win = window as unknown as {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
            cancelIdleCallback?: (id: number) => void;
        };
        timer = window.setTimeout(() => {
            if (typeof win.requestIdleCallback === "function") {
                idleId = win.requestIdleCallback(warm, { timeout: 2000 });
            } else {
                warm();
            }
        }, 1200);
        return () => {
            if (timer !== undefined) window.clearTimeout(timer);
            if (idleId !== undefined && typeof win.cancelIdleCallback === "function") {
                win.cancelIdleCallback(idleId);
            }
        };
    }, [agentEverOpened]);

    // 仅在「已登录 → 登出」切换瞬间重置 Agent 挂载态，避免未登录访客浏览 Agent 时被强制切走。
    const prevAuthRef = useRef(isAuthenticated);
    useEffect(() => {
        const wasAuth = prevAuthRef.current;
        prevAuthRef.current = isAuthenticated;
        if (wasAuth && !isAuthenticated) {
            setAgentEverOpened(false);
        }
    }, [isAuthenticated]);

    const heroText = mode === "agent" ? t("dashboard.heroPromptAgent") : t("dashboard.heroPromptMedia");
    const hasTrailingFullWidthPunct = /[？。！]$/.test(heroText);

    // 返回顶部（与提示词库同款）：创作页整块由 .content.create-view 自身滚动，滚过 400px 才显形
    const scrollRef = useRef<HTMLDivElement>(null);
    const [showBackTop, setShowBackTop] = useState(false);
    const [announcementItems, setAnnouncementItems] = useState<AnnouncementItem[]>([]);
    const [announcementUnreadIds, setAnnouncementUnreadIds] = useState<string[]>([]);
    const [announcementsOpen, setAnnouncementsOpen] = useState(false);
    const [newIdsAtOpen, setNewIdsAtOpen] = useState<string[]>([]);
    const isDark = useThemeStore((state) => state.theme) === "dark";

    useEffect(() => {
        if (!isAuthenticated) {
            setAnnouncementItems([]);
            setAnnouncementUnreadIds([]);
            return;
        }
        let cancelled = false;
        fetchAnnouncements()
            .then((payload) => {
                if (cancelled) return;
                setAnnouncementItems(payload.items || []);
                setAnnouncementUnreadIds(payload.unreadIds || []);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [isAuthenticated]);

    const openAnnouncements = () => {
        setNewIdsAtOpen(announcementUnreadIds);
        setAnnouncementsOpen(true);
        if (announcementUnreadIds.length) {
            setAnnouncementUnreadIds([]);
            markAnnouncementsRead().catch(() => {});
        }
    };

    const handleCreateScroll = (event: UIEvent<HTMLDivElement>) => {
        setShowBackTop(event.currentTarget.scrollTop > 400);
    };
    const backToTop = () => {
        scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    };

    return (
        <div ref={scrollRef} onScroll={handleCreateScroll} className="content create-view">
            {isAuthenticated ? (
                <div className="create-corner-actions">
                    <Tooltip placement="bottom" arrow={{ pointAtCenter: true }} title={t("canvas.announcements.label")}>
                        <button
                            type="button"
                            onClick={openAnnouncements}
                            aria-label={t("canvas.announcements.label")}
                            className="relative grid size-9 cursor-pointer place-items-center rounded-xl border backdrop-blur-md transition hover:opacity-90"
                            style={{
                                background: theme.toolbar.panel,
                                borderColor: theme.toolbar.border,
                                color: theme.toolbar.item,
                            }}
                        >
                            <Bell className="size-4" />
                            {announcementUnreadIds.length > 0 ? (
                                <span
                                    className="absolute right-2 top-2 size-1.5 rounded-full"
                                    style={{
                                        background: "#ef4444",
                                        boxShadow: isDark ? "0 0 0 2px rgba(24,25,30,.9)" : "0 0 0 2px rgba(255,255,255,.9)",
                                    }}
                                />
                            ) : null}
                        </button>
                    </Tooltip>
                </div>
            ) : null}
            <div className="create-stage">
                {/* 顶部：随模式联动的 React Bits BlurText 主标题（图片/视频与 Agent 切换时逐字雾化聚焦） */}
                <section className="create-banner">
                    <BlurText
                        text={heroText}
                        className="create-hero-title"
                        style={{ paddingLeft: hasTrailingFullWidthPunct ? "0.28em" : "0" }}
                    />
                </section>

                {allowedModes.length > 0 ? (
                    <div className="create-agent-embed">
                        {allowedModes.length > 1 ? (
                            <CreateModeSwitch
                                mode={mode}
                                allowedModes={allowedModes}
                                onChange={handleModeChange}
                                onHoverAgent={() => void loadLocalAgentPanel().catch(() => undefined)}
                                theme={theme}
                            />
                        ) : null}
                        {/* 双向「只藏不卸」：Agent 首次点击时同步挂载（配合等高占位卡零塌陷），
                            NodeGenComposer 同样常驻 display:none，切到 Agent 再切回零重建、草稿与参考图不丢。 */}
                        {agentEverOpened && userFeatures.agent ? (
                            <div style={mode === "agent" ? undefined : { display: "none" }}>
                                <Suspense fallback={<ComposerCardFallback theme={theme} />}>
                                    <LocalAgentPanel
                                        embedded
                                        borderless
                                        composerOnly
                                        autoConnect={isAuthenticated}
                                        mentionScope="uploads"
                                        onInterceptSubmit={(prompt) => onSubmit(prompt)}
                                    />
                                </Suspense>
                            </div>
                        ) : null}
                        {userFeatures.imageGen || userFeatures.videoGen ? (
                            <div style={mode !== "agent" ? undefined : { display: "none" }}>
                                <NodeGenComposer
                                    kind={mediaMode}
                                    onSubmit={onSubmitNodeGen}
                                    externalPrompt={externalPrompt}
                                    onExternalPromptConsumed={handleExternalPromptConsumed}
                                />
                            </div>
                        ) : null}
                    </div>
                ) : null}

                {/* 灵感探索区：按需懒加载，不随上方三模式切换变动 */}
                <Suspense fallback={null}>
                    <InspirationStrip
                        onApplyInspiration={(item) => {
                            const text = (item.prompt || "").trim();
                            if (!text) {
                                message.warning(t("dashboard.inspirationEmptyPrompt"));
                                return;
                            }
                            handleModeChange(isVideoPrompt(item) ? "video" : "image");
                            // 成功提示 / 覆盖确认由 NodeGenComposer 消费时给出
                            setExternalPrompt({ text, nonce: Date.now() });
                            scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
                        }}
                    />
                </Suspense>
            </div>

            <BackToTopButton show={showBackTop} onClick={backToTop} className="fixed bottom-6 right-6" />
            <Suspense fallback={null}>
                {announcementsOpen ? (
                    <AnnouncementModal
                        open={announcementsOpen}
                        onClose={() => setAnnouncementsOpen(false)}
                        items={announcementItems}
                        newIds={newIdsAtOpen}
                    />
                ) : null}
            </Suspense>
        </div>
    );
}

function ComposerCardFallback({ theme }: { theme: CanvasTheme }) {
    return (
        <div className="px-2 pb-2 pt-2" aria-hidden="true">
            <div
                className="rasgo-create-composer-card flex min-h-[152px] flex-col justify-between rounded-[24px] px-3 pb-3 pt-3 shadow-[0_4px_16px_rgba(0,0,0,0.05)]"
                style={{ background: theme.toolbar.panel }}
            >
                <div className="min-h-20 px-1 py-1">
                    <div className="h-4 w-40 animate-pulse rounded bg-black/[0.06] dark:bg-white/[0.08]" />
                </div>
                <div className="mt-2 flex h-10 items-center justify-between">
                    <div className="flex items-center gap-2">
                        <div className="size-8 animate-pulse rounded-full bg-black/[0.05] dark:bg-white/[0.07]" />
                        <div className="h-7 w-24 animate-pulse rounded-full bg-black/[0.05] dark:bg-white/[0.07]" />
                    </div>
                    <div className="size-10 animate-pulse rounded-full bg-black/[0.07] dark:bg-white/[0.09]" />
                </div>
            </div>
        </div>
    );
}

// 三模式切换：滑动渐变胶囊（用户定稿：渐变 #5DCBFE→…→#245EFF、容器无描边、420ms 回弹滑动）。
// 结构与动效在 dashboard.css（.create-mode-switch）；渐变是创作页专属强调色，不进 canvasThemes。
// 滑块位置 = 量按钮的 offsetLeft/offsetWidth，只改 transform/width（合成层动画，不重排）；
// 字体加载会改中文宽度，fonts.ready 后重算一次；窗口 resize 同理。
function CreateModeSwitch({
    mode,
    allowedModes,
    onChange,
    onHoverAgent,
    theme,
}: {
    mode: CreateMode;
    allowedModes: CreateMode[];
    onChange: (mode: CreateMode) => void;
    onHoverAgent?: () => void;
    theme: CanvasTheme;
}) {
    const { t } = useTranslation();
    const containerRef = useRef<HTMLDivElement>(null);
    const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
    const allItems: Array<{ key: CreateMode; label: string }> = [
        { key: "image", label: t("dashboard.modeImage") },
        { key: "video", label: t("dashboard.modeVideo") },
        { key: "agent", label: t("dashboard.modeAgent") },
    ];
    const items = allItems.filter((item) => allowedModes.includes(item.key));
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        const sync = () => {
            const index = items.findIndex((item) => item.key === mode);
            const btn = container.querySelectorAll<HTMLButtonElement>("button")[index];
            if (!btn) return;
            setThumb({ x: btn.offsetLeft, w: btn.offsetWidth });
        };
        sync();
        if (document.fonts?.ready) void document.fonts.ready.then(sync);
        window.addEventListener("resize", sync);
        return () => window.removeEventListener("resize", sync);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode]);
    return (
        <div className="flex justify-center pb-2 pt-1">
            <div ref={containerRef} className="create-mode-switch" style={{ background: theme.toolbar.panel }}>
                <span
                    className="cms-thumb"
                    style={{ width: thumb?.w, transform: thumb ? `translateX(${thumb.x}px)` : undefined, opacity: thumb ? 1 : 0 }}
                >
                    {/* key=mode 重挂载触发 pop 落点动画（gradDrift 随之重来，视觉上无感） */}
                    <span key={mode} className="cms-thumb-fill" />
                </span>
                {items.map((item) => {
                    const active = mode === item.key;
                    return (
                        <button
                            key={item.key}
                            type="button"
                            className={active ? "active" : undefined}
                            style={{ color: active ? "#171717" : theme.node.muted, fontWeight: active ? 600 : 500 }}
                            onClick={() => onChange(item.key)}
                            onMouseEnter={item.key === "agent" ? onHoverAgent : undefined}
                            onFocus={item.key === "agent" ? onHoverAgent : undefined}
                            aria-pressed={active}
                        >
                            {item.label}
                        </button>
                    );
                })}
            </div>
        </div>
    );
}