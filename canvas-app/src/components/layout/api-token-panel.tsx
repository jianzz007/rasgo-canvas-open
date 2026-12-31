import { App, Button, Collapse, Modal, Popconfirm, Tag } from "antd";
import { Check, Copy, Download, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { fetchCurrentUser, generateApiToken, revokeOwnApiToken } from "@/services/api/auth";
import { useUserStore } from "@/stores/use-user-store";

const PS_PLUGIN_DOWNLOAD_URL = "/api/downloads/ps-plugin-installer.zip";
const UXP_DEVTOOL_URL = "https://www.adobe.com/download/uxp-developer-tools";

/**
 * 服务地址判定：本机环回域名用 localhost:3330（UXP 对 IP:端口匹配不稳定），
 * 其余域名直接沿用当前站点 origin（如 https://rasgoai.top）。
 */
function resolveDeployment(): { serverUrl: string } {
    const host = window.location.hostname;
    const isTest = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    return { serverUrl: isTest ? "http://localhost:3230" : window.location.origin };
}

function StepBadge({ index }: { index: number }) {
    return (
        <span className="grid size-5 shrink-0 place-items-center rounded-full bg-neutral-900 text-[11px] font-semibold leading-none text-white dark:bg-neutral-100 dark:text-neutral-900">
            {index}
        </span>
    );
}

/**
 * 个人 API Token 面板（入口名「PS插件」）：
 * 直观呈现「下载 → 解压双击 → 填 Token」三步，下载按钮前置、排障提示折叠收起。
 */
export function ApiTokenPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
    const { message } = App.useApp();
    const patchUser = useUserStore((state) => state.patchUser);
    const deployment = resolveDeployment();
    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [busy, setBusy] = useState(false);
    const [generated, setGenerated] = useState<string | null>(null);
    const [copiedUrl, setCopiedUrl] = useState(false);
    const [copiedToken, setCopiedToken] = useState(false);

    const reloadStatus = useCallback(async () => {
        try {
            const current = await fetchCurrentUser();
            setEnabled(current.apiTokenEnabled);
            patchUser(current);
        } catch {
            setEnabled(null);
        }
    }, [patchUser]);

    useEffect(() => {
        if (open) {
            void reloadStatus();
        } else {
            setGenerated(null);
            setCopiedUrl(false);
            setCopiedToken(false);
        }
    }, [open, reloadStatus]);

    const handleGenerate = async () => {
        setBusy(true);
        try {
            const data = await generateApiToken();
            setGenerated(data.token);
            setCopiedToken(false);
            setEnabled(true);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "生成失败");
        } finally {
            setBusy(false);
        }
    };

    const handleRevoke = async () => {
        setBusy(true);
        try {
            await revokeOwnApiToken();
            setEnabled(false);
            message.success("已撤销");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "撤销失败");
        } finally {
            setBusy(false);
        }
    };

    const copyText = async (text: string, onSuccess: () => void) => {
        try {
            await navigator.clipboard.writeText(text);
            onSuccess();
            message.success("已复制");
        } catch {
            message.error("复制失败，请手动复制");
        }
    };

    return (
        <>
            <Modal
                title="PS 插件"
                open={open}
                width={480}
                onCancel={onClose}
                centered
                footer={
                    <div className="flex items-center justify-end gap-2">
                        {enabled ? (
                            <Popconfirm
                                title="撤销 Token？"
                                description="撤销后旧 Token 立即失效，不可恢复。"
                                okText="撤销"
                                okButtonProps={{ danger: true }}
                                cancelText="取消"
                                onConfirm={() => void handleRevoke()}
                            >
                                <Button danger disabled={busy}>
                                    撤销
                                </Button>
                            </Popconfirm>
                        ) : null}
                        <Button type="primary" loading={busy} onClick={() => void handleGenerate()}>
                            {enabled ? "重置 Token" : "生成 Token"}
                        </Button>
                    </div>
                }
            >
                <div className="space-y-4 pt-1">
                    {/* 三步安装流程：一眼看懂，下载直达 */}
                    <div className="space-y-2.5 rounded-xl border border-black/[0.07] bg-black/[0.02] p-3.5 dark:border-white/[0.08] dark:bg-white/[0.03]">
                        <div className="flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-2.5">
                                <StepBadge index={1} />
                                <span className="text-[13px] font-medium text-neutral-800 dark:text-neutral-100">
                                    下载安装包并解压
                                </span>
                            </div>
                            <Button
                                type="primary"
                                size="small"
                                icon={<Download className="size-3.5" />}
                                href={PS_PLUGIN_DOWNLOAD_URL}
                            >
                                下载插件
                            </Button>
                        </div>

                        <div className="flex items-start gap-2.5">
                            <StepBadge index={2} />
                            <div className="min-w-0 space-y-1 text-[13px] leading-5 text-neutral-700 dark:text-neutral-200">
                                <div className="font-medium">双击文件夹内的安装脚本</div>
                                <div className="flex flex-wrap items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400">
                                    <code className="rounded bg-black/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-neutral-700 dark:bg-white/[0.08] dark:text-neutral-200">
                                        Win: install-plugin.cmd
                                    </code>
                                    <code className="rounded bg-black/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-neutral-700 dark:bg-white/[0.08] dark:text-neutral-200">
                                        Mac: install-plugin.command
                                    </code>
                                </div>
                            </div>
                        </div>

                        <div className="flex items-start gap-2.5">
                            <StepBadge index={3} />
                            <div className="min-w-0 space-y-0.5 text-[13px] leading-5 text-neutral-700 dark:text-neutral-200">
                                <div className="font-medium">重启 PS 并填入下方 Token</div>
                                <div className="text-xs text-neutral-500 dark:text-neutral-400">
                                    增效工具 → Rasgo 生图 → 设置，测试连接即可使用
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* 连接信息卡片 */}
                    <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.07] bg-white dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.02]">
                        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                            <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">Token 状态</span>
                            {enabled === null ? (
                                <Tag className="!m-0">查询中…</Tag>
                            ) : enabled ? (
                                <Tag color="green" className="!m-0">已启用</Tag>
                            ) : (
                                <Tag className="!m-0">未启用</Tag>
                            )}
                        </div>
                        <div className="flex items-center gap-2 px-3.5 py-2">
                            <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">服务地址</span>
                            <code className="min-w-0 flex-1 truncate font-mono text-xs text-neutral-700 dark:text-neutral-200">
                                {deployment.serverUrl}
                            </code>
                            <Button
                                size="small"
                                type="text"
                                icon={copiedUrl ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                                onClick={() =>
                                    void copyText(deployment.serverUrl, () => {
                                        setCopiedUrl(true);
                                        window.setTimeout(() => setCopiedUrl(false), 1800);
                                    })
                                }
                            >
                                {copiedUrl ? "已复制" : "复制"}
                            </Button>
                        </div>
                    </div>

                    {/* 常见问题（默认折叠，仅保留真正用到的提示） */}
                    <Collapse
                        ghost
                        size="small"
                        className="[&_.ant-collapse-header]:!px-1 [&_.ant-collapse-content-box]:!px-1 [&_.ant-collapse-content-box]:!pt-0"
                        items={[
                            {
                                key: "faq",
                                label: <span className="text-xs font-medium text-neutral-500 dark:text-neutral-400">安装遇到问题？</span>,
                                children: (
                                    <div className="space-y-2 text-xs leading-5 text-neutral-500 dark:text-neutral-400">
                                        <div>
                                            <span className="font-medium text-neutral-700 dark:text-neutral-200">Mac 提示无法打开：</span>
                                            在文件上右键 → 打开一次（或去「系统设置 → 隐私与安全性」点「仍要打开」）。
                                        </div>
                                        <div>
                                            <span className="font-medium text-neutral-700 dark:text-neutral-200">PS 中找不到插件：</span>
                                            完全退出 PS（Mac 按 <code className="font-mono">⌘Q</code>）后重开，在「增效工具」或「窗口 → 扩展」中查找。
                                        </div>
                                        <div>
                                            <span className="font-medium text-neutral-700 dark:text-neutral-200">更新新版本：</span>
                                            下载新包解压后再双击一次即可，无需重新配置。
                                        </div>
                                        <div className="pt-0.5">
                                            <a
                                                href={UXP_DEVTOOL_URL}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="inline-flex items-center gap-1 text-neutral-600 underline-offset-2 hover:underline dark:text-neutral-300"
                                            >
                                                <span>UXP Developer Tool（备用安装方式）</span>
                                                <ExternalLink className="size-3" />
                                            </a>
                                        </div>
                                    </div>
                                ),
                            },
                        ]}
                    />
                </div>
            </Modal>

            <Modal
                title="Token 已生成"
                open={generated !== null}
                width={440}
                centered
                closable={false}
                maskClosable={false}
                keyboard={false}
                footer={
                    <div className="flex items-center justify-end gap-2">
                        <Button
                            icon={copiedToken ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                            onClick={() =>
                                generated &&
                                void copyText(generated, () => {
                                    setCopiedToken(true);
                                    window.setTimeout(() => setCopiedToken(false), 1800);
                                })
                            }
                        >
                            {copiedToken ? "已复制" : "复制"}
                        </Button>
                        <Button type="primary" onClick={() => setGenerated(null)}>
                            我已保存
                        </Button>
                    </div>
                }
            >
                <div className="flex flex-col gap-2.5 pt-1">
                    <code className="block break-all rounded-lg border border-black/[0.08] bg-neutral-100 px-3 py-2.5 font-mono text-xs text-neutral-900 dark:border-white/[0.1] dark:bg-neutral-800 dark:text-neutral-100">
                        {generated}
                    </code>
                    <p className="m-0 text-xs text-red-500">明文仅显示一次，关闭后无法再次查看。</p>
                </div>
            </Modal>
        </>
    );
}
