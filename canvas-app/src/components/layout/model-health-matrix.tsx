import { Tooltip } from "antd";
import { RefreshCw } from "lucide-react";

import type { ModelHealthDetailEntry } from "@/services/api/model-health";
import { useThemeStore } from "@/stores/use-theme-store";

type HealthTone = "good" | "warn" | "bad" | "empty";

function toneFromRate(rate: number | null | undefined, total: number): HealthTone {
    if (!total || rate == null) return "empty";
    if (rate >= 95) return "good";
    if (rate >= 70) return "warn";
    return "bad";
}

function blockBg(tone: HealthTone, isDark: boolean): string {
    if (tone === "good") return isDark ? "#22c55e" : "#16a34a";
    if (tone === "warn") return "#f59e0b";
    if (tone === "bad") return "#ef4444";
    return isDark ? "rgba(255,255,255,0.09)" : "#e5e7eb";
}

export function rateTextColor(rate: number | null | undefined, total: number, isDark: boolean): string {
    const tone = toneFromRate(rate, total);
    if (tone === "good") return isDark ? "#4ade80" : "#16a34a";
    if (tone === "warn") return isDark ? "#fbbf24" : "#d97706";
    if (tone === "bad") return isDark ? "#f87171" : "#dc2626";
    return isDark ? "#525252" : "#a3a3a3";
}

export function formatDurationCompact(ms: number | null | undefined): string {
    if (!ms || ms <= 0) return "";
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const min = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return rem > 0 ? `${min}m${rem}s` : `${min}m`;
}

export function formatRelativeTime(ts: number | null | undefined): string {
    if (!ts) return "";
    const diffMin = Math.floor(Math.max(0, Date.now() - ts) / 60000);
    if (diffMin < 1) return "刚刚";
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `${diffH} 小时前`;
    const diffD = Math.floor(diffH / 24);
    return `${diffD} 天前`;
}

function formatHourRange(startAt: number, endAt: number): string {
    const fmt = (ms: number) => {
        const d = new Date(ms);
        return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    return `${fmt(startAt)}–${fmt(endAt)}`;
}

function formatRateLabel(rate: number | null | undefined, total: number): string {
    if (!total || rate == null) return "—";
    return `${rate.toFixed(1)}%`;
}

/** 供健康度异常筛选判定：任一时间窗存在调用且可用率 < 95%。 */
export function isDegradedHealth(entry: ModelHealthDetailEntry | null | undefined): boolean {
    if (!entry) return false;
    const checks = [entry.realtime, entry.h24, entry.d7];
    return checks.some((w) => w.total > 0 && w.rate != null && w.rate < 95);
}

/**
 * 渠道内置网关专用三行可用度状态块矩阵：
 * - 实时（10 格，最近 10 次调用）
 * - 24h（12 格，每格 2 小时）
 * - 7d（7 格，每天 1 格）
 * 三行轨道等宽对齐，支持逐格悬停查看时段成功率与耗时。
 */
export function ModelHealthMatrix({
    entry,
    loading = false,
}: {
    entry: ModelHealthDetailEntry | null;
    loading?: boolean;
}) {
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const rtSlots = entry?.realtime.slots ?? Array.from({ length: 10 }, () => null);
    const h24Slots =
        entry?.h24.slots ??
        Array.from({ length: 12 }, () => ({ startAt: 0, endAt: 0, ok: 0, total: 0, rate: null }));
    const d7Slots =
        entry?.d7.slots ??
        Array.from({ length: 7 }, () => ({ day: "", ok: 0, total: 0, rate: null }));

    const labelColor = isDark ? "#737373" : "#737373";

    return (
        <div
            className={`flex shrink-0 flex-col gap-[4px] select-none ${loading ? "animate-pulse opacity-60" : ""}`}
            onMouseDown={(e) => e.stopPropagation()}
        >
            {/* 实时：最近 10 次调用 */}
            <div className="flex items-center gap-2">
                <span className="w-6 shrink-0 text-[10.5px] font-medium leading-none" style={{ color: labelColor }}>
                    实时
                </span>
                <div className="grid w-[126px] grid-cols-10 gap-[2.5px]">
                    {rtSlots.map((slot, idx) => {
                        const tone: HealthTone = !slot ? "empty" : slot.ok === 1 ? "good" : "bad";
                        const tip = slot
                            ? `${slot.ok === 1 ? "成功" : "失败"}${slot.durationMs ? ` · ${formatDurationCompact(slot.durationMs)}` : ""} · ${formatRelativeTime(slot.at)}`
                            : "暂无调用";
                        return (
                            <Tooltip key={idx} title={tip} mouseEnterDelay={0.12}>
                                <span
                                    className="block h-[11px] rounded-[2.5px] transition-transform hover:scale-y-125"
                                    style={{ backgroundColor: blockBg(tone, isDark) }}
                                />
                            </Tooltip>
                        );
                    })}
                </div>
                <span
                    className="w-[42px] shrink-0 text-right text-[11px] font-semibold leading-none tabular-nums"
                    style={{ color: rateTextColor(entry?.realtime.rate, entry?.realtime.total ?? 0, isDark) }}
                >
                    {formatRateLabel(entry?.realtime.rate, entry?.realtime.total ?? 0)}
                </span>
            </div>

            {/* 24h：12 × 2 小时分桶 */}
            <div className="flex items-center gap-2">
                <span className="w-6 shrink-0 text-[10.5px] font-medium leading-none" style={{ color: labelColor }}>
                    24h
                </span>
                <div className="grid w-[126px] grid-cols-12 gap-[2px]">
                    {h24Slots.map((slot, idx) => {
                        const tone = toneFromRate(slot.rate, slot.total);
                        const range = slot.startAt ? formatHourRange(slot.startAt, slot.endAt) : `时段 ${idx + 1}`;
                        const tip = slot.total
                            ? `${range} · ${slot.ok}/${slot.total} 成功 (${formatRateLabel(slot.rate, slot.total)})`
                            : `${range} · 无调用`;
                        return (
                            <Tooltip key={idx} title={tip} mouseEnterDelay={0.12}>
                                <span
                                    className="block h-[11px] rounded-[2.5px] transition-transform hover:scale-y-125"
                                    style={{ backgroundColor: blockBg(tone, isDark) }}
                                />
                            </Tooltip>
                        );
                    })}
                </div>
                <span
                    className="w-[42px] shrink-0 text-right text-[11px] font-semibold leading-none tabular-nums"
                    style={{ color: rateTextColor(entry?.h24.rate, entry?.h24.total ?? 0, isDark) }}
                >
                    {formatRateLabel(entry?.h24.rate, entry?.h24.total ?? 0)}
                </span>
            </div>

            {/* 7d：7 天按日分桶 */}
            <div className="flex items-center gap-2">
                <span className="w-6 shrink-0 text-[10.5px] font-medium leading-none" style={{ color: labelColor }}>
                    7d
                </span>
                <div className="grid w-[126px] grid-cols-7 gap-[3px]">
                    {d7Slots.map((slot, idx) => {
                        const tone = toneFromRate(slot.rate, slot.total);
                        const dayLabel = slot.day || `Day ${idx + 1}`;
                        const tip = slot.total
                            ? `${dayLabel} · ${slot.ok}/${slot.total} 成功 (${formatRateLabel(slot.rate, slot.total)})`
                            : `${dayLabel} · 无调用`;
                        return (
                            <Tooltip key={idx} title={tip} mouseEnterDelay={0.12}>
                                <span
                                    className="block h-[11px] rounded-[2.5px] transition-transform hover:scale-y-125"
                                    style={{ backgroundColor: blockBg(tone, isDark) }}
                                />
                            </Tooltip>
                        );
                    })}
                </div>
                <span
                    className="w-[42px] shrink-0 text-right text-[11px] font-semibold leading-none tabular-nums"
                    style={{ color: rateTextColor(entry?.d7.rate, entry?.d7.total ?? 0, isDark) }}
                >
                    {formatRateLabel(entry?.d7.rate, entry?.d7.total ?? 0)}
                </span>
            </div>
        </div>
    );
}

/** 抽屉顶部内置网关整体健康度汇总条（单行极简，点击可快速筛选波动模型）。 */
export function GatewayHealthOverviewBar({
    overall,
    degradedCount,
    onlyDegraded,
    onToggleOnlyDegraded,
    loading,
    onRefresh,
}: {
    overall: ModelHealthDetailEntry | null;
    degradedCount: number;
    onlyDegraded: boolean;
    onToggleOnlyDegraded: () => void;
    loading: boolean;
    onRefresh: () => void;
}) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const muted = isDark ? "#a3a3a3" : "#666666";

    const items = [
        { label: "实时", data: overall?.realtime },
        { label: "24h", data: overall?.h24 },
        { label: "7d", data: overall?.d7 },
    ];

    return (
        <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] px-3.5 py-2.5"
            style={{
                backgroundColor: isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.02)",
                border: isDark ? "1px solid rgba(255,255,255,0.08)" : "1px solid rgba(0,0,0,0.07)",
            }}
        >
            <div className="flex flex-wrap items-center gap-4">
                {items.map(({ label, data }) => (
                    <div key={label} className="flex items-baseline gap-1.5">
                        <span className="text-[11px] font-medium" style={{ color: muted }}>
                            {label}
                        </span>
                        <span
                            className="text-[13px] font-semibold tabular-nums"
                            style={{ color: rateTextColor(data?.rate, data?.total ?? 0, isDark) }}
                        >
                            {formatRateLabel(data?.rate, data?.total ?? 0)}
                        </span>
                    </div>
                ))}
                {overall?.d7.total ? (
                    <span className="text-[11px] tabular-nums" style={{ color: muted }}>
                        7d {overall.d7.total} 次
                        {overall.avgDurationMs ? ` · 均耗 ${formatDurationCompact(overall.avgDurationMs)}` : ""}
                    </span>
                ) : null}
            </div>

            <div className="flex items-center gap-2">
                {degradedCount > 0 || onlyDegraded ? (
                    <button
                        type="button"
                        onClick={onToggleOnlyDegraded}
                        className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium transition"
                        style={{
                            backgroundColor: onlyDegraded
                                ? isDark
                                    ? "#fafafa"
                                    : "#171717"
                                : isDark
                                  ? "rgba(245,158,11,0.14)"
                                  : "rgba(245,158,11,0.12)",
                            color: onlyDegraded
                                ? isDark
                                    ? "#171717"
                                    : "#ffffff"
                                : isDark
                                  ? "#fbbf24"
                                  : "#b45309",
                        }}
                    >
                        <span className="size-1.5 rounded-full bg-amber-500" />
                        <span>波动 {degradedCount}</span>
                    </button>
                ) : null}
                <Tooltip title="刷新可用度">
                    <button
                        type="button"
                        disabled={loading}
                        onClick={onRefresh}
                        className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/5 disabled:opacity-40 dark:hover:bg-white/10"
                        style={{ color: muted }}
                        aria-label="刷新可用度"
                    >
                        <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                    </button>
                </Tooltip>
            </div>
        </div>
    );
}
