import { useMemo, useState } from "react";
import { Button, Checkbox, Input } from "antd";
import { FolderOpen, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { useConfigStore } from "@/stores/use-config-store";
import type { AgentThreadSummary } from "@/stores/use-agent-store";

export function AgentHistoryView({
    theme,
    threads,
    activeThreadId,
    workspacePath,
    loading,
    busy,
    connected,
    onRefresh,
    onNewThread,
    onResumeThread,
    onDeleteThreads,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    threads: AgentThreadSummary[];
    activeThreadId: string;
    workspacePath: string;
    loading: boolean;
    busy: boolean;
    connected: boolean;
    onRefresh: () => void;
    onNewThread: () => void;
    onResumeThread: (threadId: string) => void;
    onDeleteThreads: (threadIds: string[]) => void;
}) {
    const { i18n, t } = useTranslation();
    // 桥接模式关闭时不存在「连本机 Agent」这回事：本页是 web 会话 + 桥接会话的统一列表，
    // 断连时那些「连接本地 Agent 后…」的提示会误导，统一换中性空态文案。
    const bridgeEnabled = useConfigStore((state) => state.config.bridgeModeEnabled !== false);
    const [selectedIds, setSelectedIds] = useState(() => new Set<string>());
    const [keyword, setKeyword] = useState("");
    const visibleThreads = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        if (!q) return threads;
        return threads.filter((thread) => `${thread.name || ""} ${thread.preview || ""} ${thread.id}`.toLowerCase().includes(q));
    }, [keyword, threads]);
    const selectedThreads = visibleThreads.filter((thread) => selectedIds.has(thread.id));
    const allSelected = Boolean(visibleThreads.length) && selectedThreads.length === visibleThreads.length;
    const canResumeBridge = connected && !loading && !busy;
    const canResumeWeb = !loading && !busy;
    const canStartNew = (connected || !bridgeEnabled) && !loading && !busy;
    const toggleThread = (threadId: string) => {
        setSelectedIds((current) => {
            const next = new Set(current);
            next.has(threadId) ? next.delete(threadId) : next.add(threadId);
            return next;
        });
    };
    return (
        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto p-3">
            <div className="space-y-3">
                <div className="flex min-w-0 items-center gap-2 text-xs" style={{ color: theme.node.muted }}>
                    <FolderOpen className="size-3.5 shrink-0" />
                    <span className="shrink-0">{t("agent.history.workspace")}</span>
                    <span className="min-w-0 truncate" title={workspacePath}>
                        {workspacePath || t("agent.history.defaultWorkspace")}
                    </span>
                </div>
                {threads.length > 3 ? (
                    <Input
                        allowClear
                        size="small"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value)}
                        prefix={<Search className="size-3.5 opacity-55" />}
                        placeholder={t("agent.skills.searchPlaceholder", { defaultValue: "搜索会话…" })}
                    />
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm" style={{ color: theme.node.muted }}>
                        {visibleThreads.length ? <Checkbox checked={allSelected} indeterminate={Boolean(selectedThreads.length) && !allSelected} disabled={loading || busy} onChange={() => setSelectedIds(allSelected ? new Set() : new Set(visibleThreads.map((thread) => thread.id)))} /> : null}
                        <span>{selectedThreads.length ? t("agent.history.selected", { count: selectedThreads.length }) : visibleThreads.length ? t("agent.history.count", { count: visibleThreads.length }) : connected || !bridgeEnabled ? t("agent.history.empty") : t("agent.status.disconnected")}</span>
                    </div>
                    <div className="flex items-center gap-2">
                        {selectedThreads.length ? (
                            <Button
                                size="small"
                                danger
                                type="text"
                                icon={<Trash2 className="size-3.5" />}
                                disabled={loading || busy}
                                onClick={() => {
                                    const ids = selectedThreads.map((thread) => thread.id);
                                    setSelectedIds((current) => {
                                        const next = new Set(current);
                                        ids.forEach((id) => next.delete(id));
                                        return next;
                                    });
                                    onDeleteThreads(ids);
                                }}
                            >
                                {t("agent.history.deleteCount", { count: selectedThreads.length })}
                            </Button>
                        ) : null}
                        {/* 刷新走的是统一的 refreshUnifiedThreads（web 线程照常能拉），
                            桥接关闭时它依然可用 —— 只有「开着桥接却没连上」才需要禁用。 */}
                        <Button size="small" icon={<RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />} disabled={(bridgeEnabled && !connected) || loading} onClick={onRefresh}>
                            {t("agent.history.refresh")}
                        </Button>
                        <Button size="small" type="primary" icon={<Plus className="size-3.5" />} disabled={!canStartNew} onClick={onNewThread}>
                            {t("agent.history.newThread")}
                        </Button>
                    </div>
                </div>
                <div className="space-y-2">
                    {visibleThreads.map((thread) => {
                        const active = thread.id === activeThreadId;
                        const isWebThread = thread.id.startsWith("web-");
                        // 本地 web 历史只读本机/已同步数据，不依赖当前是否已选模型或桥接在线，避免断连/未选模型时点不开历史记录。
                        const canResume = isWebThread ? canResumeWeb : canResumeBridge;
                        return (
                            <div
                                key={thread.id}
                                role="button"
                                tabIndex={canResume ? 0 : -1}
                                aria-disabled={!canResume}
                                className={`${canResume ? "cursor-pointer hover:bg-black/5 dark:hover:bg-white/10" : "cursor-default opacity-60"} rounded-lg border px-2.5 py-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current/20`}
                                style={{ borderColor: active ? theme.node.text : theme.node.stroke, background: "transparent", color: theme.node.text }}
                                onClick={() => {
                                    if (canResume) onResumeThread(thread.id);
                                }}
                                onKeyDown={(event) => {
                                    if (!canResume || (event.key !== "Enter" && event.key !== " ")) return;
                                    event.preventDefault();
                                    onResumeThread(thread.id);
                                }}
                            >
                                <div className="flex items-center gap-2">
                                    <Checkbox
                                        checked={selectedIds.has(thread.id)}
                                        disabled={loading || busy}
                                        aria-label={t("agent.history.selectThread", { name: thread.name || thread.preview || t("agent.history.untitled") })}
                                        onClick={(event) => event.stopPropagation()}
                                        onKeyDown={(event) => event.stopPropagation()}
                                        onChange={() => toggleThread(thread.id)}
                                    />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex min-w-0 items-center gap-1.5">
                                            {active ? (
                                                <span className="shrink-0 text-[10px] font-medium" style={{ color: theme.node.text }}>
                                                    {t("agent.history.current")}
                                                </span>
                                            ) : null}
                                            <div className="truncate text-sm font-medium leading-5">{thread.name || thread.preview || t("agent.history.untitled")}</div>
                                            {bridgeEnabled ? (
                                                <span className="shrink-0 rounded px-1 py-px text-[10px] leading-none opacity-60" style={{ background: theme.toolbar.panel }}>
                                                    {isWebThread ? t("agent.composer.engine.web") : t("agent.composer.engine.bridge")}
                                                </span>
                                            ) : null}
                                        </div>
                                        <div className="truncate text-[11px] leading-4 opacity-65">{thread.preview || thread.id}</div>
                                    </div>
                                    <span className="shrink-0 text-[10px] opacity-55">{formatThreadTime(thread.updatedAt || thread.createdAt, i18n.language)}</span>
                                </div>
                            </div>
                        );
                    })}
                    {!visibleThreads.length ? (
                        <div className="px-3 py-8 text-center text-sm" style={{ color: theme.node.muted }}>
                            {/* 历史是「本地 web 会话 + 桥接会话」的统一列表，桥接关闭时仍然可用，
                                所以此时不能引导去连本机 Agent，用中性的空态文案。 */}
                            {t(connected || !bridgeEnabled ? "agent.history.noWorkspaceThreads" : "agent.history.connectHint")}
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    );
}

function formatThreadTime(value: number | undefined, locale: string) {
    if (!value) return "";
    return new Date(value * 1000).toLocaleString(locale);
}
