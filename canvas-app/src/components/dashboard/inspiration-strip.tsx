import { ArrowRight, RefreshCw } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import { PromptMasonry, usePromptColumns } from "@/components/prompts/prompt-masonry";
import { usePromptSaveToggle } from "@/components/prompts/use-prompt-save-toggle";
import { useCopyText } from "@/hooks/use-copy-text";
import { localDayKey, seedFrom, shuffleBySeed } from "@/lib/daily-shuffle";
import { isSensitivePromptText, PROMPTS_HIDE_SENSITIVE_EVENT, PROMPTS_HIDE_SENSITIVE_KEY } from "@/lib/image-safety";
import { buildSavedPromptMap, findSavedPromptAssetId, isVideoPrompt } from "@/lib/workbench-handoff";
import {
    getAllPrompts,
    getCachedAllPromptsSync,
    getFastLocalPrompts,
    type Prompt,
} from "@/services/api/prompts";
import { useAssetStore } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";

const PromptDetailDialog = lazy(() =>
    import("@/pages/prompts/components/prompt-detail-dialog").then((m) => ({ default: m.PromptDetailDialog })),
);

/**
 * 创作页「灵感探索」区：
 * - 两级极速启动：刷新时同步读 ~60KB 轻量本地快照 0ms 秒出，冷启动先拉 346KB 本地轻源百毫秒出图，
 *   后台异步补全全量 SWR 池（绝不阻塞在海外 GitHub 请求上）；
 * - 复用 PromptMasonry + PromptCard + 懒加载 PromptDetailDialog；
 * - 遵循全站 hideSensitive 开关（默认隐藏敏感内容，设置变动即时生效）；
 * - 连续滚动懒加载（每批 16 张、单页软上限 240 张 ≈ 15 屏）；「换一批」从内存全池顺延抽取不重复批次；
 * - 「做同款」一键回填上方创作框并自动切对应图片/视频模式，切换上方三模式时瀑布流保持静止不变。
 */

const MAX_VISIBLE = 240;
const BATCH = 16;
const SNAPSHOT_LIMIT = 48;
const SNAPSHOT_STORAGE_KEY = "rasgo:home-inspiration-snap-v1";
const GROW_SETTLE_MS = 260;
const PRELOAD_MARGIN_PX = 360;
const SKELETON_ASPECTS = ["aspect-[3/4]", "aspect-square", "aspect-[4/5]", "aspect-[4/3]"] as const;

type HomeSnapshot = {
    dayKey: string;
    hideSensitive: boolean;
    items: Prompt[];
};

function promptItemKey(item: Prompt): string {
    return `${item.sourceId}:${item.id}`;
}

function readSnapshotSync(dayKey: string, hideSensitive: boolean): Prompt[] | null {
    try {
        const raw = localStorage.getItem(SNAPSHOT_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<HomeSnapshot>;
        if (parsed.dayKey !== dayKey || Boolean(parsed.hideSensitive) !== hideSensitive) return null;
        if (!Array.isArray(parsed.items) || parsed.items.length === 0) return null;
        return parsed.items;
    } catch {
        return null;
    }
}

function writeSnapshot(dayKey: string, hideSensitive: boolean, items: Prompt[]): void {
    try {
        const compact: Prompt[] = items.slice(0, SNAPSHOT_LIMIT).map((item) => ({
            id: item.id,
            sourceId: item.sourceId,
            title: item.title,
            prompt: item.prompt,
            description: item.description ? item.description.slice(0, 180) : "",
            coverUrl: item.coverUrl,
            referenceImageUrls: Array.isArray(item.referenceImageUrls) ? item.referenceImageUrls.slice(0, 4) : [],
            tags: Array.isArray(item.tags) ? item.tags.slice(0, 6) : [],
            preview: "",
            createdAt: item.createdAt || "",
            updatedAt: item.updatedAt || "",
            category: item.category,
            githubUrl: item.githubUrl,
            ...(item.author ? { author: item.author } : {}),
            ...(item.videoUrl ? { videoUrl: item.videoUrl } : {}),
            ...(item.imageMode ? { imageMode: item.imageMode } : {}),
        }));
        localStorage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify({ dayKey, hideSensitive, items: compact }));
    } catch {
        // 存储配额满时静默忽略
    }
}

function findScrollParent(node: HTMLElement): HTMLElement | null {
    let el = node.parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
        const { overflowY } = window.getComputedStyle(el);
        if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return el;
        el = el.parentElement;
    }
    return null;
}

export function isVideoInspiration(item: Prompt): boolean {
    return isVideoPrompt(item);
}

let cachedFullOrder: { signature: string; items: Prompt[] } | null = null;

/** 对输入全部 `sourceId:id` 做 FNV 哈希：中间内容变而首尾不变也能识别（只取首尾会漏）。 */
function hashPromptKeys(all: Prompt[]): number {
    let h = 2166136261;
    for (const item of all) {
        const s = `${item.sourceId}:${item.id}`;
        for (let i = 0; i < s.length; i += 1) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        h ^= 0x7c; // '|' 分隔，避免不同切分拼成同串
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function buildShuffledVisualPool(all: Prompt[], dayKey: string, hideSensitive: boolean): Prompt[] {
    const signature = `${dayKey}|${hideSensitive ? 1 : 0}|${all.length}|${hashPromptKeys(all)}`;
    if (cachedFullOrder && cachedFullOrder.signature === signature) return cachedFullOrder.items;
    const filtered = all.filter((item) => {
        if (!item.coverUrl) return false;
        if (hideSensitive && isSensitivePromptText([item.title, item.description || "", (item.tags || []).join(" ")])) {
            return false;
        }
        return true;
    });
    const shuffled = shuffleBySeed(filtered, seedFrom(dayKey));
    cachedFullOrder = { signature, items: shuffled };
    return shuffled;
}

/**
 * 「仅保留当前已上屏的前 preserveCount 张按原顺序排在前面、后面接全量混合洗牌池剩余项」：
 * - 既保证已上屏卡片零闪烁不换位；
 * - 又避免冷启动轻源（如 haohaoxue 297 条）把整个单页池全部霸占，确保往下滑立刻看到多源混合内容。
 */
function mergePreserveDisplayed(prev: Prompt[], next: Prompt[], preserveCount: number): Prompt[] {
    if (prev.length === 0 || preserveCount <= 0) return next;
    const lockedPrefix = prev.slice(0, preserveCount);
    const nextByKey = new Map(next.map((item) => [promptItemKey(item), item]));
    const result: Prompt[] = [];
    const seen = new Set<string>();
    for (const item of lockedPrefix) {
        const key = promptItemKey(item);
        const fresh = nextByKey.get(key);
        if (fresh && !seen.has(key)) {
            result.push(fresh);
            seen.add(key);
        }
    }
    for (const item of next) {
        const key = promptItemKey(item);
        if (!seen.has(key)) {
            result.push(item);
            seen.add(key);
        }
    }
    return result;
}

export function InspirationStrip({
    onApplyInspiration,
}: {
    onApplyInspiration?: (item: Prompt) => void;
}) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const copyText = useCopyText();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const assets = useAssetStore((state) => state.assets);
    const savedPromptMap = useMemo(() => buildSavedPromptMap(assets), [assets]);
    const toggleSavePrompt = usePromptSaveToggle();

    const sentinelRef = useRef<HTMLDivElement>(null);
    const [hideSensitive, setHideSensitive] = useState(() => {
        try {
            return localStorage.getItem(PROMPTS_HIDE_SENSITIVE_KEY) !== "0";
        } catch {
            return true;
        }
    });

    // 首帧同步尝试从内存全量缓存或本地轻快照起跑（<2ms，零骨架屏闪烁）。
    // fromSnapshotRef：当前 rawPrompts 是「已打乱池的前 48 条快照」时为 true —— 这类数据不再二次打乱，
    // 直接按其顺序铺首屏（快照顺序 == 全量池首屏顺序），全量池到齐后切走、首屏已渲染项不变。
    const fromSnapshotRef = useRef(false);
    const fullHydratedRef = useRef(false);
    const [rawPrompts, setRawPrompts] = useState<Prompt[] | null>(() => {
        const mem = getCachedAllPromptsSync();
        if (mem && mem.length > 0) {
            fromSnapshotRef.current = false;
            fullHydratedRef.current = true;
            return mem;
        }
        const snap = readSnapshotSync(localDayKey(), hideSensitive);
        if (snap && snap.length > 0) {
            fromSnapshotRef.current = true;
            return snap;
        }
        fromSnapshotRef.current = false;
        return null;
    });
    const [shufflePage, setShufflePage] = useState(0);
    const [spinning, setSpinning] = useState(false);
    const [visibleCount, setVisibleCount] = useState(BATCH);
    const visibleCountRef = useRef(visibleCount);
    visibleCountRef.current = visibleCount;
    const [brokenKeys, setBrokenKeys] = useState<Set<string>>(() => new Set());
    const [selectedPrompt, setSelectedPrompt] = useState<Prompt | null>(null);
    const { containerRef, colCount } = usePromptColumns();

    // 监听全站「隐藏敏感内容」开关变化
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === PROMPTS_HIDE_SENSITIVE_KEY) {
                setHideSensitive(event.newValue !== "0");
            }
        };
        const onLocalChange = (event: Event) => {
            const detail = (event as CustomEvent<string>).detail;
            setHideSensitive(detail !== "0");
        };
        window.addEventListener("storage", onStorage);
        window.addEventListener(PROMPTS_HIDE_SENSITIVE_EVENT, onLocalChange);
        return () => {
            window.removeEventListener("storage", onStorage);
            window.removeEventListener(PROMPTS_HIDE_SENSITIVE_EVENT, onLocalChange);
        };
    }, []);

    // 全量 SWR 池：后台空闲补全（只在首次挂载 / hideSensitive 变化时调度一次）
    useEffect(() => {
        let cancelled = false;
        let idleId: number | undefined;
        let timer: number | undefined;

        const hydrateFull = () => {
            void getAllPrompts()
                .then((all) => {
                    if (cancelled || all.length === 0) return;
                    // 全量池是权威数据：一律覆盖（不再「谁更长用谁」——源变少时会卡在旧数据上）
                    fromSnapshotRef.current = false;
                    fullHydratedRef.current = true;
                    setRawPrompts(all);
                })
                .catch(() => {
                    if (!cancelled) setRawPrompts((prev) => prev ?? []);
                });
        };

        const win = window as unknown as {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
            cancelIdleCallback?: (id: number) => void;
        };
        if (typeof win.requestIdleCallback === "function") {
            idleId = win.requestIdleCallback(hydrateFull, { timeout: 1000 });
        } else {
            timer = window.setTimeout(hydrateFull, 180);
        }

        return () => {
            cancelled = true;
            if (timer !== undefined) window.clearTimeout(timer);
            if (idleId !== undefined && typeof win.cancelIdleCallback === "function") {
                win.cancelIdleCallback(idleId);
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hideSensitive]);

    // 轻源快路径：仅当首帧完全空（无缓存/无快照，或快照过滤后为空被置回 null）时垫一屏，绝不降级覆盖
    useEffect(() => {
        if (rawPrompts !== null) return;
        let cancelled = false;
        void getFastLocalPrompts()
            .then((fast) => {
                if (!cancelled && fast.length > 0) setRawPrompts((prev) => prev ?? fast);
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
    }, [rawPrompts]);

    const isLoading = rawPrompts === null;

    // 稳定基序：全量池晚到/内容变化时，已上屏项按原顺序保留在前、新池剩余项追加在后（首屏不整屏换图）。
    const [basePool, setBasePool] = useState<Prompt[]>([]);
    useEffect(() => {
        if (!rawPrompts || rawPrompts.length === 0) {
            setBasePool([]);
            return;
        }
        if (fromSnapshotRef.current) {
            // 快照路径：只按当前 hideSensitive 过滤 + 排除无封面，保持既有顺序（不洗牌）。
            // 旧快照可能是在「隐藏敏感=关」时写的，用户随后打开开关也会在这里被实时剔除。
            const filtered = rawPrompts.filter(
                (item) =>
                    Boolean(item.coverUrl) &&
                    !(hideSensitive && isSensitivePromptText([item.title, item.description || "", (item.tags || []).join(" ")])),
            );
            if (filtered.length === 0) {
                // 过滤后为空：退回 null 让轻源路径接上，不要显示空灵感区
                fromSnapshotRef.current = false;
                setBasePool([]);
                setRawPrompts(null);
                return;
            }
            setBasePool(filtered);
            return;
        }
        const dayKey = localDayKey();
        const shuffled = buildShuffledVisualPool(rawPrompts, dayKey, hideSensitive);
        setBasePool((prev) => {
            const merged = mergePreserveDisplayed(prev, shuffled, visibleCountRef.current);
            // 用最终合并的 basePool 写快照：即便是当天首次冷启动，F5 刷新后首屏顺序也与当前屏幕完全一致
            if (fullHydratedRef.current && merged.length > 0) {
                writeSnapshot(dayKey, hideSensitive, merged);
            }
            return merged;
        });
    }, [rawPrompts, hideSensitive]);

    const orderedPool = useMemo(() => {
        if (basePool.length === 0) return [];
        // 「换一批」直接在内存全池中按步长顺延抽取不重复区段，0ms 瞬切、短期不撞重复图
        const step = Math.min(BATCH * 2, basePool.length);
        const start = shufflePage === 0 ? 0 : (shufflePage * step) % basePool.length;
        const rotated = start === 0 ? basePool : [...basePool.slice(start), ...basePool.slice(0, start)];
        return rotated.slice(0, MAX_VISIBLE);
    }, [basePool, shufflePage]);

    // 统一口径：usableItems 已剔除破图项；masonry/visibleCount/hasMore 全部以它为准，
    // 杜绝「状态以为 36、DOM 只有 33」的错位。
    const usableItems = useMemo(
        () => (brokenKeys.size === 0 ? orderedPool : orderedPool.filter((item) => !brokenKeys.has(promptItemKey(item)))),
        [orderedPool, brokenKeys],
    );
    const usableCount = usableItems.length;
    const masonryItems = useMemo(() => usableItems.slice(0, visibleCount), [usableItems, visibleCount]);
    const navItems = masonryItems;
    const hasMore = visibleCount < usableCount;

    useEffect(() => {
        if (isLoading || !hasMore) return;
        const sentinel = sentinelRef.current;
        if (!sentinel) return;
        let fired = false;
        const grow = () => {
            if (fired) return;
            fired = true;
            setVisibleCount((prev) => Math.min(prev + BATCH, usableCount));
        };
        let io: IntersectionObserver | undefined;
        let detachScroll: (() => void) | undefined;
        const timer = window.setTimeout(() => {
            // IO 一律用 viewport（root 缺省=null）：嵌套滚动容器里若把某个中间祖先当 root，一旦取错就永不触发。
            if (typeof IntersectionObserver === "function") {
                io = new IntersectionObserver(
                    (entries) => {
                        if (entries.some((entry) => entry.isIntersecting)) grow();
                    },
                    { rootMargin: `0px 0px ${PRELOAD_MARGIN_PX}px 0px` },
                );
                io.observe(sentinel);
            }
            // 同时在真实滚动容器上加兜底监听，双保险
            const root = findScrollParent(sentinel);
            const check = () => {
                if (fired) return;
                const bottom = root ? root.getBoundingClientRect().bottom : window.innerHeight;
                if (sentinel.getBoundingClientRect().top <= bottom + PRELOAD_MARGIN_PX) grow();
            };
            const target: EventTarget = root ?? window;
            target.addEventListener("scroll", check, { passive: true });
            detachScroll = () => target.removeEventListener("scroll", check);
            check();
        }, GROW_SETTLE_MS);
        return () => {
            window.clearTimeout(timer);
            io?.disconnect();
            detachScroll?.();
        };
    }, [isLoading, hasMore, visibleCount, usableCount]);

    const handleImageError = useCallback((item: Prompt) => {
        const key = promptItemKey(item);
        setBrokenKeys((prev) => {
            if (prev.has(key)) return prev;
            const next = new Set(prev);
            next.add(key);
            return next;
        });
    }, []);

    const spinTimerRef = useRef<number | undefined>(undefined);
    useEffect(() => () => {
        if (spinTimerRef.current !== undefined) window.clearTimeout(spinTimerRef.current);
    }, []);

    const handleShuffle = () => {
        setShufflePage((n) => n + 1);
        setVisibleCount(BATCH);
        setSpinning(true);
        if (spinTimerRef.current !== undefined) window.clearTimeout(spinTimerRef.current);
        spinTimerRef.current = window.setTimeout(() => setSpinning(false), 380);
    };

    const handleUsePrompt = (item: Prompt) => {
        if (onApplyInspiration) {
            onApplyInspiration(item);
            setSelectedPrompt(null);
            return;
        }
        navigate("/prompts");
    };

    const useLabelText = t("dashboard.inspirationUseSame", { defaultValue: "做同款" });
    const getUseLabel = useCallback(() => useLabelText, [useLabelText]);

    const selectedIndex = useMemo(() => {
        if (!selectedPrompt) return -1;
        return navItems.findIndex((item) => promptItemKey(item) === promptItemKey(selectedPrompt));
    }, [selectedPrompt, navItems]);

    if (!isLoading && usableCount === 0) return null;

    const mutedText = isDark ? "#a3a3a3" : "#525252";

    return (
        <section className="mt-[72px] w-full self-stretch">
            <div className="mb-5 flex h-7 items-center justify-between gap-3">
                <h2
                    className="!m-0 flex items-center text-[19px] font-semibold leading-none tracking-tight"
                    style={{ color: isDark ? "#f5f5f5" : "#141414" }}
                >
                    {t("dashboard.inspirationTitle")}
                </h2>
                <div className="flex items-center gap-3">
                    {!isLoading ? (
                        <button
                            type="button"
                            onClick={handleShuffle}
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2 text-[11.5px] font-medium leading-none transition hover:opacity-100 active:scale-[0.98]"
                            style={{
                                borderColor: isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.08)",
                                backgroundColor: isDark ? "rgba(255,255,255,0.035)" : "rgba(255,255,255,0.7)",
                                color: mutedText,
                            }}
                        >
                            <RefreshCw
                                className="size-2.5 transition-transform duration-300"
                                style={{ transform: spinning ? "rotate(180deg)" : "rotate(0deg)" }}
                            />
                            <span>{t("dashboard.inspirationShuffle")}</span>
                        </button>
                    ) : null}
                    <button
                        type="button"
                        onClick={() => navigate("/prompts")}
                        className="group inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-full px-1.5 text-xs font-medium leading-none transition hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                        style={{ color: isDark ? "#d4d4d4" : "#262626" }}
                    >
                        <span>{t("dashboard.inspirationMore")}</span>
                        <ArrowRight className="size-3 transition-transform duration-150 group-hover:translate-x-0.5" />
                    </button>
                </div>
            </div>

            <div ref={containerRef} className="w-full">
                {isLoading ? (
                    <div
                        className="grid gap-3 sm:gap-4"
                        style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
                        aria-hidden
                    >
                        {Array.from({ length: colCount * 2 }, (_, idx) => (
                            <div
                                key={idx}
                                className={`animate-pulse rounded-[12px] ${SKELETON_ASPECTS[idx % SKELETON_ASPECTS.length]}`}
                                style={{
                                    backgroundColor: isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.05)",
                                }}
                            />
                        ))}
                    </div>
                ) : (
                    <PromptMasonry
                        items={masonryItems}
                        colCount={colCount}
                        savedPromptMap={savedPromptMap}
                        onOpen={setSelectedPrompt}
                        onCopy={(item) => copyText(item.prompt, t("common.promptCopied"))}
                        onUse={handleUsePrompt}
                        getUseLabel={getUseLabel}
                        onToggleSave={toggleSavePrompt}
                        onImageError={handleImageError}
                        emptyText={t("prompts.empty")}
                        reserveInitialAspect
                    />
                )}
            </div>

            <div ref={sentinelRef} aria-hidden className="h-4" />

            {!isLoading && !hasMore && usableCount > 0 ? (
                <div className="flex justify-center pb-4 pt-6">
                    <button
                        type="button"
                        onClick={() => navigate("/prompts")}
                        className="group inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-4 text-xs font-medium transition hover:opacity-90"
                        style={{
                            borderColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.1)",
                            backgroundColor: isDark ? "rgba(255,255,255,0.04)" : "#ffffff",
                            color: mutedText,
                        }}
                    >
                        <span>{t("dashboard.inspirationBrowseAll")}</span>
                        <ArrowRight className="size-3.5 transition-transform duration-150 group-hover:translate-x-0.5" />
                    </button>
                </div>
            ) : null}

            {selectedPrompt ? (
                <Suspense fallback={null}>
                    <PromptDetailDialog
                        prompt={selectedPrompt}
                        onClose={() => setSelectedPrompt(null)}
                        onCopy={(prompt) => copyText(prompt, t("common.promptCopied"))}
                        onUsePrompt={handleUsePrompt}
                        usePromptLabel={useLabelText}
                        isSaved={Boolean(findSavedPromptAssetId(savedPromptMap, selectedPrompt))}
                        onToggleSave={toggleSavePrompt}
                        onPrev={selectedIndex > 0 ? () => setSelectedPrompt(navItems[selectedIndex - 1]) : undefined}
                        onNext={
                            selectedIndex >= 0 && selectedIndex < navItems.length - 1
                                ? () => setSelectedPrompt(navItems[selectedIndex + 1])
                                : undefined
                        }
                    />
                </Suspense>
            ) : null}
        </section>
    );
}

export default InspirationStrip;
