import { Alert, App, Popconfirm, Spin } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { Database, HardDrive, Layers3, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";
import { isClearableIdbStore, clearAllCacheStorage, clearIndexedDbStore, readLocalStorageUsage, type LocalStorageUsage } from "@/services/local-storage-usage";
import { useThemeStore } from "@/stores/use-theme-store";

const storeLabelKeys: Record<string, string> = {
    app_state: "appState",
    image_files: "images",
    media_files: "media",
    image_generation_logs: "imageLogs",
    video_generation_logs: "videoLogs",
    agent_chat_messages: "agentMessages",
    prompt_cache: "promptCache",
};

const STORE_CLEAR_TIPS: Record<string, string> = {
    prompt_cache: "清空后提示词库会在下次打开或刷新时自动重新拉取。",
    image_files: "清空本机原图 LRU 缓存；已同步至服务端的图片可随时重新加载。",
    image_generation_logs: "清空本地保存的生图历史记录（不影响服务端资产）。",
    video_generation_logs: "清空本地保存的视频历史记录（不影响服务端资产）。",
};

export function ConfigLocalStorage({ active }: { active: boolean }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const queryClient = useQueryClient();

    const [usage, setUsage] = useState<LocalStorageUsage | null>(null);
    const [loading, setLoading] = useState(false);
    const [clearingKey, setClearingKey] = useState("");
    const [error, setError] = useState("");

    const refresh = useCallback(async () => {
        setLoading(true);
        setError("");
        try {
            setUsage(await readLocalStorageUsage());
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : t("config.localStorage.readFailed"));
        } finally {
            setLoading(false);
        }
    }, [t]);

    useEffect(() => {
        if (active && !usage) void refresh();
    }, [active, refresh, usage]);

    const handleClearStore = async (dbName: string, storeName: string) => {
        const key = `${dbName}:${storeName}`;
        setClearingKey(key);
        try {
            await clearIndexedDbStore(dbName, storeName);
            if (storeName === "prompt_cache") {
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: ["prompts"] }),
                    queryClient.invalidateQueries({ queryKey: ["side-panel-prompts"] }),
                    queryClient.invalidateQueries({ queryKey: ["prompt-source-statuses"] }),
                ]);
            }
            message.success(`已清理「${storeLabel(storeName, t)}」`);
            await refresh();
        } catch (reason) {
            message.error(reason instanceof Error ? reason.message : "清理失败");
        } finally {
            setClearingKey("");
        }
    };

    const handleClearCaches = async () => {
        setClearingKey("cache-storage");
        try {
            await clearAllCacheStorage();
            message.success("已清理画布微缩图缓存");
            await refresh();
        } catch (reason) {
            message.error(reason instanceof Error ? reason.message : "清理失败");
        } finally {
            setClearingKey("");
        }
    };

    const indexedDbBytes = usage?.contentBytes ?? 0;
    const quota = usage?.quota ?? 0;
    const rawPercent = quota > 0 ? (usage!.usage / quota) * 100 : 0;
    const percent = Number.isFinite(rawPercent) ? Math.min(100, Math.max(0, rawPercent)) : 0;
    const barColor =
        percent >= 90
            ? isDark ? "#f87171" : "#dc2626"
            : percent >= 75
              ? isDark ? "#fbbf24" : "#d97706"
              : isDark ? "#e5e5e5" : "#171717";

    const sectionCardStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.025)" : "rgba(0, 0, 0, 0.015)",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    } as const;

    const metricCardStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.035)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.07)" : "1px solid rgba(0, 0, 0, 0.06)",
    } as const;

    const pillStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.05)",
        color: isDark ? "#d4d4d4" : "#525252",
    } as const;

    return (
        <div className="space-y-4">
            <section className="rounded-[10px] p-4" style={sectionCardStyle}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                        <Database className="size-4 opacity-80" />
                        <span className="text-sm font-semibold">{t("config.localStorage.title")}</span>
                    </div>
                    <SurfaceButton size="sm" disabled={loading} onClick={() => void refresh()}>
                        <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                        <span>{t("config.localStorage.refresh")}</span>
                    </SurfaceButton>
                </div>

                {error ? <Alert className="mt-4" type="error" showIcon message={t("config.localStorage.readFailed")} description={error} /> : null}

                {!usage && loading ? (
                    <div className="flex min-h-48 items-center justify-center">
                        <Spin />
                    </div>
                ) : usage ? (
                    <>
                        <div className="mt-4 grid gap-3 sm:grid-cols-3">
                            <div className="rounded-[8px] p-3.5" style={metricCardStyle}>
                                <div className="flex items-center gap-2 text-xs text-neutral-500">
                                    <Database className="size-3.5" />
                                    <span>{t("config.localStorage.indexedDbUsage")}</span>
                                </div>
                                <div className="mt-2 text-xl font-semibold tabular-nums">{formatStorageBytes(indexedDbBytes)}</div>
                                <div className="mt-1 text-[11px] text-neutral-500">{t("config.localStorage.contentEstimate")}</div>
                            </div>

                            <div className="rounded-[8px] p-3.5" style={metricCardStyle}>
                                <div className="flex items-center gap-2 text-xs text-neutral-500">
                                    <HardDrive className="size-3.5" />
                                    <span>{t("config.localStorage.siteUsage")}</span>
                                </div>
                                <div className="mt-2 text-xl font-semibold tabular-nums">
                                    {usage.usage > 0 ? formatStorageBytes(usage.usage) : formatStorageBytes(indexedDbBytes + usage.localStorage.bytes + usage.cacheStorage.bytes)}
                                </div>
                                <div className="mt-1 text-[11px] text-neutral-500">
                                    配置 {formatStorageBytes(usage.localStorage.bytes)} · 缓存 {formatStorageBytes(usage.cacheStorage.bytes)}
                                </div>
                            </div>

                            <div className="rounded-[8px] p-3.5" style={metricCardStyle}>
                                <div className="flex items-center gap-2 text-xs text-neutral-500">
                                    <Layers3 className="size-3.5" />
                                    <span>{t("config.localStorage.quota")}</span>
                                </div>
                                <div className="mt-2 text-xl font-semibold tabular-nums">
                                    {quota > 0 ? formatStorageBytes(quota) : "—"}
                                </div>
                                <div className="mt-1 text-[11px] text-neutral-500">
                                    {quota > 0 ? `已使用 ${percent.toFixed(2)}%` : "当前环境未返回配额上限"}
                                </div>
                            </div>
                        </div>

                        {quota > 0 ? (
                            <div className="mt-3.5">
                                <div
                                    className="h-1.5 w-full overflow-hidden rounded-full"
                                    style={{ backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.07)" }}
                                >
                                    <div
                                        className="h-full rounded-full transition-all duration-300"
                                        style={{ width: `${Math.max(percent > 0 ? 1 : 0, percent)}%`, backgroundColor: barColor }}
                                    />
                                </div>
                            </div>
                        ) : null}
                    </>
                ) : null}
            </section>

            {usage?.databases.map((database) => (
                <section key={database.name} className="overflow-hidden rounded-[10px]" style={sectionCardStyle}>
                    <div
                        className="flex items-center justify-between gap-3 px-4 py-3"
                        style={{ borderBottom: isDark ? "1px solid rgba(255, 255, 255, 0.07)" : "1px solid rgba(0, 0, 0, 0.06)" }}
                    >
                        <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-sm font-semibold">{t("config.localStorage.mainDatabase")}</span>
                            <span className="rounded-[5px] px-1.5 py-0.5 font-mono text-[10px]" style={pillStyle}>
                                {database.name} v{database.version}
                            </span>
                        </div>
                        <span className="shrink-0 text-sm font-semibold tabular-nums">{formatStorageBytes(database.bytes)}</span>
                    </div>

                    <div className="divide-y" style={{ borderColor: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.05)" }}>
                        {database.stores.map((store) => {
                            const clearable = isClearableIdbStore(store.name);
                            const ratio = database.bytes > 0 ? Math.min(100, (store.bytes / database.bytes) * 100) : 0;
                            const rowKey = `${database.name}:${store.name}`;
                            return (
                                <div key={store.name} className="flex flex-wrap items-center gap-2.5 px-3 py-2.5 text-sm sm:gap-4 sm:px-4 sm:py-3">
                                    <div className="min-w-0 flex-1 basis-[170px]">
                                        <div className="flex items-center gap-2">
                                            <span className="truncate text-[13px] font-medium">{storeLabel(store.name, t)}</span>
                                            <span className="rounded-[4px] px-1.5 py-0.5 font-mono text-[10px] leading-none" style={pillStyle}>
                                                {store.name}
                                            </span>
                                        </div>
                                        <div
                                            className="mt-1.5 h-1 max-w-[260px] overflow-hidden rounded-full"
                                            style={{ backgroundColor: isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.06)" }}
                                        >
                                            <div
                                                className="h-full rounded-full"
                                                style={{
                                                    width: `${ratio}%`,
                                                    backgroundColor: isDark ? "rgba(255,255,255,0.38)" : "rgba(0,0,0,0.35)",
                                                }}
                                            />
                                        </div>
                                    </div>

                                    <div className="text-right text-xs text-neutral-500 tabular-nums">
                                        {t("config.localStorage.records", { count: store.records })}
                                    </div>
                                    <div className="w-20 text-right text-[13px] font-semibold tabular-nums">
                                        {formatStorageBytes(store.bytes)}
                                    </div>
                                    <div className="w-[72px] text-right">
                                        {clearable ? (
                                            <Popconfirm
                                                title={`清理「${storeLabel(store.name, t)}」？`}
                                                description={STORE_CLEAR_TIPS[store.name] || "清理后仅移除本机缓存数据。"}
                                                okText="清理"
                                                cancelText="取消"
                                                okButtonProps={{ danger: true }}
                                                onConfirm={() => void handleClearStore(database.name, store.name)}
                                                disabled={store.records === 0 && store.bytes === 0}
                                            >
                                                <SurfaceButton
                                                    size="sm"
                                                    variant="ghost"
                                                    className="!h-7 !px-2 text-xs"
                                                    disabled={(store.records === 0 && store.bytes === 0) || clearingKey === rowKey}
                                                >
                                                    <Trash2 className="size-3" />
                                                    <span>{clearingKey === rowKey ? "清理中" : "清理"}</span>
                                                </SurfaceButton>
                                            </Popconfirm>
                                        ) : (
                                            <span className="text-[11px] opacity-40">受保护</span>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </section>
            ))}

            {usage ? (
                <section className="overflow-hidden rounded-[10px]" style={sectionCardStyle}>
                    <div className="divide-y" style={{ borderColor: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.05)" }}>
                        <div className="flex flex-wrap items-center gap-2.5 px-3 py-2.5 text-sm sm:gap-4 sm:px-4 sm:py-3">
                            <div className="min-w-0 flex-1 basis-[170px]">
                                <div className="flex items-center gap-2">
                                    <span className="text-[13px] font-medium">画布微缩图缓存</span>
                                    <span className="rounded-[4px] px-1.5 py-0.5 font-mono text-[10px] leading-none" style={pillStyle}>
                                        CacheStorage
                                    </span>
                                </div>
                            </div>
                            <CountBadge count={`${usage.cacheStorage.entries} 条`} />
                            <div className="w-20 text-right text-[13px] font-semibold tabular-nums">
                                {formatStorageBytes(usage.cacheStorage.bytes)}
                            </div>
                            <div className="w-[72px] text-right">
                                <Popconfirm
                                    title="清理浏览器微缩图缓存？"
                                    description="仅清理浏览器的画布微缩图缓存，打开大画布时会自动重建。"
                                    okText="清理"
                                    cancelText="取消"
                                    okButtonProps={{ danger: true }}
                                    onConfirm={() => void handleClearCaches()}
                                    disabled={usage.cacheStorage.entries === 0 && usage.cacheStorage.caches === 0}
                                >
                                    <SurfaceButton
                                        size="sm"
                                        variant="ghost"
                                        className="!h-7 !px-2 text-xs"
                                        disabled={(usage.cacheStorage.entries === 0 && usage.cacheStorage.caches === 0) || clearingKey === "cache-storage"}
                                    >
                                        <Trash2 className="size-3" />
                                        <span>{clearingKey === "cache-storage" ? "清理中" : "清理"}</span>
                                    </SurfaceButton>
                                </Popconfirm>
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5 px-3 py-2.5 text-sm sm:gap-4 sm:px-4 sm:py-3">
                            <div className="min-w-0 flex-1 basis-[170px]">
                                <div className="flex items-center gap-2">
                                    <span className="text-[13px] font-medium">本地轻量配置与偏好</span>
                                    <span className="rounded-[4px] px-1.5 py-0.5 font-mono text-[10px] leading-none" style={pillStyle}>
                                        localStorage
                                    </span>
                                </div>
                            </div>
                            <CountBadge count={`${usage.localStorage.keys} 项`} />
                            <div className="w-20 text-right text-[13px] font-semibold tabular-nums">
                                {formatStorageBytes(usage.localStorage.bytes)}
                            </div>
                            <div className="w-[72px] text-right">
                                <span className="text-[11px] opacity-40">受保护</span>
                            </div>
                        </div>
                    </div>
                </section>
            ) : null}
        </div>
    );
}

function storeLabel(name: string, t: TFunction) {
    const key = storeLabelKeys[name];
    return key ? t(`config.localStorage.stores.${key}`) : name;
}

function formatStorageBytes(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
