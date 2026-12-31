import { App, Popconfirm, Select, Switch, Tooltip } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Eye, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";
import { PromptSourceEditorDrawer } from "./prompt-source-editor-drawer";
import { PromptSourceContentModal } from "./prompt-source-content-modal";
import { fetchPromptSourceStatuses, refreshAllSources, refreshSource } from "@/services/api/prompts";
import { PROMPT_SOURCE_INTERVALS, usePromptSourceStore } from "@/stores/use-prompt-source-store";
import { useThemeStore } from "@/stores/use-theme-store";
import type { PromptSource } from "@/services/api/prompt-source-presets";

const STATUS_QUERY_KEY = ["prompt-source-statuses"];
type SourceFilter = "all" | "enabled" | "custom";

function displaySourceUrl(source: PromptSource): string {
    const raw = (source.homepage || source.url || "").trim();
    if (!raw) return "";
    if (raw.startsWith("/")) return raw;
    try {
        const parsed = new URL(raw);
        return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    } catch {
        return raw;
    }
}

export function ConfigPromptSources() {
    const { message } = App.useApp();
    const { i18n, t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const queryClient = useQueryClient();

    const sources = usePromptSourceStore((state) => state.sources);
    const schedule = usePromptSourceStore((state) => state.schedule);
    const addSource = usePromptSourceStore((state) => state.addSource);
    const saveSource = usePromptSourceStore((state) => state.saveSource);
    const removeSource = usePromptSourceStore((state) => state.removeSource);
    const toggleSource = usePromptSourceStore((state) => state.toggleSource);
    const updateSchedule = usePromptSourceStore((state) => state.updateSchedule);
    const statusQuery = useQuery({ queryKey: STATUS_QUERY_KEY, queryFn: fetchPromptSourceStatuses });

    const [filter, setFilter] = useState<SourceFilter>("all");
    const [editingSource, setEditingSource] = useState<PromptSource | null>(null);
    const [viewingId, setViewingId] = useState("");
    const [refreshingId, setRefreshingId] = useState("");
    const [refreshingAll, setRefreshingAll] = useState(false);

    const viewingSource = sources.find((item) => item.id === viewingId) || null;
    const intervalOptions = PROMPT_SOURCE_INTERVALS.map((value) => ({
        value,
        label: t(`config.promptSources.intervals.${intervalKey(value)}`),
    }));

    const invalidatePrompts = async () => {
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: ["prompts"] }),
            queryClient.invalidateQueries({ queryKey: ["side-panel-prompts"] }),
            queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY }),
        ]);
    };

    const handleSave = (source: PromptSource) => {
        saveSource(source);
        void invalidatePrompts();
    };

    const handleDelete = async (source: PromptSource) => {
        removeSource(source.id);
        await invalidatePrompts();
        message.success(`已删除「${source.name}」`);
    };

    const handleRefreshOne = async (source: PromptSource) => {
        setRefreshingId(source.id);
        try {
            const result = await refreshSource(source.id);
            await invalidatePrompts();
            message.success(t("config.promptSources.refreshed", { name: source.name, count: result.count }));
        } catch (error) {
            await queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
            message.error(error instanceof Error ? error.message : t("config.promptSources.refreshFailedCached"));
        } finally {
            setRefreshingId("");
        }
    };

    const handleRefreshAll = async () => {
        setRefreshingAll(true);
        try {
            const result = await refreshAllSources();
            updateSchedule("lastFetchedAt", new Date().toISOString());
            await invalidatePrompts();
            if (result.failureCount) {
                message.warning(t("config.promptSources.refreshPartial", { success: result.successCount, failed: result.failureCount }));
            } else {
                message.success(t("config.promptSources.refreshAllSuccess", { sources: result.successCount, total: result.total }));
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.promptSources.refreshFailed"));
        } finally {
            setRefreshingAll(false);
        }
    };

    const filteredSources = useMemo(() => {
        if (filter === "enabled") return sources.filter((s) => s.enabled);
        if (filter === "custom") return sources.filter((s) => !s.builtIn);
        return sources;
    }, [sources, filter]);

    const summary = useMemo(() => {
        let enabledCount = 0;
        let customCount = 0;
        let totalItems = 0;
        for (const s of sources) {
            if (s.enabled) {
                enabledCount += 1;
                totalItems += statusQuery.data?.[s.id]?.count || 0;
            }
            if (!s.builtIn) customCount += 1;
        }
        return { enabledCount, customCount, totalItems };
    }, [sources, statusQuery.data]);

    const itemCardStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.03)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    } as const;

    const sectionCardStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(0, 0, 0, 0.015)",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    } as const;

    const pillStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.05)",
        color: isDark ? "#d4d4d4" : "#525252",
    } as const;

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                    <SlidingTabs
                        size="sm"
                        value={filter}
                        onChange={(v) => setFilter(v as SourceFilter)}
                        items={[
                            { key: "all", label: `全部 ${sources.length}` },
                            { key: "enabled", label: `已启用 ${summary.enabledCount}` },
                            { key: "custom", label: `自定义 ${summary.customCount}` },
                        ]}
                    />
                    {summary.totalItems > 0 ? <CountBadge count={`${summary.totalItems} 条`} /> : null}
                </div>
                <div className="flex items-center gap-2">
                    <SurfaceButton size="sm" disabled={refreshingAll} onClick={() => void handleRefreshAll()}>
                        <RefreshCw className={`size-3.5 ${refreshingAll ? "animate-spin" : ""}`} />
                        <span>{t("config.promptSources.refreshAll")}</span>
                    </SurfaceButton>
                    <SurfaceButton variant="primary" size="sm" onClick={() => setEditingSource(addSource())}>
                        <Plus className="size-3.5" />
                        <span>{t("config.promptSources.add")}</span>
                    </SurfaceButton>
                </div>
            </div>

            <div className="space-y-2">
                {filteredSources.length ? (
                    filteredSources.map((source) => {
                        const status = statusQuery.data?.[source.id];
                        const hasError = Boolean(status?.lastError);
                        const hasSynced = Boolean(status?.lastSuccessAt);
                        const isRefreshing = refreshingId === source.id;
                        const targetHref = source.homepage || source.url;
                        const statusColor = hasError
                            ? isDark ? "#f87171" : "#dc2626"
                            : hasSynced
                              ? isDark ? "#4ade80" : "#16a34a"
                              : isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.20)";

                        return (
                            <div
                                key={source.id}
                                className="flex flex-wrap items-center gap-2.5 rounded-[10px] px-3 py-2.5 transition-opacity sm:gap-3 sm:px-4 sm:py-3"
                                style={{ ...itemCardStyle, opacity: source.enabled ? 1 : 0.72 }}
                            >
                                <Switch
                                    size="small"
                                    checked={source.enabled}
                                    onChange={(checked) => {
                                        toggleSource(source.id, checked);
                                        void invalidatePrompts();
                                    }}
                                />
                                <div className="min-w-0 flex-1 basis-[200px]">
                                    <div className="flex min-w-0 items-center gap-2">
                                        <span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: statusColor }} />
                                        <span className="truncate text-sm font-semibold">{source.name}</span>
                                        {source.builtIn ? (
                                            <span className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium" style={pillStyle}>
                                                {t("config.promptSources.builtIn")}
                                            </span>
                                        ) : (
                                            <span className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium" style={pillStyle}>
                                                自定义
                                            </span>
                                        )}
                                    </div>
                                    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-neutral-500">
                                        <span className="tabular-nums font-medium">
                                            {t("config.promptSources.itemCount", { count: status?.count ?? 0 })}
                                        </span>
                                        <span className="opacity-35">·</span>
                                        <span className="tabular-nums">
                                            {hasSynced
                                                ? formatTime(status!.lastSuccessAt, i18n.resolvedLanguage)
                                                : t("config.promptSources.neverFetched")}
                                        </span>
                                        {targetHref ? (
                                            <>
                                                <span className="opacity-35">·</span>
                                                <a
                                                    className="inline-flex max-w-full items-center gap-1 truncate font-mono text-[11px] hover:underline sm:max-w-[260px]"
                                                    href={targetHref}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                >
                                                    <span className="truncate">{displaySourceUrl(source)}</span>
                                                    <ExternalLink className="size-2.5 shrink-0 opacity-60" />
                                                </a>
                                            </>
                                        ) : null}
                                        {hasError ? (
                                            <Tooltip title={status?.lastError}>
                                                <span className="truncate text-red-500">{t("config.promptSources.failed")}</span>
                                            </Tooltip>
                                        ) : null}
                                    </div>
                                </div>

                                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                                    <SurfaceButton size="sm" onClick={() => setViewingId(source.id)}>
                                        <Eye className="size-3.5" />
                                        <span>{t("config.promptSources.view")}</span>
                                    </SurfaceButton>
                                    <Tooltip title={t("config.promptSources.refresh")}>
                                        <SurfaceButton
                                            size="icon-sm"
                                            disabled={isRefreshing}
                                            onClick={() => void handleRefreshOne(source)}
                                            aria-label={t("config.promptSources.refresh")}
                                        >
                                            <RefreshCw className={`size-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
                                        </SurfaceButton>
                                    </Tooltip>
                                    {!source.builtIn ? (
                                        <Tooltip title={t("config.promptSources.edit")}>
                                            <SurfaceButton
                                                size="icon-sm"
                                                onClick={() => setEditingSource(source)}
                                                aria-label={t("config.promptSources.edit")}
                                            >
                                                <Pencil className="size-3.5" />
                                            </SurfaceButton>
                                        </Tooltip>
                                    ) : null}
                                    {!source.builtIn ? (
                                        <Popconfirm
                                            title={t("config.promptSources.deleteTitle", { name: source.name })}
                                            description={t("config.promptSources.deleteDescription")}
                                            okText={t("common.delete")}
                                            cancelText={t("common.cancel")}
                                            okButtonProps={{ danger: true }}
                                            onConfirm={() => void handleDelete(source)}
                                        >
                                            <SurfaceButton size="icon-sm" variant="ghost" aria-label={t("common.delete")}>
                                                <Trash2 className="size-3.5 text-red-500" />
                                            </SurfaceButton>
                                        </Popconfirm>
                                    ) : null}
                                </div>
                            </div>
                        );
                    })
                ) : (
                    <div
                        className="rounded-[10px] px-4 py-10 text-center text-xs text-neutral-400"
                        style={{ border: isDark ? "1px dashed rgba(255,255,255,0.12)" : "1px dashed rgba(0,0,0,0.12)" }}
                    >
                        {filter === "custom" ? "暂无自定义来源" : "暂无提示词来源"}
                    </div>
                )}
            </div>

            <section className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] px-4 py-3" style={sectionCardStyle}>
                <div className="min-w-0">
                    <div className="text-[13px] font-semibold">{t("config.promptSources.schedule")}</div>
                    <div className="mt-0.5 text-xs text-neutral-500">
                        {schedule.lastFetchedAt
                            ? t("config.promptSources.lastFetched", { time: formatTime(schedule.lastFetchedAt, i18n.resolvedLanguage) })
                            : t("config.promptSources.neverScheduled")}
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <span className="text-xs text-neutral-500">{t("config.promptSources.interval")}</span>
                    <Select
                        size="small"
                        className="w-36"
                        value={schedule.intervalMinutes}
                        options={intervalOptions}
                        onChange={(value) => updateSchedule("intervalMinutes", value)}
                    />
                </div>
            </section>

            <PromptSourceEditorDrawer
                open={Boolean(editingSource)}
                source={editingSource}
                onSave={handleSave}
                onClose={() => setEditingSource(null)}
            />
            <PromptSourceContentModal source={viewingSource} onClose={() => setViewingId("")} />
        </div>
    );
}

function formatTime(value: string, locale?: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "-" : date.toLocaleString(locale, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function intervalKey(value: number) {
    if (value === 30) return "minutes30";
    if (value === 60) return "hour1";
    if (value === 360) return "hours6";
    if (value === 1440) return "hours24";
    return "disabled";
}
