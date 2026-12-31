import { ChevronUp } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/use-theme-store";

/**
 * 返回顶部按钮（与提示词库同款：36px 方块、圆角 8px、深浅两套描边与投影、悬停微放大）：
 * - 提示词库、创作页共用这一份，避免两处样式各写一套；
 * - 显示条件（滚过 400px）与滚动容器由调用方决定，这里只负责外观与过渡；
 * - 定位交给 className（提示词库是内容区 absolute，创作页是自己整块滚动的容器用 fixed）。
 */
export function BackToTopButton({
    show,
    onClick,
    className,
}: {
    show: boolean;
    onClick: () => void;
    className?: string;
}) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    return (
        <button
            type="button"
            aria-label={t("common.backToTop")}
            title={t("common.backToTop")}
            onClick={onClick}
            className={cn(
                "z-40 grid size-9 cursor-pointer place-items-center rounded-[8px] transition-all duration-200 hover:scale-105",
                className,
                show ? "opacity-100" : "pointer-events-none translate-y-2 opacity-0",
            )}
            style={{
                backgroundColor: isDark ? "rgba(38, 38, 42, 0.94)" : "rgba(255, 255, 255, 0.95)",
                border: isDark ? "1px solid rgba(255, 255, 255, 0.12)" : "1px solid rgba(0, 0, 0, 0.08)",
                color: isDark ? "#e5e5e5" : "#404040",
                boxShadow: isDark ? "0 6px 18px rgba(0, 0, 0, 0.45)" : "0 4px 14px rgba(0, 0, 0, 0.08)",
            }}
        >
            <ChevronUp className="size-5" />
        </button>
    );
}
