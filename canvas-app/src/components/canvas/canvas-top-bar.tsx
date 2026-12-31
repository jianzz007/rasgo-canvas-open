import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Bot, ChevronDown, FileStack, PanelLeftClose, PanelLeftOpen, Pencil } from "lucide-react";
import { Dropdown, Tooltip } from "antd";
import type { ItemType } from "antd/es/menu/interface";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { AccountMenu } from "@/components/layout/account-menu";
import { ModelSetupBanner } from "@/components/layout/model-setup-guide";
import { CreditsPanel } from "@/components/credits/credits-panel";
import { CreditSymbol } from "@/constant/credits";
import { parseUserFeatures } from "@/services/api/auth";
import { useCanvasSidePanelStore } from "@/stores/use-canvas-side-panel-store";
import { useConfigStore } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

export function CanvasTopBar({
    title,
    titleDraft,
    isTitleEditing,
    onTitleDraftChange,
    onStartTitleEditing,
    onFinishTitleEditing,
    onCancelTitleEditing,
    onHome,
    agentOpen,
    compactAgentStatus,
    onToggleAgent,
    onOpenTemplates,
    saveStatus,
}: {
    title: string;
    titleDraft: string;
    isTitleEditing: boolean;
    onTitleDraftChange: (value: string) => void;
    onStartTitleEditing: () => void;
    onFinishTitleEditing: () => void;
    onCancelTitleEditing: () => void;
    onHome: () => void;
    onOpenPlugins?: () => void;
    agentOpen: boolean;
    compactAgentStatus: { connected: boolean; enabled: boolean; activity: string };
    onToggleAgent: () => void;
    onOpenTemplates: () => void;
    saveStatus?: { status: "idle" | "saving" | "saved" | "error"; savedAt?: string };
}) {
    const colorTheme = useThemeStore((state) => state.theme);
    const { t } = useTranslation();
    const theme = canvasThemes[colorTheme];
    const titleRef = useRef<HTMLDivElement>(null);
    const [titleMenuOpen, setTitleMenuOpen] = useState(false);
    const [panelTipOpen, setPanelTipOpen] = useState(false);
    const [agentTipOpen, setAgentTipOpen] = useState(false);
    // 积分（2026-11-13 一期）：顶栏数字可点，打开面板看余额/兑换/消耗明细。
    // 注意这里是**真正在用的顶栏**（AppTopNav 在画布页被隐藏，UserStatusActions 是 fork 遗留的死组件）。
    const [creditsOpen, setCreditsOpen] = useState(false);
    const currentUser = useUserStore((state) => state.user);
    const userFeatures = parseUserFeatures(currentUser?.features, currentUser?.serverRole);
    const sidePanelOpen = useCanvasSidePanelStore((state) => state.panelOpen);
    const toggleSidePanel = useCanvasSidePanelStore((state) => state.togglePanel);
    // 桥接模式关闭时整个连接状态入口都不该出现（不存在「本机桥接」这回事，只走画布模型引擎）。
    const bridgeEnabled = useConfigStore((state) => state.config.bridgeModeEnabled !== false);

    // 与底部 CanvasToolbar / CanvasZoomControls 完全同源的悬浮胶囊样式。
    const dockStyle = {
        background: theme.toolbar.panel,
        borderColor: theme.toolbar.border,
        color: theme.toolbar.item,
        boxShadow:
            colorTheme === "dark"
                ? "0 18px 45px rgba(0,0,0,.32), inset 0 1px 0 rgba(255,255,255,.07)"
                : "0 16px 40px rgba(23,23,23,.10), inset 0 1px 0 rgba(255,255,255,.85)",
    };
    const activeStyle = { background: theme.toolbar.activeBg, color: theme.toolbar.activeText };
    const isDark = colorTheme === "dark";
    const hoverBtnClass = "transition hover:bg-black/5 hover:text-neutral-900 dark:hover:bg-white/10 dark:hover:text-neutral-100";

    const savedTimeText = saveStatus?.savedAt
        ? new Date(saveStatus.savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : "";
    const saveStatusTooltip =
        saveStatus?.status === "error"
            ? "同步失败，稍后重试"
            : saveStatus?.status === "saving"
              ? "保存中…"
              : savedTimeText
                ? `已保存 ${savedTimeText}`
                : "已保存";

    const agentTooltip = agentOpen
        ? "收起 Agent"
        : bridgeEnabled && compactAgentStatus.connected
          ? "Agent · 已连接"
          : "Agent";

    const titleMenuItems: ItemType[] = [
        {
            key: "rename",
            icon: <Pencil className="size-3.5" />,
            label: "重命名画布",
            onClick: () => {
                setTitleMenuOpen(false);
                onStartTitleEditing();
            },
        },
        { type: "divider" },
        {
            key: "save-info",
            disabled: true,
            label: (
                <span className="flex items-center justify-between gap-4 text-xs tabular-nums">
                    <span className="inline-flex items-center gap-1.5">
                        <span
                            className={`size-1.5 rounded-full ${
                                saveStatus?.status === "saving"
                                    ? "animate-pulse bg-amber-400"
                                    : saveStatus?.status === "error"
                                      ? "bg-red-500"
                                      : "bg-emerald-500"
                            }`}
                        />
                        {saveStatus?.status === "saving"
                            ? "保存中"
                            : saveStatus?.status === "error"
                              ? "未同步"
                              : "已保存"}
                    </span>
                    {savedTimeText ? <span className="opacity-70">{savedTimeText}</span> : null}
                </span>
            ),
        },
    ];

    useEffect(() => {
        if (!isTitleEditing) return;
        const close = (event: PointerEvent) => {
            if (!titleRef.current?.contains(event.target as Node)) onFinishTitleEditing();
        };
        document.addEventListener("pointerdown", close, true);
        return () => document.removeEventListener("pointerdown", close, true);
    }, [isTitleEditing, onFinishTitleEditing]);

    return (
        <>
            {/* 原方案 A：双岛悬浮胶囊，完全复用底部 Dock 的 h-11 / rounded-xl / backdrop-blur-xl 体系，
                中间完全透空无渐变遮罩，避免节点穿顶时出现灰脏过渡。 */}
            <div className="@container/topbar pointer-events-none absolute left-0 right-0 top-0 z-50">
                <div className="flex items-start justify-between gap-2 px-3 pt-3 @[560px]/topbar:px-5 @[560px]/topbar:pt-5">
                {/* 左岛：侧栏开关 | 返回首页 + 画布标题 ▾ + 极简保存状态点 */}
                <div
                    className="pointer-events-auto flex h-11 min-w-0 items-center gap-1 rounded-xl border px-1.5 backdrop-blur-xl"
                    style={dockStyle}
                >
                    {/* key 随开合切换，点击时立即卸载旧提示框，避免面板水平滑动期间残影停留在旧坐标或中途改文案 */}
                    <Tooltip
                        key={sidePanelOpen ? "panel-open" : "panel-closed"}
                        title={sidePanelOpen ? t("canvas.collapsePanel") : t("canvas.expandPanel")}
                        placement="bottomLeft"
                        open={panelTipOpen}
                        onOpenChange={setPanelTipOpen}
                    >
                        <button
                            type="button"
                            onClick={() => {
                                setPanelTipOpen(false);
                                toggleSidePanel();
                            }}
                            aria-label={sidePanelOpen ? t("canvas.collapsePanel") : t("canvas.expandPanel")}
                            className={`grid size-8 shrink-0 place-items-center rounded-lg ${sidePanelOpen ? "" : hoverBtnClass}`}
                            style={sidePanelOpen ? activeStyle : { color: theme.toolbar.item }}
                        >
                            {sidePanelOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
                        </button>
                    </Tooltip>

                    <span className="mx-1 h-5 w-px shrink-0" style={{ background: theme.toolbar.border }} />

                    <Tooltip title={t("canvas.backToHome")}>
                        <button
                            type="button"
                            onClick={onHome}
                            aria-label={t("canvas.backToHome")}
                            className={`grid size-8 shrink-0 place-items-center rounded-lg ${hoverBtnClass}`}
                            style={{ color: theme.toolbar.item }}
                        >
                            <ArrowLeft className="size-4" />
                        </button>
                    </Tooltip>

                    <div ref={titleRef} className="flex min-w-0 items-center gap-1 pr-1">
                        {isTitleEditing ? (
                            <input
                                autoFocus
                                value={titleDraft}
                                onChange={(event) => onTitleDraftChange(event.target.value)}
                                onBlur={onFinishTitleEditing}
                                onKeyDown={(event) => {
                                    if (event.key === "Enter") onFinishTitleEditing();
                                    if (event.key === "Escape") onCancelTitleEditing();
                                }}
                                className="h-8 min-w-0 max-w-[200px] flex-1 rounded-lg bg-black/[0.05] px-2 text-left text-sm font-semibold tracking-tight outline-none dark:bg-white/[0.08]"
                                style={{ color: theme.node.text }}
                            />
                        ) : (
                            <Dropdown
                                open={titleMenuOpen}
                                onOpenChange={setTitleMenuOpen}
                                trigger={["click"]}
                                placement="bottomLeft"
                                menu={{ items: titleMenuItems }}
                                popupRender={(menu) => (
                                    <div className="min-w-[180px] rounded-[10px] bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10 [&_.ant-dropdown-menu]:!bg-transparent [&_.ant-dropdown-menu]:!p-0 [&_.ant-dropdown-menu]:!shadow-none">
                                        {menu}
                                    </div>
                                )}
                            >
                                <button
                                    type="button"
                                    className={`group inline-flex h-8 min-w-0 items-center gap-1 rounded-lg px-2 text-left text-sm font-semibold tracking-tight ${hoverBtnClass}`}
                                    style={{ color: theme.node.text }}
                                    onDoubleClick={(event) => {
                                        event.stopPropagation();
                                        setTitleMenuOpen(false);
                                        onStartTitleEditing();
                                    }}
                                    title={t("canvas.renameHint")}
                                >
                                    <span className="min-w-0 max-w-[124px] truncate @[680px]/topbar:max-w-[220px]">
                                        {title}
                                    </span>
                                    <ChevronDown className="size-3.5 shrink-0 opacity-45 transition group-hover:opacity-80" />
                                </button>
                            </Dropdown>
                        )}

                        <Tooltip title={saveStatusTooltip}>
                            <span
                                aria-label={saveStatusTooltip}
                                className={`inline-flex shrink-0 items-center gap-1 rounded-full text-xs font-medium leading-none tabular-nums ${
                                    saveStatus?.status === "error"
                                        ? "bg-red-500/12 px-2 py-1 text-red-500"
                                        : saveStatus?.status === "saving"
                                          ? "px-1.5 py-0.5 text-amber-600 dark:text-amber-400"
                                          : "size-4 justify-center"
                                }`}
                            >
                                <span
                                    className={`size-1.5 rounded-full ${
                                        saveStatus?.status === "saving"
                                            ? "animate-pulse bg-amber-400"
                                            : saveStatus?.status === "error"
                                              ? "bg-red-500"
                                              : "bg-emerald-500"
                                    }`}
                                />
                                {saveStatus?.status === "saving" ? (
                                    <span>保存中</span>
                                ) : saveStatus?.status === "error" ? (
                                    <span>未同步</span>
                                ) : null}
                            </span>
                        </Tooltip>
                    </div>
                </div>

                {/* 右组：工具与账户岛 + 独立同高 Agent 岛（开启态复用 activeStyle，不做黑白反色） */}
                <div className="pointer-events-auto flex shrink-0 items-center gap-2">
                    <div
                        className="flex h-11 items-center gap-1 rounded-xl border px-1.5 backdrop-blur-xl"
                        style={dockStyle}
                    >
                        {/* 标题下拉已移除「工作流模板」，此处常驻保留（窄屏仅占 32px，避免无入口）。 */}
                        <Tooltip title={t("canvas.workflowTemplates.menuLabel")}>
                            <button
                                type="button"
                                onClick={onOpenTemplates}
                                aria-label={t("canvas.workflowTemplates.menuLabel")}
                                className={`grid size-8 shrink-0 place-items-center rounded-lg ${hoverBtnClass}`}
                                style={{ color: theme.toolbar.item }}
                            >
                                <FileStack className="size-4" />
                            </button>
                        </Tooltip>
                        <span className="mx-0.5 hidden h-5 w-px shrink-0 @[460px]/topbar:block" style={{ background: theme.toolbar.border }} />

                        {false && currentUser ? (
                            <Tooltip title="积分明细">
                                <button
                                    type="button"
                                    onClick={() => setCreditsOpen(true)}
                                    aria-label="积分"
                                    className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs font-medium tabular-nums ${hoverBtnClass}`}
                                    style={{ color: theme.node.text }}
                                >
                                    <CreditSymbol className="text-sm leading-none opacity-85" />
                                    <span className="hidden @[620px]/topbar:inline">
                                        {(currentUser?.credits ?? 0).toLocaleString()}
                                    </span>
                                </button>
                            </Tooltip>
                        ) : null}

                        {/* 画布页会隐藏 AppTopNav，账号入口必须在这里再挂一份，否则进了画布无法登出。 */}
                        <div className="grid size-8 shrink-0 place-items-center">
                            <AccountMenu color={theme.node.text} className="hover:bg-black/5 dark:hover:bg-white/10" statsAsModal />
                        </div>
                    </div>

                    {/* key 随开合切换，点击时立即卸载旧提示框；固定 bottomRight 避免贴视口右缘时二次左挪 */}
                    {userFeatures.agent ? (
                        <Tooltip
                            key={agentOpen ? "agent-open" : "agent-closed"}
                            title={agentTooltip}
                            placement="bottomRight"
                            open={agentTipOpen}
                            onOpenChange={setAgentTipOpen}
                        >
                            <button
                                type="button"
                                onClick={() => {
                                    setAgentTipOpen(false);
                                    onToggleAgent();
                                }}
                                aria-label="Agent"
                                aria-pressed={agentOpen}
                                className={`inline-flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border px-3 text-sm font-medium backdrop-blur-xl transition ${
                                    agentOpen ? "" : hoverBtnClass
                                }`}
                                style={{
                                    ...dockStyle,
                                    ...(agentOpen ? activeStyle : { color: theme.node.text }),
                                }}
                            >
                                <Bot className="size-4 shrink-0" />
                                <span className="hidden @[580px]/topbar:inline">Agent</span>
                                {bridgeEnabled && compactAgentStatus.connected ? (
                                    <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                                ) : null}
                            </button>
                        </Tooltip>
                    ) : null}
                </div>
                </div>
            </div>
            <ModelSetupBanner floating />
            <CreditsPanel open={creditsOpen} onClose={() => setCreditsOpen(false)} />
        </>
    );
}
