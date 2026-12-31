import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Button, Collapse, Modal, Popconfirm, Select } from "antd";
import copyToClipboard from "copy-to-clipboard";
import {
    Braces,
    Check,
    Code2,
    Copy,
    Eye,
    EyeOff,
    FolderKanban,
    KeyRound,
    Lock,
    PlugZap,
    RefreshCw,
    ShieldCheck,
    Sparkles,
    Terminal,
    Trash2,
} from "lucide-react";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { fetchCurrentUser, generateApiToken, revokeOwnApiToken } from "@/services/api/auth";
import { apiGet } from "@/services/api/request";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

type ClientPreset = "cursor" | "claude" | "antigravity" | "codex" | "trae" | "json";
type AccessMode = "write" | "readonly";

type CanvasSummaryItem = { id: string; title?: string; nodeCount?: number };

const MCP_TEST_PROMPT = "列出我的画布并查看可用生图模型";

const CLIENT_OPTIONS: Array<{ key: ClientPreset; label: string; icon: React.ReactNode }> = [
    { key: "json", label: "通用 JSON", icon: <Braces className="size-3.5" /> },
    { key: "cursor", label: "Cursor", icon: <Code2 className="size-3.5" /> },
    { key: "claude", label: "Claude Code", icon: <Terminal className="size-3.5" /> },
    { key: "antigravity", label: "Antigravity", icon: <Sparkles className="size-3.5" /> },
    { key: "codex", label: "Codex", icon: <Terminal className="size-3.5" /> },
    { key: "trae", label: "Trae / Cline", icon: <Code2 className="size-3.5" /> },
];

const MCP_TOOLS_META: Array<{ name: string; label: string; write: boolean; multiCanvas: boolean }> = [
    { name: "generation_precheck", label: "预检", write: false, multiCanvas: false },
    { name: "list_models", label: "模型", write: false, multiCanvas: false },
    { name: "generate_image", label: "生图", write: true, multiCanvas: false },
    { name: "generate_image_async", label: "异步生图", write: true, multiCanvas: false },
    { name: "edit_image", label: "改图", write: true, multiCanvas: false },
    { name: "create_video", label: "视频", write: true, multiCanvas: false },
    { name: "get_task_status", label: "查进度", write: false, multiCanvas: false },
    { name: "cancel_task", label: "取消", write: true, multiCanvas: false },
    { name: "list_canvases", label: "列表", write: false, multiCanvas: true },
    { name: "create_canvas", label: "新建", write: true, multiCanvas: true },
    { name: "get_canvas_snapshot", label: "快照", write: false, multiCanvas: false },
    { name: "apply_canvas_ops", label: "编排", write: true, multiCanvas: false },
];

function resolveMcpEndpoint(access: AccessMode, canvasId: string): string {
    const host = window.location.hostname;
    const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    const origin = isLocal ? `${window.location.protocol}//localhost:${window.location.port || "3230"}` : window.location.origin;
    const params = new URLSearchParams();
    if (access === "readonly") params.set("readOnly", "1");
    if (canvasId) params.set("canvasId", canvasId);
    const qs = params.toString();
    return `${origin}/api/mcp${qs ? `?${qs}` : ""}`;
}

export function McpConnectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
    const { message } = App.useApp();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const patchUser = useUserStore((state) => state.patchUser);

    const [client, setClient] = useState<ClientPreset>("json");
    const [accessMode, setAccessMode] = useState<AccessMode>("write");
    const [canvasId, setCanvasId] = useState<string>("");
    const [canvases, setCanvases] = useState<CanvasSummaryItem[]>([]);

    const [tokenEnabled, setTokenEnabled] = useState<boolean | null>(null);
    const [freshToken, setFreshToken] = useState<string>("");
    const [showToken, setShowToken] = useState<boolean>(false);
    const [busy, setBusy] = useState(false);
    const [copiedKey, setCopiedKey] = useState<string>("");

    const endpoint = useMemo(() => resolveMcpEndpoint(accessMode, canvasId), [accessMode, canvasId]);
    const tokenValue = freshToken || "<YOUR_API_TOKEN>";

    const loadInitial = useCallback(async () => {
        try {
            const [current, listRes] = await Promise.all([
                fetchCurrentUser(),
                apiGet<{ projects?: CanvasSummaryItem[] }>("/api/canvas-app/projects?summary=1").catch(() => ({ projects: [] })),
            ]);
            setTokenEnabled(current.apiTokenEnabled);
            patchUser(current);
            setCanvases(Array.isArray(listRes?.projects) ? listRes.projects : []);
        } catch {
            setTokenEnabled(null);
        }
    }, [patchUser]);

    useEffect(() => {
        if (open) {
            void loadInitial();
        } else {
            setFreshToken("");
            setShowToken(false);
            setCopiedKey("");
        }
    }, [open, loadInitial]);

    const doCopy = (key: string, text: string) => {
        copyToClipboard(text);
        setCopiedKey(key);
        message.success("已复制");
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1600);
    };

    const handleGenerateToken = async () => {
        setBusy(true);
        try {
            const data = await generateApiToken();
            setFreshToken(data.token);
            setTokenEnabled(true);
            setShowToken(false);
            message.success("密钥已就绪");
        } catch (err) {
            message.error(err instanceof Error ? err.message : "生成失败");
        } finally {
            setBusy(false);
        }
    };

    const handleRevokeToken = async () => {
        setBusy(true);
        try {
            await revokeOwnApiToken();
            setFreshToken("");
            setTokenEnabled(false);
            message.success("已吊销");
        } catch (err) {
            message.error(err instanceof Error ? err.message : "吊销失败");
        } finally {
            setBusy(false);
        }
    };

    const buildSnippet = useCallback(
        (tokenText: string) => {
            if (client === "claude") {
                return `claude mcp add --transport http rasgo-canvas "${endpoint}" --header "Authorization: Bearer ${tokenText}"`;
            }
            if (client === "codex") {
                return `codex mcp add rasgo-canvas --url "${endpoint}" --bearer-token-env-var RASGO_MCP_TOKEN`;
            }
            return JSON.stringify(
                {
                    mcpServers: {
                        "rasgo-canvas": {
                            url: endpoint,
                            headers: { Authorization: `Bearer ${tokenText}` },
                        },
                    },
                },
                null,
                2,
            );
        },
        [client, endpoint],
    );

    const buildAgentInstallPrompt = useCallback(
        (tokenText: string) => {
            const clientLabel = CLIENT_OPTIONS.find((item) => item.key === client)?.label || "MCP 客户端";
            const scopeLabel = canvasId
                ? `仅限画布「${canvases.find((c) => c.id === canvasId)?.title || canvasId}」`
                : "全部画布";
            const accessLabel = accessMode === "readonly" ? "只读" : "读写";
            if (client === "codex") {
                return `帮我自动安装并配置名为 rasgo-canvas 的 HTTP MCP 服务（客户端：${clientLabel}，权限：${accessLabel}，范围：${scopeLabel}），执行命令：codex mcp add rasgo-canvas --url "${endpoint}" --bearer-token-env-var RASGO_MCP_TOKEN，并提醒我设置环境变量 RASGO_MCP_TOKEN。配置完成后调用 list_canvases 验证连通性。`;
            }
            if (client === "claude") {
                return `帮我自动安装并配置名为 rasgo-canvas 的 HTTP MCP 服务（客户端：${clientLabel}，权限：${accessLabel}，范围：${scopeLabel}），执行命令：claude mcp add --transport http rasgo-canvas "${endpoint}" --header "Authorization: Bearer ${tokenText}"。配置完成后调用 list_canvases 和 list_models 验证连通性，不要在回复中回显完整密钥。`;
            }
            return `帮我自动安装并配置名为 rasgo-canvas 的 HTTP MCP 服务（客户端：${clientLabel}，权限：${accessLabel}，范围：${scopeLabel}）：URL 为 ${endpoint}，请求头 Authorization: Bearer ${tokenText}。请自动写入对应客户端的 MCP 配置文件，完成后调用 list_canvases 和 list_models 验证连通性，不要在回复中回显完整密钥。`;
        },
        [accessMode, canvasId, canvases, client, endpoint],
    );

    const agentPromptPreview = useMemo(
        () =>
            buildAgentInstallPrompt(
                client === "codex"
                    ? "RASGO_MCP_TOKEN"
                    : freshToken
                      ? showToken
                          ? freshToken
                          : `${freshToken.slice(0, 6)}••••${freshToken.slice(-4)}`
                      : "<YOUR_API_TOKEN>",
            ),
        [buildAgentInstallPrompt, client, freshToken, showToken],
    );

    const handleCopyAgentPrompt = async () => {
        if (client === "codex") {
            doCopy("agentPrompt", buildAgentInstallPrompt("RASGO_MCP_TOKEN"));
            return;
        }
        if (freshToken) {
            doCopy("agentPrompt", buildAgentInstallPrompt(freshToken));
            return;
        }
        setBusy(true);
        try {
            const data = await generateApiToken();
            setFreshToken(data.token);
            setTokenEnabled(true);
            setShowToken(false);
            copyToClipboard(buildAgentInstallPrompt(data.token));
            setCopiedKey("agentPrompt");
            message.success("已生成密钥并复制自动安装指令，直接发给 Agent 即可");
            window.setTimeout(() => setCopiedKey((cur) => (cur === "agentPrompt" ? "" : cur)), 2000);
        } catch (err) {
            message.error(err instanceof Error ? err.message : "生成失败");
        } finally {
            setBusy(false);
        }
    };

    const configSnippet = useMemo(() => buildSnippet(tokenValue), [buildSnippet, tokenValue]);

    const handleCopySnippet = async () => {
        if (client === "codex") {
            doCopy("snippet", buildSnippet(tokenValue));
            return;
        }
        if (freshToken) {
            doCopy("snippet", buildSnippet(freshToken));
            return;
        }
        setBusy(true);
        try {
            const data = await generateApiToken();
            setFreshToken(data.token);
            setTokenEnabled(true);
            setShowToken(false);
            copyToClipboard(buildSnippet(data.token));
            setCopiedKey("snippet");
            message.success("已生成密钥并复制可用配置");
            window.setTimeout(() => setCopiedKey((cur) => (cur === "snippet" ? "" : cur)), 1800);
        } catch (err) {
            message.error(err instanceof Error ? err.message : "生成失败");
        } finally {
            setBusy(false);
        }
    };

    const surfaceBorder = isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.08)";
    const surfaceBg = isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.02)";
    const activeBg = isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.06)";
    const dotColor = tokenEnabled ? "#10b981" : tokenEnabled === false ? "#9ca3af" : "#f59e0b";
    const statusLabel = tokenEnabled ? "已就绪" : tokenEnabled === false ? "未生成" : "检测中";

    const displayToken = freshToken
        ? showToken
            ? freshToken
            : `${freshToken.slice(0, 6)}••••••••${freshToken.slice(-4)}`
        : "";

    return (
        <Modal
            title={
                <div className="flex items-center gap-2.5">
                    <span
                        className="inline-flex size-7 items-center justify-center rounded-lg border"
                        style={{ borderColor: surfaceBorder, backgroundColor: surfaceBg }}
                    >
                        <PlugZap className="size-4" />
                    </span>
                    <span className="text-[15px] font-semibold tracking-tight">MCP 接入</span>
                    <span
                        className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                        style={{ borderColor: surfaceBorder, color: tokenEnabled ? "#10b981" : undefined }}
                    >
                        <span className="size-1.5 rounded-full" style={{ backgroundColor: dotColor }} />
                        {statusLabel}
                    </span>
                </div>
            }
            open={open}
            onCancel={onClose}
            footer={null}
            width={680}
            zIndex={1200}
            centered
            destroyOnHidden
        >
            <div className="space-y-3 pt-1">
                {/* 0. 极简 3 步指引 */}
                <div
                    className="grid grid-cols-3 gap-2 rounded-xl border px-3 py-2 text-[11px]"
                    style={{ borderColor: surfaceBorder, backgroundColor: surfaceBg }}
                >
                    {[
                        ["1", "选客户端与权限"],
                        ["2", "复制一句话指令"],
                        ["3", "发给 Agent 自动装"],
                    ].map(([num, text]) => (
                        <div key={num} className="flex min-w-0 items-center gap-1.5">
                            <span
                                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold"
                                style={{ backgroundColor: activeBg }}
                            >
                                {num}
                            </span>
                            <span className="truncate opacity-80">{text}</span>
                        </div>
                    ))}
                </div>

                {/* 0.5 一句话发给 Agent 自动安装（推荐） */}
                <div
                    className="overflow-hidden rounded-2xl border"
                    style={{
                        borderColor: isDark ? "rgba(16,185,129,0.28)" : "rgba(16,185,129,0.32)",
                        backgroundColor: isDark ? "rgba(16,185,129,0.06)" : "rgba(16,185,129,0.04)",
                    }}
                >
                    <div
                        className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2"
                        style={{ borderColor: isDark ? "rgba(16,185,129,0.18)" : "rgba(16,185,129,0.2)" }}
                    >
                        <div className="flex items-center gap-1.5 text-xs font-medium">
                            <Sparkles className="size-3.5 text-emerald-500" />
                            <span>一句话自动安装</span>
                        </div>
                        <Button
                            size="small"
                            type="primary"
                            loading={busy}
                            icon={copiedKey === "agentPrompt" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                            onClick={() => void handleCopyAgentPrompt()}
                        >
                            {copiedKey === "agentPrompt"
                                ? "已复制，发给 Agent"
                                : client === "codex" || freshToken
                                  ? "复制安装指令"
                                  : tokenEnabled
                                    ? "重置并复制指令"
                                    : "生成并复制指令"}
                        </Button>
                    </div>
                    <p className="m-0 px-3.5 py-2.5 text-[11.5px] leading-5 opacity-85">
                        {agentPromptPreview}
                    </p>
                </div>

                {/* 1. 密钥与范围（双行紧凑视觉卡片） */}
                <div className="overflow-hidden rounded-2xl border" style={{ borderColor: surfaceBorder, backgroundColor: surfaceBg }}>
                    {/* 密钥行 */}
                    <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-3">
                        <div className="flex min-w-0 items-center gap-2">
                            <KeyRound className="size-4 shrink-0 opacity-65" />
                            <span className="text-xs font-medium">密钥</span>
                            {freshToken ? (
                                <button
                                    type="button"
                                    onClick={() => setShowToken((v) => !v)}
                                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[11px] transition hover:opacity-100"
                                    style={{ borderColor: surfaceBorder, backgroundColor: isDark ? "#111113" : "#fff" }}
                                >
                                    <span>{displayToken}</span>
                                    {showToken ? <EyeOff className="size-3 opacity-55" /> : <Eye className="size-3 opacity-55" />}
                                </button>
                            ) : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                            {freshToken ? (
                                <Button
                                    size="small"
                                    icon={copiedKey === "token" ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                                    onClick={() => doCopy("token", freshToken)}
                                >
                                    复制
                                </Button>
                            ) : null}
                            <Button
                                size="small"
                                type={tokenEnabled ? "default" : "primary"}
                                icon={tokenEnabled ? <RefreshCw className="size-3" /> : <KeyRound className="size-3" />}
                                loading={busy}
                                onClick={() => void handleGenerateToken()}
                            >
                                {tokenEnabled ? "重置" : "生成密钥"}
                            </Button>
                            {tokenEnabled ? (
                                <Popconfirm title="吊销当前密钥？" okText="吊销" cancelText="取消" onConfirm={() => void handleRevokeToken()}>
                                    <Button size="small" danger type="text" icon={<Trash2 className="size-3.5" />} loading={busy} />
                                </Popconfirm>
                            ) : null}
                        </div>
                    </div>

                    {/* 作用域行 */}
                    <div
                        className="flex flex-wrap items-center justify-between gap-2.5 border-t px-3.5 py-2.5"
                        style={{ borderColor: surfaceBorder }}
                    >
                        <div className="flex items-center gap-2">
                            <SlidingTabs
                                size="sm"
                                value={accessMode}
                                onChange={setAccessMode}
                                items={[
                                    { key: "write", label: "读写", icon: <ShieldCheck className="size-3" /> },
                                    { key: "readonly", label: "只读", icon: <Lock className="size-3" /> },
                                ]}
                            />
                            <Select
                                size="small"
                                value={canvasId}
                                onChange={setCanvasId}
                                style={{ minWidth: 168, maxWidth: 220 }}
                                suffixIcon={<FolderKanban className="size-3.5 opacity-55" />}
                                options={[
                                    { value: "", label: "全部画布" },
                                    ...canvases.map((c) => ({ value: c.id, label: c.title || c.id })),
                                ]}
                            />
                        </div>
                        <button
                            type="button"
                            onClick={() => doCopy("endpoint", endpoint)}
                            className="inline-flex max-w-[300px] cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] opacity-70 transition hover:opacity-100"
                            style={{ backgroundColor: activeBg }}
                            title={endpoint}
                        >
                            <code className="truncate font-mono">{endpoint.replace(/^https?:\/\//, "")}</code>
                            {copiedKey === "endpoint" ? <Check className="size-3 shrink-0 text-emerald-500" /> : <Copy className="size-3 shrink-0" />}
                        </button>
                    </div>
                </div>

                {/* 2. 可视化客户端直选 */}
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                    {CLIENT_OPTIONS.map((item) => {
                        const selected = client === item.key;
                        return (
                            <button
                                key={item.key}
                                type="button"
                                onClick={() => setClient(item.key)}
                                className="flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border px-2 py-2.5 text-[11px] font-medium transition"
                                style={{
                                    borderColor: selected ? (isDark ? "rgba(255,255,255,0.45)" : "rgba(0,0,0,0.45)") : surfaceBorder,
                                    backgroundColor: selected ? activeBg : surfaceBg,
                                }}
                            >
                                <span className={selected ? "opacity-100" : "opacity-60"}>{item.icon}</span>
                                <span className="truncate">{item.label}</span>
                            </button>
                        );
                    })}
                </div>

                {/* 3. 一键复制配置 */}
                <div className="relative overflow-hidden rounded-2xl border" style={{ borderColor: surfaceBorder }}>
                    <div
                        className="flex items-center justify-between border-b px-3.5 py-2"
                        style={{ borderColor: surfaceBorder, backgroundColor: surfaceBg }}
                    >
                        <span className="font-mono text-[11px] opacity-65">
                            {client === "claude" ? "CLI" : client === "codex" ? "CLI" : "mcp.json"}
                        </span>
                        <Button
                            size="small"
                            type="primary"
                            loading={busy}
                            icon={copiedKey === "snippet" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                            onClick={() => void handleCopySnippet()}
                        >
                            {copiedKey === "snippet"
                                ? "已复制"
                                : client === "codex" || freshToken
                                  ? "一键复制"
                                  : tokenEnabled
                                    ? "重置并复制"
                                    : "生成并复制"}
                        </Button>
                    </div>
                    <pre
                        className="thin-scrollbar m-0 max-h-36 overflow-auto p-3 font-mono text-[11px] leading-5"
                        style={{ backgroundColor: isDark ? "#121214" : "#f7f7f9" }}
                    >
                        {configSnippet}
                    </pre>
                </div>

                {/* 4. 实时生效能力矩阵（随 只读 / 单画布 自动亮暗） */}
                <div className="flex flex-wrap items-center gap-1">
                    {MCP_TOOLS_META.map((tool) => {
                        const active = !(accessMode === "readonly" && tool.write) && !(Boolean(canvasId) && tool.multiCanvas);
                        return (
                            <span
                                key={tool.name}
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] transition ${active ? "opacity-100" : "line-through opacity-35"}`}
                                style={{ borderColor: surfaceBorder, backgroundColor: active ? surfaceBg : "transparent" }}
                            >
                                <span
                                    className="size-1.5 rounded-full"
                                    style={{ backgroundColor: active ? "#10b981" : isDark ? "rgba(255,255,255,0.25)" : "rgba(0,0,0,0.25)" }}
                                />
                                <code className="font-mono text-[10px]">{tool.name}</code>
                                <span className="opacity-60">{tool.label}</span>
                            </span>
                        );
                    })}
                    <span
                        className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px]"
                        style={{ borderColor: surfaceBorder, backgroundColor: surfaceBg }}
                    >
                        <span className="size-1.5 rounded-full" style={{ backgroundColor: "#10b981" }} />
                        <code className="font-mono text-[10px]">resources</code>
                        <span className="opacity-60">摘要</span>
                    </span>
                </div>

                {/* 5. 一句话试跑 */}
                <button
                    type="button"
                    onClick={() => doCopy("try", MCP_TEST_PROMPT)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition hover:opacity-100"
                    style={{ borderColor: surfaceBorder, backgroundColor: surfaceBg }}
                >
                    <span className="min-w-0 truncate">
                        <span className="mr-2 opacity-55">试一下</span>
                        <span className="font-medium">“{MCP_TEST_PROMPT}”</span>
                    </span>
                    {copiedKey === "try" ? (
                        <Check className="size-3.5 shrink-0 text-emerald-500" />
                    ) : (
                        <Copy className="size-3.5 shrink-0 opacity-60" />
                    )}
                </button>

                {/* 6. 精简教程（默认折叠） */}
                <Collapse
                    ghost
                    size="small"
                    className="[&_.ant-collapse-header]:!px-1 [&_.ant-collapse-content-box]:!px-1 [&_.ant-collapse-content-box]:!pt-0"
                    items={[
                        {
                            key: "guide",
                            label: <span className="text-xs font-medium opacity-65">使用教程</span>,
                            children: (
                                <div className="space-y-1.5 text-[11.5px] leading-5 opacity-75">
                                    <div>
                                        <span className="font-medium opacity-100">最快方式：</span>
                                        点上方「复制安装指令」，直接粘贴发给你的 AI Agent（Cursor / Claude Code / Antigravity 等），它会自动写入配置并验证连通性。
                                    </div>
                                    <div>
                                        <span className="font-medium opacity-100">手动配置：</span>
                                        Cursor / Trae / Antigravity 粘贴上方 JSON 到 MCP 设置；Claude Code / Codex 直接在终端运行复制的 CLI 命令。
                                    </div>
                                    <div>
                                        <span className="font-medium opacity-100">密钥说明：</span>
                                        明文仅在生成或重置时显示一次；点击「生成并复制」会自动带上真实密钥，如重开弹窗需重填可点「重置」。
                                    </div>
                                </div>
                            ),
                        },
                    ]}
                />
            </div>
        </Modal>
    );
}
