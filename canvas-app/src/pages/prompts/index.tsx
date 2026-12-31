import { type UIEvent, useEffect, useMemo, useRef, useState } from "react";
import { App } from "antd";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import { BackToTopButton } from "@/components/ui/back-to-top";
import { PromptMasonry, usePromptColumns } from "@/components/prompts/prompt-masonry";
import { usePromptList } from "@/components/prompts/use-prompt-list";
import { OverflowCategoryBar, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { CountBadge } from "@/components/ui/surface-controls";
import { PromptDetailDialog } from "./components/prompt-detail-dialog";
import { useCopyText } from "@/hooks/use-copy-text";
import { cn } from "@/lib/utils";
import { useAssetStore } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { ALL_PROMPTS_OPTION, getAllPrompts, type Prompt } from "@/services/api/prompts";
import { isSensitivePromptText, PROMPTS_HIDE_SENSITIVE_EVENT, PROMPTS_HIDE_SENSITIVE_KEY } from "@/lib/image-safety";
import {
    derivePromptCategory,
    PROMPT_CATEGORY_DISPLAY_ORDER,
    type PromptCategoryKey,
} from "@/lib/prompt-category";
import {
    buildSavedPromptMap,
    findSavedPromptAssetId,
    isVideoPrompt,
    sendPromptToImageWorkbench,
    sendPromptToVideoWorkbench,
} from "@/lib/workbench-handoff";
import { usePromptSaveToggle } from "@/components/prompts/use-prompt-save-toggle";

const EMPTY_TAGS: string[] = [];
const SKELETON_ASPECTS = ["aspect-[3/4]", "aspect-square", "aspect-[4/5]", "aspect-[4/3]"] as const;

export default function PromptsPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const navigate = useNavigate();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const [titleKeyword, setTitleKeyword] = useState("");
    const [selectedCategory, setSelectedCategory] = useState<PromptCategoryKey | typeof ALL_PROMPTS_OPTION>(
        ALL_PROMPTS_OPTION,
    );
    const [selectedPrompt, setSelectedPrompt] = useState<Prompt | null>(null);
    const [showBackTop, setShowBackTop] = useState(false);
    const [scrolled, setScrolled] = useState(false);
    const mainScrollRef = useRef<HTMLDivElement>(null);
    const [hideSensitive, setHideSensitive] = useState(() => localStorage.getItem(PROMPTS_HIDE_SENSITIVE_KEY) !== "0");
    const assets = useAssetStore((state) => state.assets);
    const copyText = useCopyText();
    const { containerRef, colCount, containerWidth } = usePromptColumns();

    const savedPromptMap = useMemo(() => buildSavedPromptMap(assets), [assets]);

    const { query, items: promptItems, total: totalPrompts } = usePromptList({
        keyword: titleKeyword,
        tags: EMPTY_TAGS,
        category: ALL_PROMPTS_OPTION,
        derivedCategory: selectedCategory === ALL_PROMPTS_OPTION ? undefined : selectedCategory,
        hideSensitive,
    });

    useEffect(() => {
        if (query.isError) message.error(query.error instanceof Error ? query.error.message : t("prompts.loadFailed"));
    }, [message, query.error, query.isError, t]);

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

    // 收藏与创作页灵感区共用同一实现：未登录先唤起登录窗，续行时按最新资产判定
    const toggleSavePrompt = usePromptSaveToggle();

    // 文案与行为一致：视频类提示词（卡片/详情显示「去生视频」）进视频工作台，其余进生图工作台
    const handleUsePrompt = (item: Prompt) => {
        const sent = isVideoPrompt(item)
            ? sendPromptToVideoWorkbench(item.prompt, navigate)
            : sendPromptToImageWorkbench(item.prompt, navigate);
        if (sent) setSelectedPrompt(null);
    };

    const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
        const target = event.currentTarget;
        setScrolled(target.scrollTop > 8);
        setShowBackTop(target.scrollTop > 400);
        if (
            query.hasNextPage &&
            !query.isFetchingNextPage &&
            target.scrollTop + target.clientHeight >= target.scrollHeight - 160
        ) {
            void query.fetchNextPage();
        }
    };

    const autoFillRef = useRef<{ length: number; attempts: number }>({ length: -1, attempts: 0 });
    useEffect(() => {
        if (!query.hasNextPage || query.isFetching || query.isFetchingNextPage || query.isError) return;
        if (autoFillRef.current.length !== promptItems.length) {
            autoFillRef.current = { length: promptItems.length, attempts: 0 };
        }
        if (autoFillRef.current.attempts >= 6) return;
        const fillIfNotScrollable = () => {
            const node = mainScrollRef.current;
            if (!node || node.scrollHeight - node.clientHeight > 60) return;
            autoFillRef.current.attempts += 1;
            void query.fetchNextPage();
        };
        const timer = window.setTimeout(fillIfNotScrollable, 500);
        const onResize = () => {
            autoFillRef.current.attempts = 0;
            fillIfNotScrollable();
        };
        window.addEventListener("resize", onResize);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener("resize", onResize);
        };
    }, [promptItems.length, query.hasNextPage, query.isFetching, query.isFetchingNextPage, query.isError]);

    const backToTop = () => {
        mainScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    };

    const [allCategoryCounts, setAllCategoryCounts] = useState<Map<PromptCategoryKey, number>>(new Map());
    const loadedKeyRef = useRef<string | null>(null);

    useEffect(() => {
        const key = hideSensitive ? "1" : "0";
        if (loadedKeyRef.current === key) return;
        loadedKeyRef.current = key;
        let canceled = false;
        void (async () => {
            try {
                const all = await getAllPrompts();
                if (canceled) return;
                const nextCat = new Map<PromptCategoryKey, number>();
                for (const item of all) {
                    if (
                        hideSensitive &&
                        isSensitivePromptText([item.title, item.description || "", (item.tags || []).join(" ")])
                    ) {
                        continue;
                    }
                    const category = derivePromptCategory(item);
                    nextCat.set(category, (nextCat.get(category) || 0) + 1);
                }
                setAllCategoryCounts(nextCat);
            } catch {
                loadedKeyRef.current = null;
            }
        })();
        return () => {
            canceled = true;
        };
    }, [hideSensitive]);

    const categoryTabItems = useMemo<SlidingTabItem<PromptCategoryKey | typeof ALL_PROMPTS_OPTION>[]>(() => {
        const loaded = allCategoryCounts.size > 0;
        const cats = PROMPT_CATEGORY_DISPLAY_ORDER.filter(
            (key) => !loaded || (allCategoryCounts.get(key) || 0) > 0,
        ).map((key) => ({
            key,
            label: t(`prompts.cats.${key}`),
        }));
        return [{ key: ALL_PROMPTS_OPTION, label: t("common.all") }, ...cats];
    }, [allCategoryCounts, t]);

    // 根据主区可用宽度决定直接展示几个分类，超出自动收入「更多 ▾」下拉，避免隐形横向裁切
    const maxVisibleCategories =
        containerWidth >= 1080
            ? categoryTabItems.length
            : containerWidth >= 900
              ? 7
              : containerWidth >= 740
                ? 5
                : containerWidth >= 560
                  ? 4
                  : 3;

    const visibleItems = promptItems;

    const selectedIndex = useMemo(() => {
        if (!selectedPrompt) return -1;
        return visibleItems.findIndex(
            (item) => item.sourceId === selectedPrompt.sourceId && item.id === selectedPrompt.id,
        );
    }, [selectedPrompt, visibleItems]);

    const handlePrevPrompt =
        selectedIndex > 0 ? () => setSelectedPrompt(visibleItems[selectedIndex - 1]) : undefined;
    const handleNextPrompt =
        selectedIndex >= 0 && selectedIndex < visibleItems.length - 1
            ? () => setSelectedPrompt(visibleItems[selectedIndex + 1])
            : undefined;

    return (
        <div
            className="relative flex h-full flex-col overflow-hidden"
            style={{
                backgroundColor: isDark ? "#101114" : "#f7f7f7",
                color: isDark ? "#f5f5f5" : "#171717",
            }}
        >
            <main
                ref={mainScrollRef}
                className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 sm:px-6"
                onScroll={handleListScroll}
            >
                <div ref={containerRef} className="w-full">
                    <div
                        className="sticky top-0 z-30 -mx-4 px-4 pb-3 pt-4 sm:-mx-6 sm:px-6"
                        style={{
                            backgroundColor: isDark ? "#101114" : "#f7f7f7",
                        }}
                    >
                        <div className="flex items-center gap-2">
                            <h1
                                className="!m-0 text-[19px] font-semibold leading-none tracking-tight"
                                style={{ color: isDark ? "#f5f5f5" : "#141414" }}
                            >
                                {t("prompts.library")}
                            </h1>
                            <CountBadge count={totalPrompts} />
                        </div>

                        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3">
                            <OverflowCategoryBar
                                items={categoryTabItems}
                                value={selectedCategory}
                                onChange={setSelectedCategory}
                                maxVisible={maxVisibleCategories}
                                size="md"
                            />
                            <ToolbarSearchInput
                                value={titleKeyword}
                                onChange={setTitleKeyword}
                                placeholder={t("prompts.search")}
                                className="w-full shrink-0 sm:w-64 lg:w-72"
                            />
                        </div>
                        <div
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-x-0 top-full h-6 transition-opacity duration-200"
                            style={{
                                opacity: scrolled ? 1 : 0,
                                background: isDark
                                    ? "linear-gradient(to bottom, #101114 0%, rgba(16, 17, 20, 0.65) 45%, rgba(16, 17, 20, 0) 100%)"
                                    : "linear-gradient(to bottom, #f7f7f7 0%, rgba(247, 247, 247, 0.65) 45%, rgba(247, 247, 247, 0) 100%)",
                            }}
                        />
                    </div>

                    <section className="mt-5 min-w-0">
                        {query.isLoading ? (
                            <PromptSkeletonGrid colCount={colCount} isDark={isDark} />
                        ) : (
                            <PromptMasonry
                                items={visibleItems}
                                colCount={colCount}
                                savedPromptMap={savedPromptMap}
                                onOpen={setSelectedPrompt}
                                onUse={handleUsePrompt}
                                onToggleSave={toggleSavePrompt}
                                onCopy={(item) => copyText(item.prompt, t("common.promptCopied"))}
                                emptyText={t("prompts.empty")}
                            />
                        )}
                        {query.isFetchingNextPage ? (
                            <div className="mt-6 flex items-center justify-center gap-1.5 py-2">
                                <span
                                    className="size-1.5 animate-pulse rounded-full"
                                    style={{ backgroundColor: isDark ? "#737373" : "#a3a3a3" }}
                                />
                                <span
                                    className="size-1.5 animate-pulse rounded-full [animation-delay:150ms]"
                                    style={{ backgroundColor: isDark ? "#737373" : "#a3a3a3" }}
                                />
                                <span
                                    className="size-1.5 animate-pulse rounded-full [animation-delay:300ms]"
                                    style={{ backgroundColor: isDark ? "#737373" : "#a3a3a3" }}
                                />
                            </div>
                        ) : null}
                    </section>
                </div>
            </main>

            <PromptDetailDialog
                prompt={selectedPrompt}
                onClose={() => setSelectedPrompt(null)}
                onCopy={(prompt) => copyText(prompt, t("common.promptCopied"))}
                onUsePrompt={handleUsePrompt}
                isSaved={selectedPrompt ? Boolean(findSavedPromptAssetId(savedPromptMap, selectedPrompt)) : false}
                onToggleSave={toggleSavePrompt}
                onPrev={handlePrevPrompt}
                onNext={handleNextPrompt}
            />

            <BackToTopButton
                show={showBackTop}
                onClick={backToTop}
                className="absolute bottom-6 right-6"
            />
        </div>
    );
}

function PromptSkeletonGrid({ colCount, isDark }: { colCount: number; isDark: boolean }) {
    const columns = Array.from({ length: colCount }, (_, colIdx) =>
        Array.from({ length: 3 }, (__, rowIdx) => SKELETON_ASPECTS[(colIdx + rowIdx) % SKELETON_ASPECTS.length]),
    );
    return (
        <div className="grid gap-3 sm:gap-4" style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}>
            {columns.map((aspects, colIdx) => (
                <div key={colIdx} className="flex min-w-0 flex-col gap-3 sm:gap-4">
                    {aspects.map((aspectClass, rowIdx) => (
                        <div
                            key={rowIdx}
                            className={cn("w-full animate-pulse rounded-[12px]", aspectClass)}
                            style={{
                                backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.06)",
                            }}
                        />
                    ))}
                </div>
            ))}
        </div>
    );
}

