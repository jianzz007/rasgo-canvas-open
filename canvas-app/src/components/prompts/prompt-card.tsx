import { Bookmark, BookmarkCheck, Copy, FileText, Play, Wand2 } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { cn } from "@/lib/utils";
import { type Prompt } from "@/services/api/prompts";
import { useThemeStore } from "@/stores/use-theme-store";

const CARD_TOOLTIP_COLOR = "rgba(20,20,20,0.95)";
const CARD_ICON_BTN_CLASS = "shadow-sm backdrop-blur-md !size-[26px] !min-w-[26px] !rounded-[7px] !p-0";
const CARD_ICON_BTN_STYLE = {
    background: "rgba(18,18,20,0.74)",
    color: "#f5f5f5",
    borderColor: "rgba(255,255,255,0.16)",
} as const;
const CARD_ICON_SAVED_STYLE = {
    background: "rgba(18,18,20,0.82)",
    color: "#fbbf24",
    borderColor: "rgba(251,191,36,0.45)",
} as const;

/**
 * 提示词卡（深浅色显式适配版）：
 * 1. 有图卡：静默时纯净无字，悬停底栏左侧浮出单行标题，右侧收敛为「去生图 / 复制 / 收藏」图标钮；
 * 2. 区分「原本无封面（纯文本排版卡兜底）」与「封面 URL 404 破图（隐藏整卡）」；
 * 3. compact 变体（选择弹窗）保持兼容。
 */
export function PromptCard({
    item,
    onOpen,
    onCopy,
    onUse,
    useLabel,
    saved = false,
    onToggleSave,
    onCoverError,
    extraAction,
    compact = false,
    reserveInitialAspect = false,
}: {
    item: Prompt;
    onOpen: () => void;
    onCopy: () => void;
    onUse?: () => void;
    useLabel?: string;
    saved?: boolean;
    onToggleSave?: () => void;
    onCoverError?: () => void;
    extraAction?: ReactNode;
    compact?: boolean;
    /**
     * 图片加载完成前按 3:4 预留高度，避免瀑布流首帧因 img 高度为 0 而整体塌陷（仅「灵感」区传入；
     * 提示词库不传，保持原有自然高度瀑布流，零回归）。
     */
    reserveInitialAspect?: boolean;
}) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [coverFailed, setCoverFailed] = useState(false);
    const [coverLoaded, setCoverLoaded] = useState(false);
    const imgRef = useRef<HTMLImageElement>(null);

    useLayoutEffect(() => {
        setCoverFailed(false);
        const el = imgRef.current;
        setCoverLoaded(Boolean(el && el.complete && el.naturalWidth > 0));
    }, [item.coverUrl]);

    const handleCoverError = () => {
        setCoverFailed(true);
        onCoverError?.();
    };

    const rawCover = Boolean(item.coverUrl);
    const hasCover = rawCover && !coverFailed;
    const isVideoItem = Boolean(item.videoUrl || item.imageMode === "video");
    const resolvedUseLabel =
        useLabel ||
        (isVideoItem
            ? t("prompts.useToGenerateVideo", { defaultValue: "去生视频" })
            : t("prompts.useToGenerate", { defaultValue: "去生图" }));
    const copyLabel = t("common.copy", { defaultValue: "复制" }) || "复制";
    const saveLabel = saved
        ? t("prompts.removeFromAssets", { defaultValue: "取消收藏" }) || "取消收藏"
        : t("common.addToAssets", { defaultValue: "加入我的资产" }) || "加入我的资产";

    if (compact) {
        return (
            <div className="group cursor-pointer overflow-hidden rounded-2xl transition-transform duration-200 hover:-translate-y-1" onClick={onOpen}>
                {hasCover ? (
                    <img
                        src={item.coverUrl}
                        alt={item.title}
                        className="aspect-square w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        loading="lazy"
                        onError={handleCoverError}
                    />
                ) : (
                    <span
                        className="grid aspect-square w-full place-items-center"
                        style={{
                            backgroundColor: isDark ? "#18191e" : "#f5f5f5",
                            color: isDark ? "#737373" : "#a3a3a3",
                        }}
                    >
                        <FileText className="size-8" />
                    </span>
                )}
                <div className="px-3 py-2.5">
                    <h2
                        className="line-clamp-1 text-sm font-semibold"
                        style={{ color: isDark ? "#f5f5f5" : "#141414" }}
                    >
                        {item.title}
                    </h2>
                </div>
            </div>
        );
    }

    // 原有封面图但加载 404 时隐藏整卡，避免破图占位；原本无封面的纯文本提示词改走精致排版卡
    if (rawCover && coverFailed) return null;

    const actionButtons = (
        <div className="flex shrink-0 items-center gap-1">
            {onUse ? (
                <Tooltip title={resolvedUseLabel} color={CARD_TOOLTIP_COLOR}>
                    <Button
                        size="small"
                        className={CARD_ICON_BTN_CLASS}
                        style={CARD_ICON_BTN_STYLE}
                        icon={<Wand2 className="size-3.5" />}
                        aria-label={resolvedUseLabel}
                        onClick={(e) => {
                            e.stopPropagation();
                            onUse();
                        }}
                    />
                </Tooltip>
            ) : null}
            <Tooltip title={copyLabel} color={CARD_TOOLTIP_COLOR}>
                <Button
                    size="small"
                    className={CARD_ICON_BTN_CLASS}
                    style={CARD_ICON_BTN_STYLE}
                    icon={<Copy className="size-3.5" />}
                    aria-label={copyLabel}
                    onClick={(e) => {
                        e.stopPropagation();
                        onCopy();
                    }}
                />
            </Tooltip>
            {onToggleSave ? (
                <Tooltip title={saveLabel} color={CARD_TOOLTIP_COLOR}>
                    <Button
                        size="small"
                        className={CARD_ICON_BTN_CLASS}
                        style={saved ? CARD_ICON_SAVED_STYLE : CARD_ICON_BTN_STYLE}
                        icon={saved ? <BookmarkCheck className="size-3.5" /> : <Bookmark className="size-3.5" />}
                        aria-label={saveLabel}
                        onClick={(e) => {
                            e.stopPropagation();
                            onToggleSave();
                        }}
                    />
                </Tooltip>
            ) : extraAction ? (
                <span onClick={(e) => e.stopPropagation()}>{extraAction}</span>
            ) : null}
        </div>
    );

    if (!hasCover) {
        return (
            <div
                onClick={onOpen}
                className="group relative cursor-pointer overflow-hidden rounded-[12px] p-4 transition-all duration-200 hover:-translate-y-0.5"
                style={{
                    backgroundColor: isDark ? "#18191e" : "#ffffff",
                    border: isDark ? "1px solid rgba(255, 255, 255, 0.09)" : "1px solid rgba(0, 0, 0, 0.07)",
                    boxShadow: isDark ? "0 4px 16px rgba(0, 0, 0, 0.28)" : "0 2px 10px rgba(0, 0, 0, 0.03)",
                }}
            >
                <div className="flex items-start justify-between gap-2">
                    <h3
                        className="line-clamp-1 text-[13.5px] font-semibold"
                        style={{ color: isDark ? "#f5f5f5" : "#171717" }}
                    >
                        {item.title}
                    </h3>
                    <FileText
                        className="mt-0.5 size-3.5 shrink-0"
                        style={{ color: isDark ? "#737373" : "#a3a3a3" }}
                    />
                </div>
                <p
                    className="mt-2 line-clamp-5 whitespace-pre-wrap text-xs leading-5"
                    style={{ color: isDark ? "#a3a3a3" : "#666666" }}
                >
                    {item.prompt || item.description}
                </p>
                <div
                    className={cn(
                        "mt-3 flex items-center justify-end gap-1.5 transition-opacity duration-200",
                        "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
                    )}
                >
                    {actionButtons}
                </div>
            </div>
        );
    }

    return (
        <div
            onClick={onOpen}
            className="group relative cursor-pointer overflow-hidden rounded-[12px] transition-all duration-200"
            style={{
                backgroundColor: isDark ? "#18191e" : "#ebebeb",
                boxShadow: isDark ? "inset 0 0 0 1px rgba(255,255,255,0.08)" : "inset 0 0 0 1px rgba(0,0,0,0.05)",
            }}
        >
            <img
                ref={imgRef}
                src={item.coverUrl}
                alt={item.title}
                className="block w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                loading="lazy"
                decoding="async"
                style={reserveInitialAspect && !coverLoaded ? { aspectRatio: "3 / 4" } : undefined}
                onLoad={() => setCoverLoaded(true)}
                onError={handleCoverError}
            />
            {item.videoUrl || item.imageMode === "video" ? (
                <span className="pointer-events-none absolute right-2.5 top-2.5 grid size-6 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm">
                    <Play className="size-3 translate-x-[0.5px] fill-current" />
                </span>
            ) : null}
            <div
                className={cn(
                    "pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-1.5 bg-gradient-to-t from-black/80 via-black/40 to-transparent p-2.5 pt-10 transition-opacity duration-200",
                    "opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
                )}
            >
                <span className="min-w-0 flex-1 truncate pb-0.5 text-[12px] font-medium text-white/95 drop-shadow-sm">
                    {item.title}
                </span>
                {actionButtons}
            </div>
        </div>
    );
}
