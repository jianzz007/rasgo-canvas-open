import type { ButtonHTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/use-theme-store";

export type SurfaceButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type SurfaceButtonSize = "sm" | "md" | "icon-sm" | "icon-md";

/**
 * 全站统一的 shadcn/ui 中性风按钮原语（8px / 7px 圆角 + 显式深浅色，避免暗色模式文字被覆盖）。
 */
export function SurfaceButton({
    variant = "secondary",
    size = "md",
    className,
    style,
    children,
    ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: SurfaceButtonVariant;
    size?: SurfaceButtonSize;
    children?: ReactNode;
}) {
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const sizeClass =
        size === "sm"
            ? "h-8 rounded-[7px] px-3 text-xs gap-1.5"
            : size === "icon-sm"
              ? "size-8 rounded-[7px] p-0"
              : size === "icon-md"
                ? "size-9 rounded-[8px] p-0"
                : "h-9 rounded-[8px] px-3.5 text-[13px] gap-1.5";

    const variantStyle =
        variant === "primary"
            ? {
                  backgroundColor: isDark ? "#f5f5f5" : "#171717",
                  color: isDark ? "#171717" : "#fafafa",
                  border: "1px solid transparent",
              }
            : variant === "danger"
              ? {
                    backgroundColor: isDark ? "rgba(239, 68, 68, 0.14)" : "rgba(220, 38, 38, 0.08)",
                    border: isDark ? "1px solid rgba(239, 68, 68, 0.30)" : "1px solid rgba(220, 38, 38, 0.22)",
                    color: isDark ? "#f87171" : "#dc2626",
                }
              : variant === "ghost"
                ? {
                      backgroundColor: "transparent",
                      border: "1px solid transparent",
                      color: isDark ? "#d4d4d4" : "#525252",
                  }
                : {
                      backgroundColor: isDark ? "rgba(255, 255, 255, 0.055)" : "#ffffff",
                      border: isDark ? "1px solid rgba(255, 255, 255, 0.09)" : "1px solid rgba(0, 0, 0, 0.08)",
                      color: isDark ? "#e5e5e5" : "#262626",
                      boxShadow: isDark ? "none" : "0 1px 2px rgba(0, 0, 0, 0.02)",
                  };

    return (
        <button
            type="button"
            {...rest}
            className={cn(
                "inline-flex shrink-0 cursor-pointer items-center justify-center font-medium whitespace-nowrap transition hover:opacity-88 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45",
                sizeClass,
                className,
            )}
            style={{ ...variantStyle, ...style }}
        >
            {children}
        </button>
    );
}

/**
 * 标题旁视觉居中对齐的计数角标（与 !m-0 leading-none 中文标题对齐）。
 */
export function CountBadge({ count, className }: { count: number | string; className?: string }) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    return (
        <span
            className={cn(
                "inline-flex h-5 translate-y-[1.5px] items-center justify-center rounded-[6px] px-1.5 text-[11px] font-medium leading-none tabular-nums",
                className,
            )}
            style={{
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.055)",
                color: isDark ? "#d4d4d4" : "#525252",
            }}
        >
            {count}
        </span>
    );
}
