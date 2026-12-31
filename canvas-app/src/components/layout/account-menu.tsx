import { App, Avatar, Dropdown, Modal } from "antd";
import type { ItemType } from "antd/es/menu/interface";
import { ChartColumn, Download, FolderOpen, Key, KeyRound, LogOut, Plug, RefreshCw, ShieldCheck, UserCog, Zap } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { ApiTokenPanel } from "@/components/layout/api-token-panel";
import { ChangePasswordModal } from "@/components/layout/change-password-modal";
import { McpConnectModal } from "@/components/layout/mcp-connect-modal";
import { CreditsPanel } from "@/components/credits/credits-panel";
import { UsageStatsPanel } from "@/components/stats/usage-stats-panel";
import { isAdminUser, parseUserFeatures } from "@/services/api/auth";
import { getDesktopApi, isDesktopMode, runDesktopSync } from "@/lib/desktop";
import { fetchCredits } from "@/services/api/credits";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useConfigStore } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

type AccountMenuProps = {
    /** 画布页顶栏要跟随画布主题取色。 */
    color?: string;
    /** 深浅不同的底色，决定 hover 用黑还是白叠加。 */
    className?: string;
    /** 画布页开启：使用统计以弹窗呈现（只放 UsageStatsPanel，不跳独立页）；首页不传，仍跳 /stats。 */
    statsAsModal?: boolean;
};

/**
 * 账号下拉菜单：显示当前用户 / 修改密码 / 用户管理（仅管理员）/ 退出登录。
 *
 * 顶栏（AppTopNav）与画布顶栏（CanvasTopBar）各挂一份 —— 画布页会把 AppTopNav 整个隐藏，
 * 只挂一处会导致进了画布就没法登出。首页 Dashboard 是全屏自有布局也一样，
 * 它用自己的用户下拉（见 dashboard/index.tsx），但共用同一个改密弹窗。
 */
export function AccountMenu({ color, className, statsAsModal }: AccountMenuProps) {
    const navigate = useNavigate();
    const { message } = App.useApp();
    const user = useUserStore((state) => state.user);
    const logout = useUserStore((state) => state.logout);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [passwordOpen, setPasswordOpen] = useState(false);
    // 积分面板（2026-11-13）：头像下拉里也能进，不只顶栏那个 ⚡。
    const [creditsOpen, setCreditsOpen] = useState(false);
    // PS 插件面板入口（2026-11-17，入口名由「API Token」改为「PS插件」）：第三方客户端接入凭据。
    const [apiTokenOpen, setApiTokenOpen] = useState(false);
    // MCP 接入独立弹窗：Streamable HTTP 端点与一键配置。
    const [mcpOpen, setMcpOpen] = useState(false);
    // 画布页：使用统计改弹窗（statsAsModal 时才用得到；首页仍跳独立页）。
    const [statsOpen, setStatsOpen] = useState(false);

    if (!user) return null;
    const userName = user.displayName || user.username;
    const avatarText = (userName.trim()[0] || "U").toUpperCase();
    const features = parseUserFeatures(user.features, user.serverRole);

    const items: ItemType[] = [
        { key: "user", disabled: true, label: <span className="font-medium">{userName}</span> },
        { type: "divider" },
        { key: "stats", icon: <ChartColumn className="size-4" />, label: "使用统计", onClick: () => (statsAsModal ? setStatsOpen(true) : navigate("/stats")) },
        ...(features.psPlugin
            ? ([
                  { key: "api-token", icon: <Key className="size-4" />, label: "PS插件", onClick: () => setApiTokenOpen(true) },
              ] satisfies ItemType[])
            : []),
        ...(features.mcpAccess
            ? ([
                  { key: "mcp", icon: <Plug className="size-4" />, label: "MCP 接入", onClick: () => setMcpOpen(true) },
              ] satisfies ItemType[])
            : []),
        ...(isDesktopMode()
            ? ([
                  { type: "divider" },
                  {
                      key: "desktop-sync",
                      icon: <RefreshCw className="size-4" />,
                      label: "立即同步",
                      onClick: () => {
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
                      },
                  },
                  {
                      key: "desktop-datadir",
                      icon: <FolderOpen className="size-4" />,
                      label: "数据目录",
                      onClick: () => {
                          void getDesktopApi()?.openDataDir?.();
                      },
                  },
                  {
                      key: "desktop-update",
                      icon: <Download className="size-4" />,
                      label: "检查更新",
                      onClick: () => {
                          void getDesktopApi()?.checkForUpdates?.().then((res) => {
                              if (!res) return;
                              if (res.status === "available") message.info(res.message || "发现新版本");
                              else if (res.status === "error") message.error(res.message || "检查更新失败");
                              else message.success(res.message || "已是最新版本");
                          });
                      },
                  },
              ] satisfies ItemType[])
            : []),
    ];

    return (
        <>
            <Dropdown
                trigger={["click"]}
                placement="bottomRight"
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
                menu={{ items }}
                popupRender={(menu) => (
                    <div className="rounded-[10px] bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10 [&_.ant-dropdown-menu]:!bg-transparent [&_.ant-dropdown-menu]:!p-0 [&_.ant-dropdown-menu]:!shadow-none">
                        {menu}
                        {isAdminUser(user) ? (
                            <div className="mt-1 flex items-center gap-1.5 border-t border-black/[0.06] px-3 py-1.5 text-[11px] text-neutral-400 dark:border-white/[0.08] dark:text-neutral-500">
                                <ShieldCheck className="size-3" />
                                管理员
                            </div>
                        ) : null}
                    </div>
                )}
            >
                <button
                    type="button"
                    className={`flex size-7 shrink-0 items-center justify-center rounded-full p-0 transition ${className || ""}`}
                    style={color ? { color } : undefined}
                    aria-label="账户菜单"
                    title={userName}
                >
                    <Avatar
                        size={24}
                        className="!flex !items-center !justify-center border border-neutral-300 bg-transparent text-[11px] font-semibold text-neutral-800 transition hover:border-neutral-500 dark:border-neutral-700 dark:text-neutral-100"
                    >
                        {avatarText}
                    </Avatar>
                </button>
            </Dropdown>

            <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} />
            <CreditsPanel open={creditsOpen} onClose={() => setCreditsOpen(false)} />
            <ApiTokenPanel open={apiTokenOpen} onClose={() => setApiTokenOpen(false)} />
            <McpConnectModal open={mcpOpen} onClose={() => setMcpOpen(false)} />
            {statsAsModal ? (
                <Modal
                    title={
                        <span className="flex items-center gap-2 text-base font-semibold">
                            <ChartColumn className="size-4" />
                            使用统计
                        </span>
                    }
                    open={statsOpen}
                    onCancel={() => setStatsOpen(false)}
                    footer={null}
                    width="min(1040px, 94vw)"
                    centered
                    destroyOnHidden
                >
                    <div className="max-h-[76vh] overflow-y-auto border-t border-neutral-200 px-1 pb-1 pt-4 dark:border-neutral-800">
                        <UsageStatsPanel />
                    </div>
                </Modal>
            ) : null}
        </>
    );
}
