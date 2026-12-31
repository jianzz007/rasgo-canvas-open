import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Empty, Spin, Table, message } from "antd";
import { RefreshCw } from "lucide-react";
import dayjs from "dayjs";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";

import { fetchUsageStats, type UsageSummary } from "@/services/api/stats";
import { isAdminUser } from "@/services/api/auth";
import { resolveDisplayModelName } from "@/lib/canvas/node-model-label";
import { useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

// 对标 ZCode 统计面板（用户 2026-11-14 多轮拍板）：
//   · 头部一行平铺（值上标签下，细分隔线），不挤；
//   · 热力图**铺满卡片宽度**：列数按实测容器宽度反推（不写死月数），无图例、今日格不特殊
//     （悬停才微放大）；月份轴沉底；
//   · 趋势曲线细（1.6px）+ 单调三次插值（Catmull-Rom 在尖峰旁会下穿基线，已换 Fritsch-Carlson）；
//   · 深浅色分离：衬底用实际渲染主题分别给值。
// 主色仍用项目主色 rgba(120,119,198,.9)，文字 stone 系，与产品一致。
const ACCENT_SOLID = "rgba(120,119,198,0.9)";

/** 趋势图序列色：主色打头，其余从项目语义色里挑，6 条以内可分辨。 */
const SERIES_COLORS = ["rgba(120,119,198,0.9)", "#16a34a", "#d97706", "#0ea5e9", "#dc2626", "rgba(140,140,150,0.6)"];

const KIND_LABELS: Record<string, string> = {
    image: "图片生成",
    video: "视频生成",
    audio: "音频生成",
    tts: "配音 TTS",
    upscale: "AI 超分",
    matting: "AI 抠图",
    tool: "媒体工具",
    llm: "Agent 对话",
    text: "文本生成",
};

/** 量纲：图/超分/抠图=张，视频/音频=秒，其余=次。 */
const KIND_UNITS: Record<string, string> = { image: "张", video: "秒", audio: "秒", upscale: "张", matting: "张" };

export function resolveModelDisplayName(config: AiConfig, raw: string): string {
    return resolveDisplayModelName(config, raw);
}

function formatCount(kind: string, quantity: number) {
    const unit = KIND_UNITS[kind];
    if (!unit) return `${quantity} 次`;
    return `${Number(quantity) % 1 === 0 ? quantity : quantity.toFixed(1)} ${unit}`;
}

function formatDuration(ms: number) {
    const value = Number(ms) || 0;
    if (value >= 60000) return `${(value / 60000).toFixed(1)} 分钟`;
    if (value >= 1000) return `${Math.round(value / 1000)} 秒`;
    return `${Math.round(value)} ms`;
}

function formatDateLabel(day: string) {
    return dayjs(day).format("M月D日");
}

/** 跟随实际渲染主题（documentElement 的 dark class 是 app-providers 切的真值）。 */
function useIsDark() {
    const [isDark, setIsDark] = useState(() => document.documentElement.classList.contains("dark"));
    useEffect(() => {
        const observer = new MutationObserver(() => setIsDark(document.documentElement.classList.contains("dark")));
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        return () => observer.disconnect();
    }, []);
    return isDark;
}

/**
 * 容器宽度测量。为什么不用 ResizeObserver：内嵌浏览器里 ResizeObserver/rAF 不回调
 * （AGENTS 已有教训）——挂载后阶梯 setTimeout 实测 + window resize 监听兜底。
 */
function useContainerWidth<T extends HTMLElement>() {
    const ref = useRef<T | null>(null);
    const [width, setWidth] = useState(0);
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const measure = () => setWidth(el.clientWidth);
        measure();
        const timers = [50, 300, 1000].map((ms) => setTimeout(measure, ms));
        window.addEventListener("resize", measure);
        return () => {
            timers.forEach((t) => clearTimeout(t));
            window.removeEventListener("resize", measure);
        };
    }, []);
    return [ref, width] as const;
}

type HoverTip = { x: number; y: number; title: string; rows: { label: string; value: string; color?: string }[] };

/** 现代中性卡片容器：12px 圆角 + 1px 细描边，标题左 + 控件右。 */
function SectionCard({ title, extra, children, surface, border }: { title: string; extra?: React.ReactNode; children: React.ReactNode; surface: string; border: string }) {
    return (
        <div className="rounded-[12px]" style={{ background: surface, border: `1px solid ${border}` }}>
            <div className="flex items-center justify-between px-5 pb-2 pt-4">
                <div className="text-[14px] font-semibold">{title}</div>
                {extra}
            </div>
            <div className="px-5 pb-4">{children}</div>
        </div>
    );
}

/**
 * 热力图（对标 ZCode「Token 活动」格）。
 * 三个模式**共用同一张 7 行网格**（列数/格宽由卡片实测宽度反推，今天落在最右一列，月份轴沉底），
 * 只有「每个格子取什么数」不同（ZCode 同款）：
 *   每日 = 当天次数；每周 = 当周总数（同一列 7 格同色）；累计 = 截至当天的累计总数（左浅右深）。
 * 无图例；今日格不特殊（悬停才微放大）。卡片高度三档恒定。
 */
function UsageHeatmap({ summary, mode, onHover, isDark }: { summary: UsageSummary; mode: "daily" | "weekly" | "total"; onHover: (tip: HoverTip | null) => void; isDark: boolean }) {
    const [wrapRef, width] = useContainerWidth<HTMLDivElement>();
    const cellEmpty = isDark ? "rgba(255,255,255,0.10)" : "rgba(128,128,128,0.18)";
    const cellLevels = ["rgba(120,119,198,0.25)", "rgba(120,119,198,0.45)", "rgba(120,119,198,0.7)", ACCENT_SOLID];

    const gap = 3;
    const axisHeight = 20;

    // 列坐标系（与模式无关）：列数按宽度反推，格宽含小数以精确铺满。
    const grid = useMemo(() => {
        if (width <= 0) return null;
        const columns = Math.max(16, Math.floor((width + gap) / (12 + gap)));
        const cellSize = (width - (columns - 1) * gap) / columns;
        const today = dayjs();
        const start = today.startOf("week").subtract(columns - 1, "week");
        return { columns, cellSize, start, today };
    }, [width, gap]);

    const byDay = useMemo(() => {
        const map = new Map<string, { count: number; errors: number }>();
        for (const row of summary.heatmap) map.set(row.day, { count: row.count, errors: row.errors });
        return map;
    }, [summary.heatmap]);

    const byWeek = useMemo(() => {
        const map = new Map<string, { count: number; errors: number }>();
        for (const row of summary.heatmap) {
            const key = dayjs(row.day).startOf("week").format("YYYY-MM-DD");
            const prev = map.get(key) || { count: 0, errors: 0 };
            map.set(key, { count: prev.count + row.count, errors: prev.errors + row.errors });
        }
        return map;
    }, [summary.heatmap]);

    // 累计：按日期升序的 running sum（没有事件的日子里也是 0，颜色跟随当时已经攒下的总量）。
    const cumulative = useMemo(() => {
        const sorted = [...summary.heatmap].sort((a, b) => (a.day < b.day ? -1 : 1));
        const map = new Map<string, { count: number; errors: number }>();
        let count = 0;
        let errors = 0;
        for (const row of sorted) {
            count += row.count;
            errors += row.errors;
            map.set(row.day, { count, errors });
        }
        return map;
    }, [summary.heatmap]);

    const cells = useMemo(() => {
        if (!grid) return [];
        const list: { key: string; label: string; count: number; errors: number; column: number; row: number }[] = [];
        let cursor = grid.start;
        let column = 0;
        while (!cursor.isAfter(grid.today)) {
            const key = cursor.format("YYYY-MM-DD");
            const value =
                mode === "daily"
                    ? byDay.get(key)
                    : mode === "weekly"
                        ? byWeek.get(cursor.startOf("week").format("YYYY-MM-DD"))
                        : cumulative.get(key);
            list.push({
                key: `${mode}-${key}`,
                label: key,
                count: value ? value.count : 0,
                errors: value ? value.errors : 0,
                column,
                row: (cursor.day() + 6) % 7,
            });
            cursor = cursor.add(1, "day");
            if ((cursor.day() + 6) % 7 === 0) column += 1;
        }
        return list;
    }, [grid, mode, byDay, byWeek, cumulative]);

    const maxCount = useMemo(() => Math.max(1, ...cells.map((c) => c.count)), [cells]);
    const levelOf = useCallback(
        (count: number) => {
            if (count <= 0) return -1;
            if (count >= maxCount * 0.75) return 3;
            if (count >= maxCount * 0.5) return 2;
            if (count >= maxCount * 0.25) return 1;
            return 0;
        },
        [maxCount],
    );

    // 月份轴沉底：每列第一格月份变化才标一次（三个模式同轴）。
    const monthLabels = useMemo(() => {
        const labels: { column: number; text: string }[] = [];
        let lastMonth = "";
        for (const cell of cells) {
            const month = cell.label.slice(0, 7);
            if (cell.row === 0 && month !== lastMonth) {
                labels.push({ column: cell.column, text: `${Number(month.slice(5, 7))}月` });
                lastMonth = month;
            }
        }
        return labels;
    }, [cells]);

    const metricLabel = mode === "daily" ? "当日" : mode === "weekly" ? "当周" : "累计";
    const gridHeight = grid ? 7 * grid.cellSize + 6 * gap : 0;

    if (!grid || !cells.length) {
        return (
            <div ref={wrapRef}>
                <div style={{ height: gridHeight || 130 }} />
            </div>
        );
    }

    return (
        <div ref={wrapRef}>
            <div className="relative" style={{ height: gridHeight + axisHeight }}>
                <div
                    className="absolute left-0 top-0 grid"
                    style={{ gridTemplateColumns: `repeat(${grid.columns}, ${grid.cellSize}px)`, gridTemplateRows: `repeat(7, ${grid.cellSize}px)`, gap }}
                >
                    {cells.map((cell) => {
                        const level = levelOf(cell.count);
                        return (
                            <div
                                key={cell.key}
                                className="cursor-pointer transition-transform duration-100 hover:scale-110"
                                style={{
                                    gridColumn: cell.column + 1,
                                    gridRow: cell.row + 1,
                                    background: level >= 0 ? cellLevels[level] : cellEmpty,
                                    borderRadius: Math.min(7, Math.round(grid.cellSize * 0.42)),
                                }}
                                onMouseMove={(event) =>
                                    onHover({
                                        x: event.clientX,
                                        y: event.clientY,
                                        title: cell.label,
                                        rows: [
                                            { label: metricLabel, value: `${cell.count.toLocaleString()} 次`, color: level >= 0 ? cellLevels[level] : cellEmpty },
                                            ...(cell.errors ? [{ label: "失败", value: `${cell.errors} 次`, color: "#dc2626" }] : []),
                                        ],
                                    })
                                }
                                onMouseLeave={() => onHover(null)}
                            />
                        );
                    })}
                </div>
                {/* 月份轴沉底（截图同款） */}
                <div className="pointer-events-none absolute left-0" style={{ top: gridHeight + 7 }}>
                    {monthLabels.map((label) => (
                        <span key={`${label.column}-${label.text}`} className="absolute whitespace-nowrap text-[11px] leading-none text-neutral-400" style={{ left: label.column * (grid.cellSize + gap) }}>
                            {label.text}
                        </span>
                    ))}
                </div>
            </div>
        </div>
    );
}

/**
 * 单调三次插值（Fritsch-Carlson）→ 三次贝塞尔。
 * 为什么不用 Catmull-Rom：尖峰旁的控制点会过冲，平线被带得下穿基线（第一版实测可见）；
 * 单调插值保证数据不降的段曲线绝不升高、平坦段水平离开 —— 形状与 ZCode 截图一致。
 */
function smoothPath(points: { x: number; y: number }[]) {
    const n = points.length;
    if (n < 2) return "";
    if (n === 2) return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
    const dx: number[] = [];
    const slopes: number[] = [];
    for (let i = 0; i < n - 1; i += 1) {
        dx.push(points[i + 1].x - points[i].x);
        slopes.push((points[i + 1].y - points[i].y) / (points[i + 1].x - points[i].x));
    }
    const tangents: number[] = [slopes[0]];
    for (let i = 1; i < n - 1; i += 1) {
        if (slopes[i - 1] * slopes[i] <= 0) {
            tangents.push(0);
        } else {
            const w1 = 2 * dx[i] + dx[i - 1];
            const w2 = dx[i] + 2 * dx[i - 1];
            tangents.push((w1 + w2) / (w1 / slopes[i - 1] + w2 / slopes[i]));
        }
    }
    tangents.push(slopes[n - 2]);
    let path = `M ${points[0].x} ${points[0].y}`;
    for (let i = 0; i < n - 1; i += 1) {
        const cx1 = points[i].x + dx[i] / 3;
        const cy1 = points[i].y + (tangents[i] * dx[i]) / 3;
        const cx2 = points[i + 1].x - dx[i] / 3;
        const cy2 = points[i + 1].y - (tangents[i + 1] * dx[i]) / 3;
        path += ` C ${cx1} ${cy1}, ${cx2} ${cy2}, ${points[i + 1].x} ${points[i + 1].y}`;
    }
    return path;
}

const TREND_WIDTH = 760;
const TREND_HEIGHT = 300;
const TREND_PAD = { left: 34, right: 34, top: 22, bottom: 34 };

/** 日期刻度：固定 6 个均匀分布点（含首尾）——等差取整天然不叠加，30 日时相邻刻度仍隔 5-6 天。 */
function trendTickIndices(days: number): number[] {
    const indices = new Set<number>();
    for (let k = 0; k <= 5; k += 1) indices.add(Math.round((k * (days - 1)) / 5));
    return [...indices].sort((a, b) => a - b);
}

/** 每日趋势（对标 ZCode 趋势卡）：细平滑曲线（1.6px）+ 极淡虚线网格，悬停竖线 + 圆点 + tooltip。 */
function UsageTrend({ summary, days, onHover, isDark }: { summary: UsageSummary; days: number; onHover: (tip: HoverTip | null) => void; isDark: boolean }) {
    const [hoverIndex, setHoverIndex] = useState<number | null>(null);
    const svgRef = useRef<SVGSVGElement | null>(null);
    const config = useEffectiveConfig();

    const { series, dateList, yMax } = useMemo(() => {
        const from = dayjs().subtract(days - 1, "day");
        const dates: string[] = [];
        for (let i = 0; i < days; i += 1) dates.push(from.add(i, "day").format("YYYY-MM-DD"));
        const index = new Map(dates.map((day, i) => [day, i]));
        const byModel = new Map<string, number[]>();
        for (const row of summary.trendRows) {
            const dayIndex = index.get(row.day);
            if (dayIndex === undefined) continue;
            // 显示层映射（2026-12-19）：路由值「裸名（渠道）」→ 后台配置的自定义名，
            // 命中同一配置名的多条路由值会并到同一条曲线（按配置名聚合）。
            const displayName = row.modelLabel?.trim() || resolveModelDisplayName(config, row.model);
            const list = byModel.get(displayName) || new Array(dates.length).fill(0);
            list[dayIndex] += row.count;
            byModel.set(displayName, list);
        }
        const sorted = [...byModel.entries()].sort((a, b) => b[1].reduce((x, y) => x + y, 0) - a[1].reduce((x, y) => x + y, 0));
        const top = sorted.slice(0, 5);
        const restValues = sorted.slice(5).reduce((acc, [, values]) => values.map((v, i) => (acc[i] || 0) + v), new Array(dates.length).fill(0));
        const series = top.map(([model, values], i) => ({ model, values, color: SERIES_COLORS[i] || SERIES_COLORS[0] }));
        if (sorted.length > 5 && restValues.some((v) => v > 0)) series.push({ model: "其他", values: restValues, color: SERIES_COLORS[5] });
        const yMax = Math.max(1, ...series.flatMap((s) => s.values));
        return { series, dateList: dates, yMax };
    }, [summary.trendRows, days, config]);

    const xAt = (i: number) => TREND_PAD.left + (i * (TREND_WIDTH - TREND_PAD.left - TREND_PAD.right)) / Math.max(1, days - 1);
    const yAt = (v: number) => TREND_PAD.top + (1 - v / yMax) * (TREND_HEIGHT - TREND_PAD.top - TREND_PAD.bottom);
    const gridValues = [0.25, 0.5, 0.75, 1].map((f) => Math.round(yMax * f)).filter((v, i, arr) => v > 0 && arr.indexOf(v) === i);

    const handleMove = (event: React.MouseEvent<SVGSVGElement>) => {
        const rect = svgRef.current?.getBoundingClientRect();
        if (!rect) return;
        const ratio = (event.clientX - rect.left) / rect.width;
        const x = ratio * TREND_WIDTH;
        const i = Math.round(((x - TREND_PAD.left) / (TREND_WIDTH - TREND_PAD.left - TREND_PAD.right)) * (days - 1));
        const clamped = Math.min(days - 1, Math.max(0, i));
        setHoverIndex(clamped);
        onHover({
            x: event.clientX,
            y: event.clientY,
            title: formatDateLabel(dateList[clamped]),
            rows: series.filter((s) => s.values[clamped] > 0).map((s) => ({ label: s.model === "其他" ? "其他（其余模型）" : s.model || "未指定模型", value: `${s.values[clamped]} 次`, color: s.color })),
        });
    };
    const handleLeave = () => {
        setHoverIndex(null);
        onHover(null);
    };

    if (!series.length) return <Empty description="还没有使用记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />;
    const gridColor = isDark ? "rgba(255,255,255,0.07)" : "rgba(128,128,128,0.12)";

    return (
        <div>
            {/* 图例在图上方（截图同款：圆点 + 模型名贴标题下） */}
            <div className="mb-1 flex flex-wrap items-center gap-x-5 gap-y-1">
                {series.map((s) => {
                    const total = s.values.reduce((x, y) => x + y, 0);
                    return (
                        <span key={s.model} className="flex items-center gap-2 text-[13px] text-neutral-500">
                            <span className="inline-block size-2.5 rounded-full" style={{ background: s.color }} />
                            <span>{s.model || "未指定模型"}</span>
                            <span className="tabular-nums text-neutral-400">{total}</span>
                        </span>
                    );
                })}
            </div>
            <svg ref={svgRef} viewBox={`0 0 ${TREND_WIDTH} ${TREND_HEIGHT}`} className="w-full" onMouseMove={handleMove} onMouseLeave={handleLeave}>
                {gridValues.map((value) => (
                    <line key={value} x1={TREND_PAD.left} x2={TREND_WIDTH - TREND_PAD.right} y1={yAt(value)} y2={yAt(value)} stroke={gridColor} strokeDasharray="2 5" />
                ))}
                {hoverIndex !== null ? <line x1={xAt(hoverIndex)} x2={xAt(hoverIndex)} y1={TREND_PAD.top} y2={TREND_HEIGHT - TREND_PAD.bottom} stroke={gridColor} /> : null}
                {series.map((s) => {
                    const points = s.values.map((v, idx) => ({ x: xAt(idx), y: yAt(v) }));
                    return <path key={s.model} d={smoothPath(points)} fill="none" stroke={s.color} strokeWidth={1.6} strokeLinecap="round" />;
                })}
                {hoverIndex !== null
                    ? series
                          .filter((s) => s.values[hoverIndex] > 0)
                          .map((s) => (
                              <circle key={s.model} cx={xAt(hoverIndex)} cy={yAt(s.values[hoverIndex])} r={3.5} fill={s.color} stroke={isDark ? "rgba(30,30,30,0.9)" : "rgba(255,255,255,0.9)"} strokeWidth={1.5} />
                          ))
                    : null}
                {trendTickIndices(days).map((i) => (
                    <text key={dateList[i]} x={xAt(i)} y={TREND_HEIGHT - 10} textAnchor="middle" fontSize={10} fill="rgba(128,128,128,0.85)">
                        {formatDateLabel(dateList[i])}
                    </text>
                ))}
            </svg>
        </div>
    );
}

/**
 * 使用统计（2026-11-14 上线管理员端；同日下放全员），UI 对标 ZCode：
 * 头部一行平铺细分隔 + 热力图卡（宽度自适应铺满）+ 时间范围行 + 趋势卡 + 按用户表。
 * 数据口径见 server/usageStats.js；本组件不做聚合计算，全走服务端 SQL。
 * 普通用户：服务端已按 scopeUserId 只返回本人事件，「按用户汇总」恒空；
 * 前端再按角色双重隐藏（管理员才渲染该卡）——两层都要，少一层就不是边界。
 */
export function UsageStatsPanel() {
    const isDark = useIsDark();
    const user = useUserStore((state) => state.user);
    const admin = isAdminUser(user);
    const [summary, setSummary] = useState<UsageSummary | null>(null);
    const [loading, setLoading] = useState(false);
    const [heatmapMode, setHeatmapMode] = useState<"daily" | "weekly" | "total">("daily");
    const [trendDays, setTrendDays] = useState(7);
    const [tip, setTip] = useState<HoverTip | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            setSummary(await fetchUsageStats(30));
        } catch (error) {
            message.error(`加载使用统计失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    // 统一 shadcn/ui 现代中性卡片表面与细描边
    const cardBg = isDark ? "#18191e" : "#ffffff";
    const cardBorder = isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)";
    const soft = isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)";

    if (loading && !summary) {
        return (
            <div className="flex min-h-[320px] items-center justify-center">
                <Spin />
            </div>
        );
    }
    if (!summary) return null;
    const successRate = summary.total.count ? ((summary.total.count - summary.total.errors) / summary.total.count) * 100 : 100;

    const headlineStats = [
        { label: "总使用次数", value: summary.total.count.toLocaleString() },
        { label: "成功率", value: `${successRate.toFixed(1)}%` },
        { label: "平均耗时", value: formatDuration(summary.total.avgDurationMs) },
        { label: "失败次数", value: String(summary.total.errors), danger: summary.total.errors > 0 },
    ];

    return (
        <div className="relative space-y-4">
            {tip ? (
                <div
                    className="pointer-events-none fixed z-50 min-w-[140px] rounded-xl px-3.5 py-2.5 text-xs shadow-xl"
                    style={{ left: Math.min(tip.x + 14, window.innerWidth - 180), top: tip.y + 14, background: "rgba(28,28,30,0.94)", color: "rgba(255,255,255,0.94)" }}
                >
                    <div className="mb-1 font-medium">{tip.title}</div>
                    {tip.rows.length ? (
                        tip.rows.map((row, i) => (
                            <div key={i} className="mt-0.5 flex items-center justify-between gap-3">
                                <span className="flex items-center gap-1.5 opacity-85">
                                    {row.color ? <span className="inline-block size-2 rounded-full" style={{ background: row.color }} /> : null}
                                    {row.label}
                                </span>
                                <span className="tabular-nums">{row.value}</span>
                            </div>
                        ))
                    ) : (
                        <div className="opacity-60">当天没有使用</div>
                    )}
                </div>
            ) : null}

            {/* 头部统计：一行平铺，细分隔线，值上标签下 */}
            <div className="rounded-[12px] px-2 py-4" style={{ background: cardBg, border: `1px solid ${cardBorder}` }}>
                <div className="flex items-stretch">
                    {headlineStats.map((item, i) => (
                        <div key={item.label} className="flex-1" style={{ borderLeft: i > 0 ? `1px solid ${soft}` : undefined }}>
                            <div className="text-center text-lg font-semibold tabular-nums" style={item.danger ? { color: "#ef4444" } : undefined}>
                                {item.value}
                            </div>
                            <div className="mt-1 text-center text-xs text-neutral-500">{item.label}</div>
                        </div>
                    ))}
                </div>
            </div>

            {/* 按能力分布：统一 7px 轻量卡片胶囊 */}
            {summary.byKind.length ? (
                <div className="flex flex-wrap gap-2">
                    {summary.byKind.map((row) => (
                        <span
                            key={row.kind}
                            className="flex items-center gap-1.5 rounded-[7px] px-3 py-1.5 text-xs"
                            style={{ background: cardBg, border: `1px solid ${cardBorder}` }}
                        >
                            <span className="inline-block size-1.5 rounded-full" style={{ background: ACCENT_SOLID }} />
                            <span className="font-medium">{KIND_LABELS[row.kind] || row.kind}</span>
                            <span className="tabular-nums text-neutral-500">
                                {row.count} 次{row.quantity ? ` · ${formatCount(row.kind, row.quantity)}` : ""}
                            </span>
                            {row.errors ? <span className="tabular-nums text-red-600">-{row.errors}</span> : null}
                        </span>
                    ))}
                </div>
            ) : null}

            {/* 热力图 */}
            <SectionCard
                title="使用活动"
                surface={cardBg}
                border={cardBorder}
                extra={
                    <SlidingTabs
                        size="sm"
                        value={heatmapMode}
                        onChange={setHeatmapMode}
                        items={[
                            { label: "每日", key: "daily" },
                            { label: "每周", key: "weekly" },
                            { label: "累计", key: "total" },
                        ]}
                    />
                }
            >
                <UsageHeatmap summary={summary} mode={heatmapMode} onHover={setTip} isDark={isDark} />
            </SectionCard>

            {/* 时间范围行 */}
            <div className="flex items-center justify-between px-1">
                <div className="text-[14px] font-semibold">时间范围</div>
                <SlidingTabs
                    size="sm"
                    value={String(trendDays)}
                    onChange={(v) => setTrendDays(Number(v) as 7 | 30)}
                    items={[
                        { label: "近 7 日", key: "7" },
                        { label: "近 30 日", key: "30" },
                    ]}
                />
            </div>

            {/* 趋势卡 */}
            <SectionCard title="每日使用趋势" surface={cardBg} border={cardBorder}>
                <UsageTrend summary={summary} days={trendDays} onHover={setTip} isDark={isDark} />
            </SectionCard>

            {/* 按用户（管理员视角；普通用户服务端恒空 + 此处按角色双重隐藏） */}
            {admin && summary.byUser.length ? (
                <SectionCard title="按用户汇总" surface={cardBg} border={cardBorder}>
                    <Table
                        size="small"
                        pagination={{ pageSize: 8, hideOnSinglePage: true }}
                        rowKey={(row) => row.userId}
                        dataSource={summary.byUser}
                        columns={[
                            { title: "用户", dataIndex: "name", key: "name" },
                            { title: "使用次数", dataIndex: "count", key: "count", width: 100, render: (v: number) => <span className="font-medium tabular-nums">{v}</span> },
                            { title: "产出量", dataIndex: "quantity", key: "quantity", width: 90, render: (v: number) => <span className="tabular-nums">{Number(v) % 1 === 0 ? v : Number(v).toFixed(1)}</span> },
                            { title: "失败", dataIndex: "errors", key: "errors", width: 70, render: (v: number) => (v ? <span className="tabular-nums text-red-600">{v}</span> : <span className="text-neutral-500">0</span>) },
                            { title: "最近活跃", dataIndex: "lastActiveAt", key: "lastActiveAt", width: 150, render: (v: number) => (v ? dayjs(v).format("MM-DD HH:mm") : "—") },
                        ]}
                    />
                </SectionCard>
            ) : null}

            {/* 刷新 */}
            <div className="flex items-center justify-end">
                <SurfaceButton size="sm" variant="ghost" disabled={loading} onClick={() => void load()}>
                    <RefreshCw className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
                    <span>刷新</span>
                </SurfaceButton>
            </div>
        </div>
    );
}
