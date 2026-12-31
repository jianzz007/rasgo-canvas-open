import { useEffect, useMemo, useRef, useState } from "react";
import { Empty } from "antd";

import { PromptCard } from "@/components/prompts/prompt-card";
import { resolveMediaColumnCount } from "@/lib/card-grid";
import { findSavedPromptAssetId } from "@/lib/workbench-handoff";
import { type Prompt } from "@/services/api/prompts";

/**
 * 提示词瀑布流（提示词库与创作页「灵感」区共用的唯一实现）：
 * - 列数按容器宽度自适应，与提示词库原阈值完全一致（2400/1920/1600/1280/1024/896/640）；
 * - 列间距 gap-5，列内卡片纵向 gap-5，按下标轮转分配到各列（保持提示词库原有排法）；
 * - 卡片一律用 PromptCard（悬停浮出标题 + 去生图/复制/收藏）。
 * 任何一处视觉或交互调整只改这里，两个入口自动同步，避免再出现两套不一致。
 */

export function resolvePromptColumnCount(width: number): number {
    return resolveMediaColumnCount(width);
}

/**
 * 基于容器宽度的响应式列数：
 * - 首帧用窗口可用宽度做预估，杜绝进入页面瞬间闪烁/卡死单列；
 * - 同时挂载 ResizeObserver + window.resize + 有上限的首帧兜底轮询，兼容普通浏览器与内嵌 webview。
 */
export function usePromptColumns() {
    const containerRef = useRef<HTMLDivElement>(null);
    const [containerWidth, setContainerWidth] = useState(() => {
        if (typeof window === "undefined") return 1280;
        const chrome = window.innerWidth < 768 ? 24 : 280;
        return Math.max(320, window.innerWidth - chrome);
    });
    const [colCount, setColCount] = useState(() => resolvePromptColumnCount(containerWidth));

    useEffect(() => {
        let timer: number | undefined;
        let attempts = 0;
        const measure = () => {
            const width = containerRef.current?.clientWidth || 0;
            if (width > 0) {
                setContainerWidth((prev) => (Math.abs(prev - width) < 4 ? prev : width));
                const next = resolvePromptColumnCount(width);
                setColCount((prev) => (prev === next ? prev : next));
            } else if (attempts < 20) {
                attempts += 1;
                timer = window.setTimeout(measure, 60);
            }
        };
        measure();
        let ro: ResizeObserver | undefined;
        if (typeof ResizeObserver === "function" && containerRef.current) {
            ro = new ResizeObserver(measure);
            ro.observe(containerRef.current);
        }
        window.addEventListener("resize", measure);
        return () => {
            if (timer) window.clearTimeout(timer);
            ro?.disconnect();
            window.removeEventListener("resize", measure);
        };
    }, []);

    return { containerRef, colCount, containerWidth };
}

export interface PromptMasonryProps {
    items: Prompt[];
    colCount: number;
    savedPromptMap: Map<string, string>;
    onOpen: (item: Prompt) => void;
    onCopy: (item: Prompt) => void;
    onUse: (item: Prompt) => void;
    getUseLabel?: (item: Prompt) => string;
    onToggleSave: (item: Prompt) => void;
    onImageError?: (item: Prompt) => void;
    emptyText: string;
    /** 透传给 PromptCard：图片加载前按 3:4 预留高度（仅灵感区传入，提示词库不传）。 */
    reserveInitialAspect?: boolean;
}

export function PromptMasonry({
    items,
    colCount,
    savedPromptMap,
    onOpen,
    onCopy,
    onUse,
    getUseLabel,
    onToggleSave,
    onImageError,
    emptyText,
    reserveInitialAspect = false,
}: PromptMasonryProps) {
    const columns = useMemo(() => {
        const cols: Prompt[][] = Array.from({ length: colCount }, () => []);
        items.forEach((item, index) => {
            cols[index % colCount].push(item);
        });
        return cols;
    }, [items, colCount]);

    if (items.length === 0) {
        return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText} className="py-16" />;
    }

    return (
        <div className="grid gap-2.5 sm:gap-4" style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}>
            {columns.map((colItems, colIndex) => (
                <div key={colIndex} className="flex min-w-0 flex-col gap-2.5 sm:gap-4">
                    {colItems.map((item) => (
                        <PromptCard
                            key={`${item.sourceId}:${item.id}`}
                            item={item}
                            onOpen={() => onOpen(item)}
                            onCopy={() => onCopy(item)}
                            onUse={() => onUse(item)}
                            useLabel={getUseLabel ? getUseLabel(item) : undefined}
                            saved={Boolean(findSavedPromptAssetId(savedPromptMap, item))}
                            onToggleSave={() => onToggleSave(item)}
                            onCoverError={onImageError ? () => onImageError(item) : undefined}
                            reserveInitialAspect={reserveInitialAspect}
                        />
                    ))}
                </div>
            ))}
        </div>
    );
}
