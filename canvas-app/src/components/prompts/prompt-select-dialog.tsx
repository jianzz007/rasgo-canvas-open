import { FileText, Folder, Wand2 } from "lucide-react";
import { type UIEvent, type WheelEvent, useEffect, useMemo, useRef, useState } from "react";
import { App, Empty, Modal, Spin } from "antd";
import { useTranslation } from "react-i18next";

import { OverflowCategoryBar, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { isSensitivePromptText, PROMPTS_HIDE_SENSITIVE_EVENT, PROMPTS_HIDE_SENSITIVE_KEY } from "@/lib/image-safety";
import {
    derivePromptCategory,
    PROMPT_CATEGORY_DISPLAY_ORDER,
    type PromptCategoryKey,
} from "@/lib/prompt-category";
import { cn } from "@/lib/utils";
import { ALL_PROMPTS_OPTION, getAllPrompts, type Prompt } from "@/services/api/prompts";
import { assetGroupKey, useAssetStore, type TextAsset } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { usePromptList } from "./use-prompt-list";

const EMPTY_TAGS: string[] = [];
const MY_TEXT_ASSETS_TAB = "__my_text_assets__" as const;
const SCROLL_LOAD_THRESHOLD = 160;
const AUTO_FILL_OVERFLOW_PX = 60;
const AUTO_FILL_MAX_ATTEMPTS = 8;
type DialogCategoryKey = PromptCategoryKey | typeof ALL_PROMPTS_OPTION | typeof MY_TEXT_ASSETS_TAB;

export function PromptSelectDialog({
    open,
    onOpenChange,
    onSelect,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSelect: (prompt: string) => void;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const assets = useAssetStore((state) => state.assets);
    const groups = useAssetStore((state) => state.groups);

    const [keyword, setKeyword] = useState("");
    const [selectedKey, setSelectedKey] = useState<DialogCategoryKey>(ALL_PROMPTS_OPTION);
    const [groupFilter, setGroupFilter] = useState("all");
    const [hideSensitive, setHideSensitive] = useState(() => localStorage.getItem(PROMPTS_HIDE_SENSITIVE_KEY) !== "0");
    const [allCategoryCounts, setAllCategoryCounts] = useState<Map<PromptCategoryKey, number>>(new Map());
    const loadedKeyRef = useRef<string | null>(null);
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const autoFillRef = useRef<{ filterKey: string; attempts: number }>({ filterKey: "", attempts: 0 });

    const textAssets = useMemo(
        () => assets.filter((asset): asset is TextAsset => asset.kind === "text"),
        [assets],
    );
    const hasMyTexts = textAssets.length > 0;
    const isMyTextsMode = hasMyTexts && selectedKey === MY_TEXT_ASSETS_TAB;

    // 当个人文本资产被删光时自动回落到「全部」
    useEffect(() => {
        if (!hasMyTexts && selectedKey === MY_TEXT_ASSETS_TAB) {
            setSelectedKey(ALL_PROMPTS_OPTION);
        }
    }, [hasMyTexts, selectedKey]);

    const { query, items } = usePromptList({
        keyword,
        tags: EMPTY_TAGS,
        category: ALL_PROMPTS_OPTION,
        derivedCategory:
            selectedKey === ALL_PROMPTS_OPTION || selectedKey === MY_TEXT_ASSETS_TAB ? undefined : selectedKey,
        hideSensitive,
        enabled: open && !isMyTextsMode,
    });

    useEffect(() => {
        if (query.isError) message.error(query.error instanceof Error ? query.error.message : t("prompts.loadFailed"));
    }, [message, query.error, query.isError, t]);

    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === PROMPTS_HIDE_SENSITIVE_KEY) setHideSensitive(event.newValue !== "0");
        };
        const onLocalChange = (event: Event) => {
            setHideSensitive((event as CustomEvent<string>).detail !== "0");
        };
        window.addEventListener("storage", onStorage);
        window.addEventListener(PROMPTS_HIDE_SENSITIVE_EVENT, onLocalChange);
        return () => {
            window.removeEventListener("storage", onStorage);
            window.removeEventListener(PROMPTS_HIDE_SENSITIVE_EVENT, onLocalChange);
        };
    }, []);

    useEffect(() => {
        if (!open) return;
        const key = hideSensitive ? "1" : "0";
        if (loadedKeyRef.current === key) return;
        loadedKeyRef.current = key;
        let canceled = false;
        void (async () => {
            try {
                const all = await getAllPrompts();
                if (canceled) return;
                const next = new Map<PromptCategoryKey, number>();
                for (const item of all) {
                    if (
                        hideSensitive &&
                        isSensitivePromptText([item.title, item.description || "", (item.tags || []).join(" ")])
                    ) {
                        continue;
                    }
                    const cat = derivePromptCategory(item);
                    next.set(cat, (next.get(cat) || 0) + 1);
                }
                setAllCategoryCounts(next);
            } catch {
                loadedKeyRef.current = null;
            }
        })();
        return () => {
            canceled = true;
        };
    }, [open, hideSensitive]);

    const groupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);
    const groupMap = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

    const filteredTextAssets = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        return textAssets.filter((asset) => {
            if (groupFilter !== "all" && assetGroupKey(asset, groupIds) !== groupFilter) return false;
            if (!q) return true;
            return [asset.title, asset.data.content, ...(asset.tags || [])].join(" ").toLowerCase().includes(q);
        });
    }, [textAssets, keyword, groupFilter, groupIds]);

    const categoryTabItems = useMemo<SlidingTabItem<DialogCategoryKey>[]>(() => {
        const loaded = allCategoryCounts.size > 0;
        const cats: SlidingTabItem<DialogCategoryKey>[] = PROMPT_CATEGORY_DISPLAY_ORDER.filter(
            (key) => !loaded || (allCategoryCounts.get(key) || 0) > 0,
        ).map((key) => ({
            key,
            label: t(`prompts.cats.${key}`),
        }));
        return [
            { key: ALL_PROMPTS_OPTION, label: t("common.all") },
            ...(hasMyTexts ? [{ key: MY_TEXT_ASSETS_TAB, label: t("assets.title"), count: textAssets.length }] : []),
            ...cats,
        ];
    }, [allCategoryCounts, hasMyTexts, textAssets.length, t]);

    const selectPrompt = (prompt: string) => {
        onSelect(prompt);
        onOpenChange(false);
    };

    const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
        const target = event.currentTarget;
        autoFillRef.current.attempts = 0;
        if (
            !isMyTextsMode &&
            query.hasNextPage &&
            !query.isFetching &&
            !query.isFetchingNextPage &&
            target.scrollTop + target.clientHeight >= target.scrollHeight - SCROLL_LOAD_THRESHOLD
        ) {
            void query.fetchNextPage();
        }
    };

    const handleListWheel = (event: WheelEvent<HTMLDivElement>) => {
        if (event.deltaY <= 0) return;
        const target = event.currentTarget;
        if (
            !isMyTextsMode &&
            query.hasNextPage &&
            !query.isFetching &&
            !query.isFetchingNextPage &&
            target.clientHeight > 0 &&
            target.scrollTop + target.clientHeight >= target.scrollHeight - SCROLL_LOAD_THRESHOLD
        ) {
            autoFillRef.current.attempts = 0;
            void query.fetchNextPage();
        }
    };

    const filterKey = `${open ? 1 : 0}|${isMyTextsMode ? 1 : 0}|${selectedKey}|${hideSensitive ? 1 : 0}|${keyword}`;
    useEffect(() => {
        if (autoFillRef.current.filterKey !== filterKey) {
            autoFillRef.current = { filterKey, attempts: 0 };
        }
        if (
            !open ||
            isMyTextsMode ||
            !query.hasNextPage ||
            query.isFetching ||
            query.isFetchingNextPage ||
            query.isError
        ) {
            return;
        }

        let requested = false;
        let timer = 0;
        const fillIfNotScrollable = () => {
            if (requested) return;
            const node = scrollContainerRef.current;
            if (!node || node.clientHeight <= 0) return;
            if (autoFillRef.current.attempts >= AUTO_FILL_MAX_ATTEMPTS) return;
            if (node.scrollTop + node.clientHeight < node.scrollHeight - AUTO_FILL_OVERFLOW_PX) return;
            requested = true;
            autoFillRef.current.attempts += 1;
            void query.fetchNextPage();
        };
        const scheduleFill = () => {
            if (requested) return;
            window.clearTimeout(timer);
            timer = window.setTimeout(fillIfNotScrollable, 160);
        };

        // 封面图异步加载失败会隐藏整卡导致内容高度骤降，用 ResizeObserver 持续感知并自动补页
        scheduleFill();
        const observer =
            typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => scheduleFill()) : null;
        if (observer) {
            if (scrollContainerRef.current) observer.observe(scrollContainerRef.current);
            if (contentRef.current) observer.observe(contentRef.current);
        }
        const onWindowResize = () => {
            autoFillRef.current.attempts = 0;
            scheduleFill();
        };
        window.addEventListener("resize", onWindowResize);
        return () => {
            window.clearTimeout(timer);
            observer?.disconnect();
            window.removeEventListener("resize", onWindowResize);
        };
    }, [
        open,
        isMyTextsMode,
        filterKey,
        items.length,
        query.hasNextPage,
        query.isFetching,
        query.isFetchingNextPage,
        query.isError,
        query.fetchNextPage,
    ]);

    const chipStyle = (active: boolean) => ({
        backgroundColor: active
            ? isDark
                ? "rgba(255, 255, 255, 0.13)"
                : "rgba(23, 23, 23, 0.085)"
            : isDark
              ? "rgba(255, 255, 255, 0.035)"
              : "rgba(0, 0, 0, 0.025)",
        border: active
            ? isDark
                ? "1px solid rgba(255, 255, 255, 0.26)"
                : "1px solid rgba(23, 23, 23, 0.22)"
            : isDark
              ? "1px solid rgba(255, 255, 255, 0.08)"
              : "1px solid rgba(0, 0, 0, 0.07)",
        color: active ? (isDark ? "#fafafa" : "#171717") : isDark ? "#a3a3a3" : "#525252",
        fontWeight: active ? 600 : 500,
    });

    return (
        <Modal
            title={t("prompts.library")}
            open={open}
            onCancel={() => onOpenChange(false)}
            footer={null}
            width={920}
            centered
            destroyOnHidden
        >
            <div
                className="flex h-[66dvh] min-h-0 flex-col gap-3 pt-1"
                data-canvas-no-zoom
                onWheelCapture={(event) => event.stopPropagation()}
            >
                {/* 单行：分类滑块（超出进「更多 ▾」下拉）+ 右侧等高搜索框，无文本资产时不占多余行 */}
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5">
                    <OverflowCategoryBar
                        size="sm"
                        items={categoryTabItems}
                        value={selectedKey}
                        onChange={setSelectedKey}
                        maxVisible={6}
                    />
                    <ToolbarSearchInput
                        size="sm"
                        value={keyword}
                        onChange={setKeyword}
                        placeholder={t("prompts.search")}
                        className="w-full sm:w-56"
                    />
                </div>

                {isMyTextsMode && groups.length > 0 ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 py-0.5">
                        <button
                            type="button"
                            onClick={() => setGroupFilter("all")}
                            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs transition"
                            style={chipStyle(groupFilter === "all")}
                        >
                            <span>{t("assets.groupAll")}</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setGroupFilter("ungrouped")}
                            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs transition"
                            style={chipStyle(groupFilter === "ungrouped")}
                        >
                            <span>{t("assets.groupUngrouped")}</span>
                        </button>
                        {groups.map((group) => (
                            <button
                                key={group.id}
                                type="button"
                                onClick={() => setGroupFilter(group.id)}
                                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs transition"
                                style={chipStyle(groupFilter === group.id)}
                            >
                                <Folder className="size-3 opacity-70" />
                                <span>{group.name}</span>
                            </button>
                        ))}
                    </div>
                ) : null}

                {/* 内容滚动网格 */}
                <div
                    ref={scrollContainerRef}
                    className="thin-scrollbar min-h-0 flex-1 overflow-y-auto pr-1"
                    data-canvas-no-zoom
                    onScroll={handleListScroll}
                    onWheel={handleListWheel}
                    onWheelCapture={(event) => event.stopPropagation()}
                >
                    {!isMyTextsMode ? (
                        <div ref={contentRef}>
                            {query.isLoading ? (
                                <div className="flex h-48 items-center justify-center">
                                    <Spin />
                                </div>
                            ) : items.length > 0 ? (
                                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                                    {items.map((item) => (
                                        <SelectPromptCard
                                            key={`${item.sourceId}:${item.id}`}
                                            item={item}
                                            isDark={isDark}
                                            onSelect={() => selectPrompt(item.prompt)}
                                        />
                                    ))}
                                </div>
                            ) : (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("prompts.empty")} className="py-12" />
                            )}
                            {query.isFetchingNextPage ? (
                                <div className="py-4 text-center">
                                    <Spin size="small" />
                                </div>
                            ) : null}
                        </div>
                    ) : filteredTextAssets.length > 0 ? (
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
                            {filteredTextAssets.map((asset) => {
                                const groupName = asset.groupId ? groupMap.get(asset.groupId)?.name : undefined;
                                return (
                                    <button
                                        key={asset.id}
                                        type="button"
                                        onClick={() => selectPrompt(asset.data.content)}
                                        className="group flex cursor-pointer flex-col justify-between rounded-[10px] p-3.5 text-left transition-all duration-150 hover:-translate-y-0.5"
                                        style={{
                                            backgroundColor: isDark ? "#18191e" : "#ffffff",
                                            border: isDark
                                                ? "1px solid rgba(255, 255, 255, 0.09)"
                                                : "1px solid rgba(0, 0, 0, 0.08)",
                                        }}
                                    >
                                        <div>
                                            <div className="flex items-center justify-between gap-2">
                                                <span
                                                    className="line-clamp-1 text-[13px] font-semibold"
                                                    style={{ color: isDark ? "#f5f5f5" : "#171717" }}
                                                >
                                                    {asset.title}
                                                </span>
                                                <Wand2
                                                    className="size-3.5 shrink-0 opacity-0 transition group-hover:opacity-80"
                                                    style={{ color: isDark ? "#e5e5e5" : "#262626" }}
                                                />
                                            </div>
                                            <p
                                                className="mt-1.5 line-clamp-4 whitespace-pre-wrap text-xs leading-5"
                                                style={{ color: isDark ? "#a3a3a3" : "#666666" }}
                                            >
                                                {asset.data.content}
                                            </p>
                                        </div>
                                        {groupName || asset.tags?.length ? (
                                            <div className="mt-2.5 flex flex-wrap items-center gap-1">
                                                {groupName ? (
                                                    <span
                                                        className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium"
                                                        style={{
                                                            backgroundColor: isDark ? "rgba(255,255,255,0.08)" : "#f3f3f4",
                                                            color: isDark ? "#d4d4d4" : "#525252",
                                                        }}
                                                    >
                                                        <Folder className="size-2.5" />
                                                        {groupName}
                                                    </span>
                                                ) : null}
                                                {(asset.tags || []).slice(0, 2).map((tag) => (
                                                    <span
                                                        key={tag}
                                                        className="rounded-[5px] px-1.5 py-0.5 text-[10.5px]"
                                                        style={{
                                                            backgroundColor: isDark ? "rgba(255,255,255,0.06)" : "#f5f5f5",
                                                            color: isDark ? "#a3a3a3" : "#737373",
                                                        }}
                                                    >
                                                        {tag}
                                                    </span>
                                                ))}
                                            </div>
                                        ) : null}
                                    </button>
                                );
                            })}
                        </div>
                    ) : (
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("assets.empty")} className="py-12" />
                    )}
                </div>
            </div>
        </Modal>
    );
}

function SelectPromptCard({
    item,
    isDark,
    onSelect,
}: {
    item: Prompt;
    isDark: boolean;
    onSelect: () => void;
}) {
    const [coverFailed, setCoverFailed] = useState(false);

    useEffect(() => {
        setCoverFailed(false);
    }, [item.coverUrl]);

    const rawCover = Boolean(item.coverUrl);
    if (rawCover && coverFailed) return null;

    return (
        <button
            type="button"
            onClick={onSelect}
            className="group relative flex cursor-pointer flex-col overflow-hidden rounded-[10px] text-left transition-all duration-150 hover:-translate-y-0.5"
            style={{
                backgroundColor: isDark ? "#18191e" : "#ffffff",
                border: isDark ? "1px solid rgba(255, 255, 255, 0.09)" : "1px solid rgba(0, 0, 0, 0.07)",
            }}
        >
            <div className="relative aspect-[4/3] w-full overflow-hidden">
                {rawCover ? (
                    <img
                        src={item.coverUrl}
                        alt={item.title}
                        loading="lazy"
                        decoding="async"
                        onError={() => setCoverFailed(true)}
                        className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                    />
                ) : (
                    <div
                        className="flex size-full flex-col justify-between p-3"
                        style={{ backgroundColor: isDark ? "#202229" : "#f7f7f8" }}
                    >
                        <p
                            className="line-clamp-4 whitespace-pre-wrap text-[11px] leading-4"
                            style={{ color: isDark ? "#a3a3a3" : "#666666" }}
                        >
                            {item.prompt}
                        </p>
                        <FileText className="size-3.5 opacity-40" style={{ color: isDark ? "#a3a3a3" : "#737373" }} />
                    </div>
                )}

                {/* 高对比深暗渐变遮罩，在亮色/高饱和海报上也能看清提示词摘要 */}
                <div
                    className={cn(
                        "pointer-events-none absolute inset-0 flex flex-col justify-end bg-gradient-to-t from-black/92 via-black/75 to-black/25 p-2.5 opacity-0 transition-opacity duration-150",
                        "group-hover:opacity-100",
                    )}
                >
                    <p className="line-clamp-3 text-[11px] leading-4 text-white/95 drop-shadow-sm">{item.prompt}</p>
                </div>
            </div>
            <div className="px-2.5 py-2">
                <div
                    className="line-clamp-1 text-xs font-medium"
                    style={{ color: isDark ? "#f5f5f5" : "#171717" }}
                >
                    {item.title}
                </div>
            </div>
        </button>
    );
}
