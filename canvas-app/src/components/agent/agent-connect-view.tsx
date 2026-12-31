import { useMemo, useState } from "react";
import { App, Button, Input } from "antd";
import copyToClipboard from "copy-to-clipboard";
import { Braces, Check, ChevronDown, ChevronRight, Code2, Copy, KeyRound, Link2, PlugZap, Sparkles, Terminal } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";

type BridgeClient = "cursor" | "claude" | "codex" | "antigravity" | "json";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:17372";
const BRIDGE_TEST_PROMPT = "画一只戴墨镜的橘猫";

const BRIDGE_CLIENTS: Array<{ key: BridgeClient; label: string; icon: React.ReactNode }> = [
    { key: "cursor", label: "Cursor", icon: <Code2 className="size-3.5" /> },
    { key: "claude", label: "Claude", icon: <Terminal className="size-3.5" /> },
    { key: "codex", label: "Codex", icon: <Terminal className="size-3.5" /> },
    { key: "antigravity", label: "AGY", icon: <Sparkles className="size-3.5" /> },
    { key: "json", label: "JSON", icon: <Braces className="size-3.5" /> },
];

export function AgentConnectView({
    theme,
    url,
    token,
    enabled,
    connected,
    activity,
    connectError,
    onUrlChange,
    onTokenChange,
    onToggleEnabled,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    url: string;
    token: string;
    enabled: boolean;
    connected: boolean;
    activity: string;
    connectError: string;
    onUrlChange: (value: string) => void;
    onTokenChange: (value: string) => void;
    onToggleEnabled: () => void;
}) {
    const { message } = App.useApp();
    const [client, setClient] = useState<BridgeClient>("cursor");
    const [showAdvanced, setShowAdvanced] = useState(false);
    const [copied, setCopied] = useState(false);
    const [copiedPrompt, setCopiedPrompt] = useState(false);

    const isDark = theme.node.text === "#eceef2";
    const defaultBridgeUrl = typeof window !== "undefined" && window.location.port === "3330" ? "http://127.0.0.1:17373" : DEFAULT_BRIDGE_URL;
    const resolvedUrl = (url || defaultBridgeUrl).trim().replace(/\/$/, "");
    const resolvedToken = token.trim() || "<BRIDGE_TOKEN>";

    const statusColor = connectError
        ? isDark
            ? "#f87171"
            : "#dc2626"
        : connected
          ? isDark
              ? "#4ade80"
              : "#16a34a"
          : enabled
            ? isDark
                ? "#fbbf24"
                : "#d97706"
            : theme.node.muted;

    const statusLabel = connectError ? "连接失败" : connected ? activity || "已连接" : enabled ? "连接中" : "未连接";

    const snippet = useMemo(() => {
        if (client === "claude") {
            return `claude mcp add rasgo-bridge -- npx -y canvas-mcp-bridge --client --url ${resolvedUrl} --token ${resolvedToken}`;
        }
        if (client === "codex") {
            return `codex mcp add rasgo-bridge -- npx -y canvas-mcp-bridge --client --url ${resolvedUrl} --token ${resolvedToken}`;
        }
        return JSON.stringify(
            {
                mcpServers: {
                    "rasgo-bridge": {
                        command: "npx",
                        args: ["-y", "canvas-mcp-bridge", "--client", "--url", resolvedUrl, "--token", resolvedToken],
                    },
                },
            },
            null,
            2,
        );
    }, [client, resolvedToken, resolvedUrl]);

    const handleCopy = () => {
        copyToClipboard(snippet);
        setCopied(true);
        message.success("已复制");
        window.setTimeout(() => setCopied(false), 1600);
    };

    const handleCopyPrompt = () => {
        copyToClipboard(BRIDGE_TEST_PROMPT);
        setCopiedPrompt(true);
        message.success("已复制");
        window.setTimeout(() => setCopiedPrompt(false), 1600);
    };

    const cardBg = isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.02)";
    const activeBg = isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.06)";

    return (
        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
            <div className="space-y-3.5">
                {/* 0. 极简 3 步指引 */}
                <div className="grid gap-1.5 rounded-xl border px-3 py-2.5 text-[11px]" style={{ borderColor: theme.node.stroke, backgroundColor: cardBg }}>
                    {[
                        ["1", "先启动本地桥接服务"],
                        ["2", "点下方「一键连接」"],
                        ["3", "复制配置粘贴到客户端"],
                    ].map(([num, text]) => (
                        <div key={num} className="flex items-center gap-2">
                            <span
                                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold"
                                style={{ backgroundColor: activeBg, color: theme.node.text }}
                            >
                                {num}
                            </span>
                            <span style={{ color: theme.node.muted }}>{text}</span>
                        </div>
                    ))}
                </div>

                {/* 1. 一键连接主卡 */}
                <div className="rounded-2xl border p-4" style={{ borderColor: theme.node.stroke, backgroundColor: cardBg }}>
                    <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                            <span className="relative flex size-3 shrink-0 items-center justify-center">
                                {(connected || enabled) && !connectError ? (
                                    <span
                                        className="absolute inline-flex size-full animate-ping rounded-full opacity-40"
                                        style={{ backgroundColor: statusColor }}
                                    />
                                ) : null}
                                <span className="relative inline-flex size-2.5 rounded-full" style={{ backgroundColor: statusColor }} />
                            </span>
                            <div className="min-w-0">
                                <div className="truncate text-sm font-semibold leading-5">{statusLabel}</div>
                                <div className="truncate font-mono text-[11px] leading-4" style={{ color: theme.node.muted }}>
                                    {resolvedUrl.replace(/^https?:\/\//, "")}
                                </div>
                            </div>
                        </div>
                        <Button
                            type={enabled ? "default" : "primary"}
                            icon={<PlugZap className="size-4" />}
                            onClick={onToggleEnabled}
                        >
                            {enabled ? "断开" : "一键连接"}
                        </Button>
                    </div>
                    {connectError ? (
                        <div
                            className="mt-3 rounded-lg border px-2.5 py-1.5 text-xs leading-5"
                            style={{
                                borderColor: isDark ? "rgba(248,113,113,0.35)" : "rgba(220,38,38,0.28)",
                                color: isDark ? "#fca5a5" : "#dc2626",
                            }}
                        >
                            {connectError}
                        </div>
                    ) : null}
                </div>

                {/* 2. 客户端快捷接入 */}
                <div className="overflow-hidden rounded-2xl border" style={{ borderColor: theme.node.stroke }}>
                    <div className="grid grid-cols-5 gap-1 p-1.5" style={{ backgroundColor: cardBg }}>
                        {BRIDGE_CLIENTS.map((item) => {
                            const selected = client === item.key;
                            return (
                                <button
                                    key={item.key}
                                    type="button"
                                    onClick={() => setClient(item.key)}
                                    className="flex cursor-pointer flex-col items-center gap-1 rounded-lg px-1 py-2 text-[10.5px] font-medium transition"
                                    style={{
                                        backgroundColor: selected ? activeBg : "transparent",
                                        color: selected ? theme.node.text : theme.node.muted,
                                    }}
                                >
                                    {item.icon}
                                    <span>{item.label}</span>
                                </button>
                            );
                        })}
                    </div>
                    <div className="relative border-t p-3" style={{ borderColor: theme.node.stroke, backgroundColor: isDark ? "#111113" : "#f7f7f9" }}>
                        <pre className="thin-scrollbar m-0 max-h-64 overflow-auto pr-8 font-mono text-[11px] leading-5" style={{ color: theme.node.text }}>
                            {snippet}
                        </pre>
                        <button
                            type="button"
                            onClick={handleCopy}
                            className="absolute right-2.5 top-2.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border transition hover:opacity-100"
                            style={{ borderColor: theme.node.stroke, backgroundColor: isDark ? "#1a1a1d" : "#fff" }}
                            aria-label="复制"
                        >
                            {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5 opacity-75" />}
                        </button>
                    </div>
                </div>

                {/* 3. 手动配置（默认收起） */}
                <div className="overflow-hidden rounded-2xl border" style={{ borderColor: theme.node.stroke, backgroundColor: cardBg }}>
                    <button
                        type="button"
                        onClick={() => setShowAdvanced((v) => !v)}
                        className="flex w-full cursor-pointer items-center justify-between px-3.5 py-2.5 text-xs font-medium"
                        style={{ color: theme.node.muted }}
                    >
                        <span>高级设置</span>
                        {showAdvanced ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                    </button>
                    {showAdvanced ? (
                        <div className="grid gap-2.5 border-t px-3.5 py-3" style={{ borderColor: theme.node.stroke }}>
                            <Input
                                prefix={<Link2 className="mr-1 size-3.5" style={{ color: theme.node.faint }} />}
                                value={url}
                                onChange={(event) => onUrlChange(event.target.value)}
                                placeholder={defaultBridgeUrl}
                            />
                            <Input.Password
                                prefix={<KeyRound className="mr-1 size-3.5" style={{ color: theme.node.faint }} />}
                                value={token}
                                onChange={(event) => onTokenChange(event.target.value)}
                                placeholder="Token"
                            />
                        </div>
                    ) : null}
                </div>
                {/* 4. 一句话试跑 */}
                <button
                    type="button"
                    onClick={handleCopyPrompt}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition hover:opacity-100"
                    style={{ borderColor: theme.node.stroke, backgroundColor: cardBg, color: theme.node.text }}
                >
                    <span className="min-w-0 truncate">
                        <span className="mr-2" style={{ color: theme.node.muted }}>
                            试一下
                        </span>
                        <span className="font-medium">“{BRIDGE_TEST_PROMPT}”</span>
                    </span>
                    {copiedPrompt ? <Check className="size-3.5 shrink-0 text-emerald-500" /> : <Copy className="size-3.5 shrink-0 opacity-60" />}
                </button>
            </div>
        </div>
    );
}
