import { Check, ChevronDown, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Dropdown } from "antd";
import type { MenuProps } from "antd";

import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/use-theme-store";

export type SlidingTabItem<T extends string = string> = {
    key: T;
    label: ReactNode;
    count?: number;
    icon?: ReactNode;
    disabled?: boolean;
};

const THUMB_TRANSITION =
    "transform 260ms cubic-bezier(0.22, 1, 0.36, 1), width 260ms cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * 统一风格滑块 Tab（外轨 8px 圆角 + 内滑块 6px 同心圆角）：
 * - 禁用 ResizeObserver / rAF（内嵌浏览器静默不回调），用 offsetLeft/offsetWidth + setTimeout 兜底 + resize 监听；
 * - 深浅色全部按 isDark 显式内联着色，避免 dark:text-* 被 text-* 吃掉。
 */
export function SlidingTabs<T extends string>({
    items,
    value,
    onChange,
    size = "md",
    scrollable = false,
    fullWidth = false,
    tone = "auto",
    className,
}: {
    items: SlidingTabItem<T>[];
    value: T;
    onChange: (key: T) => void;
    size?: "sm" | "md";
    scrollable?: boolean;
    fullWidth?: boolean;
    /** "dark" 用于恒深容器（如 3D 舞台 / 磨砂黑浮条），防止浅色主题下反色吃字 */
    tone?: "auto" | "dark";
    className?: string;
}) {
    const storeIsDark = useThemeStore((state) => state.theme) === "dark";
    const isDark = tone === "dark" ? true : storeIsDark;
    const trackRef = useRef<HTMLDivElement>(null);
    const buttonRefs = useRef<Map<T, HTMLButtonElement>>(new Map());
    const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
    const [animateThumb, setAnimateThumb] = useState(false);

    const itemsSignature = items.map((item) => `${item.key}:${item.count ?? ""}`).join("|");

    useEffect(() => {
        let timer: number | undefined;
        let animTimer: number | undefined;
        let attempts = 0;

        const measure = () => {
            const activeBtn = buttonRefs.current.get(value);
            if (!activeBtn) {
                setThumb(null);
                return;
            }
            const w = activeBtn.offsetWidth;
            const x = activeBtn.offsetLeft;
            if (w <= 0 && attempts < 8) {
                attempts += 1;
                timer = window.setTimeout(measure, 40);
                return;
            }
            if (w > 0) {
                setThumb({ x, w });
                animTimer = window.setTimeout(() => setAnimateThumb(true), 20);
            }
        };

        measure();
        if (document.fonts?.ready) {
            void document.fonts.ready.then(measure);
        }
        window.addEventListener("resize", measure);
        return () => {
            if (timer) window.clearTimeout(timer);
            if (animTimer) window.clearTimeout(animTimer);
            window.removeEventListener("resize", measure);
        };
    }, [value, size, fullWidth, itemsSignature]);

    useEffect(() => {
        if (!scrollable && fullWidth) return;
        const activeBtn = buttonRefs.current.get(value);
        activeBtn?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }, [value, scrollable, fullWidth]);

    const heightClass = size === "sm" ? "h-8" : "h-9";
    const btnHeightClass = size === "sm" ? "h-6 px-2.5 text-xs" : "h-[28px] px-3 text-[13px]";

    const trackContent = (
        <div
            ref={trackRef}
            className={cn(
                "relative items-center rounded-[8px] p-[3px] select-none",
                fullWidth ? "flex w-full" : "inline-flex",
                heightClass,
            )}
            style={{
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.055)" : "rgba(0, 0, 0, 0.048)",
            }}
        >
            <span
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-[3px] z-0 rounded-[6px]"
                style={{
                    height: "calc(100% - 6px)",
                    width: thumb ? `${thumb.w}px` : 0,
                    transform: thumb ? `translateX(${thumb.x}px)` : "translateX(0px)",
                    opacity: thumb ? 1 : 0,
                    transition: animateThumb ? THUMB_TRANSITION : "none",
                    backgroundColor: isDark ? "rgba(255, 255, 255, 0.13)" : "#ffffff",
                    boxShadow: "none",
                }}
            />
            {items.map((item) => {
                const active = item.key === value;
                return (
                    <button
                        key={item.key}
                        ref={(el) => {
                            if (el) buttonRefs.current.set(item.key, el);
                            else buttonRefs.current.delete(item.key);
                        }}
                        type="button"
                        disabled={item.disabled}
                        onClick={() => {
                            if (!item.disabled) onChange(item.key);
                        }}
                        aria-pressed={active}
                        className={cn(
                            "relative z-10 inline-flex items-center justify-center gap-1.5 rounded-[6px] whitespace-nowrap transition-colors duration-150",
                            fullWidth ? "min-w-0 flex-1" : "shrink-0",
                            item.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                            btnHeightClass,
                        )}
                        style={{
                            fontSize: size === "sm" ? 12 : 13,
                            lineHeight: 1,
                            color: active
                                ? isDark
                                    ? "#fafafa"
                                    : "#141414"
                                : tone === "dark"
                                  ? "rgba(255, 255, 255, 0.65)"
                                  : "var(--muted-foreground)",
                            fontWeight: active ? 600 : 500,
                        }}
                    >
                        {item.icon}
                        <span className="truncate">{item.label}</span>
                        {item.count !== undefined ? (
                            <span
                                className="text-[11px] tabular-nums"
                                style={{ opacity: active ? 0.65 : 0.5 }}
                            >
                                {item.count}
                            </span>
                        ) : null}
                    </button>
                );
            })}
        </div>
    );

    if (scrollable) {
        return (
            <div className={cn("hide-scrollbar max-w-full overflow-x-auto", className)}>
                {trackContent}
            </div>
        );
    }

    return (
        <div className={cn(fullWidth ? "flex w-full" : "hide-scrollbar inline-flex max-w-full overflow-x-auto", className)}>
            {trackContent}
        </div>
    );
}

/**
 * 带「更多 ▾」下拉收起的分类滑块栏（彻底替代窄容器中难发现的横向滚动）：
 * - 超出 maxVisible 的项自动收进右侧「更多 ▾」下拉菜单；
 * - 选中下拉内的某项时，「更多」按钮直接显示该分类名并高亮，随时一键切换。
 */
export function OverflowCategoryBar<T extends string>({
    items,
    value,
    onChange,
    maxVisible,
    size = "sm",
    moreLabel = "更多",
    className,
}: {
    items: SlidingTabItem<T>[];
    value: T;
    onChange: (key: T) => void;
    maxVisible: number;
    size?: "sm" | "md";
    moreLabel?: string;
    className?: string;
}) {
    const isDark = useThemeStore((state) => state.theme) === "dark";

    if (items.length <= maxVisible) {
        return <SlidingTabs size={size} items={items} value={value} onChange={onChange} className={className} />;
    }

    const visibleItems = items.slice(0, Math.max(1, maxVisible));
    const overflowItems = items.slice(Math.max(1, maxVisible));
    const activeOverflow = overflowItems.find((item) => item.key === value);

    const dropdownItems: MenuProps["items"] = overflowItems.map((item) => ({
        key: item.key,
        label: (
            <span className="flex min-w-[92px] items-center justify-between gap-4">
                <span>{item.label}</span>
                {item.key === value ? (
                    <Check className="size-3.5 shrink-0" />
                ) : item.count !== undefined ? (
                    <span className="text-[11px] tabular-nums opacity-55">{item.count}</span>
                ) : null}
            </span>
        ),
        onClick: () => onChange(item.key),
    }));

    const heightClass = size === "sm" ? "h-8 px-2.5 text-xs rounded-[7px]" : "h-9 px-3 text-[13px] rounded-[8px]";

    return (
        <div className={cn("inline-flex max-w-full items-center gap-1.5", className)}>
            <SlidingTabs
                size={size}
                items={visibleItems}
                value={activeOverflow ? ("" as T) : value}
                onChange={onChange}
            />
            <Dropdown trigger={["click"]} placement="bottomLeft" menu={{ items: dropdownItems }}>
                <button
                    type="button"
                    className={cn(
                        "inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap transition-colors duration-150",
                        heightClass,
                    )}
                    style={
                        activeOverflow
                            ? {
                                  backgroundColor: isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.09)",
                                  boxShadow: "none",
                                  color: isDark ? "#fafafa" : "#141414",
                                  fontWeight: 600,
                              }
                            : {
                                  backgroundColor: isDark ? "rgba(255, 255, 255, 0.055)" : "rgba(0, 0, 0, 0.048)",
                                  color: "var(--muted-foreground)",
                                  fontWeight: 500,
                              }
                    }
                >
                    <span className="max-w-[84px] truncate">{activeOverflow ? activeOverflow.label : moreLabel}</span>
                    <ChevronDown className="size-3.5 shrink-0 opacity-65" />
                </button>
            </Dropdown>
        </div>
    );
}

/**
 * 与 SlidingTabs 高度（md=36px / sm=32px）与圆角（8px / 7px）严格对齐的搜索框。
 */
export function ToolbarSearchInput({
    value,
    onChange,
    placeholder,
    size = "md",
    className,
}: {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    size?: "sm" | "md";
    className?: string;
}) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [focused, setFocused] = useState(false);

    return (
        <div
            className={cn(
                "flex items-center gap-2 transition-colors duration-150",
                size === "sm" ? "h-8 rounded-[7px] px-2.5" : "h-9 rounded-[8px] px-3",
                className,
            )}
            style={{
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.055)" : "#ffffff",
                border: focused
                    ? isDark
                        ? "1px solid rgba(255, 255, 255, 0.28)"
                        : "1px solid rgba(0, 0, 0, 0.28)"
                    : isDark
                      ? "1px solid rgba(255, 255, 255, 0.09)"
                      : "1px solid rgba(0, 0, 0, 0.08)",
                boxShadow: isDark ? "none" : "0 1px 2px rgba(0, 0, 0, 0.02)",
            }}
        >
            <Search
                className="size-3.5 shrink-0"
                style={{ color: isDark ? "#737373" : "#a3a3a3" }}
            />
            <input
                type="text"
                value={value}
                onChange={(event) => onChange(event.target.value)}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                placeholder={placeholder}
                className={cn(
                    "min-w-0 flex-1 bg-transparent outline-none placeholder:text-neutral-400 dark:placeholder:text-neutral-500",
                    size === "sm" ? "text-xs" : "text-[13px]",
                )}
                style={{ color: isDark ? "#f5f5f5" : "#171717" }}
            />
            {value ? (
                <button
                    type="button"
                    onClick={() => onChange("")}
                    aria-label="Clear"
                    className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-[4px] transition hover:opacity-80"
                    style={{
                        backgroundColor: isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.08)",
                        color: isDark ? "#e5e5e5" : "#525252",
                    }}
                >
                    <X className="size-2.5" />
                </button>
            ) : null}
        </div>
    );
}
