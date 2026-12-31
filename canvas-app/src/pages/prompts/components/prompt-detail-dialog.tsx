import { Bookmark, BookmarkCheck, ChevronLeft, ChevronRight, Copy, Wand2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Image, Modal, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { displayTag, isMeaningfulTag } from "@/lib/prompt-tags";
import { cn } from "@/lib/utils";
import { formatPromptDate, type Prompt } from "@/services/api/prompts";
import { useThemeStore } from "@/stores/use-theme-store";

export function PromptDetailDialog({
    prompt,
    onClose,
    onCopy,
    onSaveAsset,
    onUsePrompt,
    usePromptLabel,
    isSaved = false,
    onToggleSave,
    onPrev,
    onNext,
}: {
    prompt: Prompt | null;
    onClose: () => void;
    onCopy: (prompt: string) => void;
    onSaveAsset?: (prompt: Prompt) => void;
    onUsePrompt?: (prompt: Prompt) => void;
    usePromptLabel?: string;
    isSaved?: boolean;
    onToggleSave?: (prompt: Prompt) => void;
    onPrev?: () => void;
    onNext?: () => void;
}) {
    const { i18n, t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const zhLocale = Boolean(i18n.language?.startsWith("zh"));
    const [activeIndex, setActiveIndex] = useState(0);

    const galleryImages = useMemo(() => {
        if (!prompt) return [];
        const list = [prompt.coverUrl, ...(prompt.referenceImageUrls || [])].filter((url): url is string => Boolean(url));
        return Array.from(new Set(list));
    }, [prompt]);

    useEffect(() => {
        setActiveIndex(0);
    }, [prompt?.sourceId, prompt?.id]);

    useEffect(() => {
        if (!prompt || (!onPrev && !onNext)) return;
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
                return;
            }
            if (event.key === "ArrowLeft" && onPrev) {
                event.preventDefault();
                onPrev();
            } else if (event.key === "ArrowRight" && onNext) {
                event.preventDefault();
                onNext();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [prompt, onPrev, onNext]);

    const cleanedTags = useMemo(() => {
        if (!prompt?.tags?.length) return [];
        const seen = new Set<string>();
        const result: string[] = [];
        for (const tag of prompt.tags) {
            if (!isMeaningfulTag(tag)) continue;
            const label = displayTag(tag, zhLocale);
            if (!seen.has(label)) {
                seen.add(label);
                result.push(label);
            }
        }
        return result;
    }, [prompt, zhLocale]);

    const hasVideo = Boolean(prompt?.videoUrl);
    const hasGallery = hasVideo || galleryImages.length > 0;
    const currentImage = galleryImages[activeIndex] || galleryImages[0];
    const canToggleOrSave = Boolean(onToggleSave || onSaveAsset);

    const handleSaveAction = () => {
        if (!prompt) return;
        if (onToggleSave) onToggleSave(prompt);
        else onSaveAsset?.(prompt);
    };

    const primaryBtnStyle = {
        backgroundColor: isDark ? "#f5f5f5" : "#171717",
        color: isDark ? "#171717" : "#fafafa",
    } as const;

    const modalSurfaceBg = isDark ? "#18191e" : "#ffffff";

    const secondaryBtnStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.12)" : "1px solid rgba(0, 0, 0, 0.12)",
        color: isDark ? "#e5e5e5" : "#262626",
    } as const;

    const resolvedUseLabel =
        usePromptLabel ||
        (hasVideo || prompt?.imageMode === "video"
            ? t("prompts.useToGenerateVideo", { defaultValue: "去生视频" })
            : t("prompts.useToGenerate", { defaultValue: "去生图" }));

    return (
        <Modal
            title={null}
            open={Boolean(prompt)}
            onCancel={onClose}
            footer={null}
            closable={false}
            width={hasGallery ? 920 : 600}
            centered
            destroyOnHidden
            styles={{
                container: { padding: 0, overflow: "hidden", backgroundColor: modalSurfaceBg },
                body: { padding: 0, overflow: "hidden", backgroundColor: modalSurfaceBg },
            }}
        >
            {prompt ? (
                <div
                    className={cn("relative flex flex-col", hasGallery ? "md:h-[min(82vh,640px)] md:flex-row" : "max-h-[82vh]")}
                    style={{ backgroundColor: modalSurfaceBg }}
                >
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t("common.close")}
                        className="absolute right-3.5 top-3.5 z-20 grid size-8 cursor-pointer place-items-center rounded-[8px] backdrop-blur transition hover:opacity-85"
                        style={{
                            backgroundColor: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.06)",
                            color: isDark ? "#e5e5e5" : "#525252",
                        }}
                    >
                        <X className="size-4" />
                    </button>

                    {hasGallery ? (
                        <div
                            className="relative flex flex-col justify-between p-4 md:w-[52%] md:shrink-0"
                            style={{
                                backgroundColor: isDark ? "#141416" : "#f2f2f3",
                                borderRight: isDark ? "1px solid rgba(255, 255, 255, 0.07)" : "1px solid rgba(0, 0, 0, 0.06)",
                            }}
                        >
                            <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl">
                                {hasVideo && prompt?.videoUrl ? (
                                    <video
                                        src={prompt.videoUrl}
                                        poster={prompt.coverUrl || undefined}
                                        controls
                                        playsInline
                                        preload="metadata"
                                        className="max-h-[46vh] w-full rounded-xl bg-black object-contain md:max-h-[calc(min(82vh,640px)-96px)]"
                                    />
                                ) : (
                                    <Image.PreviewGroup items={galleryImages}>
                                        <Image
                                            src={currentImage}
                                            alt={prompt.title}
                                            className="max-h-[46vh] w-auto max-w-full rounded-xl object-contain md:max-h-[calc(min(82vh,640px)-96px)]"
                                            preview={{ mask: null }}
                                        />
                                    </Image.PreviewGroup>
                                )}

                                {onPrev ? (
                                    <button
                                        type="button"
                                        onClick={onPrev}
                                        aria-label={t("prompts.prevPrompt", { defaultValue: "上一条" })}
                                        className="absolute left-2 top-1/2 z-10 grid size-8 -translate-y-1/2 cursor-pointer place-items-center rounded-full bg-black/40 text-white backdrop-blur-sm transition hover:bg-black/65"
                                    >
                                        <ChevronLeft className="size-4" />
                                    </button>
                                ) : null}
                                {onNext ? (
                                    <button
                                        type="button"
                                        onClick={onNext}
                                        aria-label={t("prompts.nextPrompt", { defaultValue: "下一条" })}
                                        className="absolute right-2 top-1/2 z-10 grid size-8 -translate-y-1/2 cursor-pointer place-items-center rounded-full bg-black/40 text-white backdrop-blur-sm transition hover:bg-black/65"
                                    >
                                        <ChevronRight className="size-4" />
                                    </button>
                                ) : null}
                            </div>

                            {!hasVideo && galleryImages.length > 1 ? (
                                <div className="thin-scrollbar mt-3 flex shrink-0 items-center justify-center gap-2 overflow-x-auto py-0.5">
                                    {galleryImages.slice(0, 8).map((url, idx) => (
                                        <button
                                            key={url}
                                            type="button"
                                            onClick={() => setActiveIndex(idx)}
                                            className="size-12 shrink-0 cursor-pointer overflow-hidden rounded-lg transition"
                                            style={{
                                                border:
                                                    idx === activeIndex
                                                        ? isDark
                                                            ? "2px solid #fafafa"
                                                            : "2px solid #171717"
                                                        : "2px solid transparent",
                                                opacity: idx === activeIndex ? 1 : 0.6,
                                            }}
                                        >
                                            <img src={url} alt="" className="size-full object-cover" loading="lazy" />
                                        </button>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    <div className="flex min-h-0 min-w-0 flex-1 flex-col p-6">
                        <div className="shrink-0 pr-8">
                            <h2
                                className="text-base font-semibold leading-snug"
                                style={{ color: isDark ? "#fafafa" : "#141414" }}
                            >
                                {prompt.title}
                            </h2>
                            {cleanedTags.length > 0 ? (
                                <div className="mt-2.5 flex flex-wrap gap-1.5">
                                    {cleanedTags.slice(0, 10).map((tag) => (
                                        <span
                                            key={tag}
                                            className="rounded-md px-2 py-0.5 text-[11.5px] font-medium"
                                            style={{
                                                backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "#f3f3f4",
                                                color: isDark ? "#d4d4d4" : "#525252",
                                            }}
                                        >
                                            {tag}
                                        </span>
                                    ))}
                                </div>
                            ) : null}
                        </div>

                        <div className="thin-scrollbar mt-4 min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
                            {prompt.description ? (
                                <p className="text-[13px] leading-6" style={{ color: isDark ? "#a3a3a3" : "#666666" }}>
                                    {prompt.description}
                                </p>
                            ) : null}

                            <div
                                className="relative rounded-[8px] p-3.5"
                                style={{
                                    backgroundColor: isDark ? "rgba(255, 255, 255, 0.04)" : "#f8f8f9",
                                    border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
                                }}
                            >
                                <Tooltip title={t("common.copyPrompt")}>
                                    <button
                                        type="button"
                                        onClick={() => onCopy(prompt.prompt)}
                                        aria-label={t("common.copyPrompt")}
                                        className="absolute right-2.5 top-2.5 grid size-7 cursor-pointer place-items-center rounded-md transition hover:opacity-80"
                                        style={{ color: isDark ? "#a3a3a3" : "#737373" }}
                                    >
                                        <Copy className="size-3.5" />
                                    </button>
                                </Tooltip>
                                <p
                                    className="select-text whitespace-pre-wrap pr-8 text-[13.5px] leading-6"
                                    style={{ color: isDark ? "#e5e5e5" : "#262626" }}
                                >
                                    {prompt.prompt}
                                </p>
                            </div>

                            {prompt.preview ? (
                                <pre
                                    className="whitespace-pre-wrap rounded-xl p-3 text-xs leading-5"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255, 255, 255, 0.04)" : "#f4f4f5",
                                        color: isDark ? "#d4d4d4" : "#525252",
                                    }}
                                >
                                    {prompt.preview}
                                </pre>
                            ) : null}

                            {prompt.createdAt || prompt.updatedAt ? (
                                <div className="pt-1 text-xs" style={{ color: isDark ? "#737373" : "#a3a3a3" }}>
                                    {prompt.createdAt ? t("common.created", { date: formatPromptDate(prompt.createdAt, i18n.resolvedLanguage) }) : null}
                                    {prompt.createdAt && prompt.updatedAt ? " · " : null}
                                    {prompt.updatedAt ? t("common.updated", { date: formatPromptDate(prompt.updatedAt, i18n.resolvedLanguage) }) : null}
                                </div>
                            ) : null}
                        </div>

                        <div
                            className="mt-4 flex shrink-0 flex-wrap items-center gap-2 pt-4"
                            style={{
                                borderTop: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
                            }}
                        >
                            {onUsePrompt ? (
                                <button
                                    type="button"
                                    onClick={() => onUsePrompt(prompt)}
                                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition hover:opacity-90 active:scale-[0.98]"
                                    style={primaryBtnStyle}
                                >
                                    <Wand2 className="size-3.5" />
                                    <span>{resolvedUseLabel}</span>
                                </button>
                            ) : null}
                            <button
                                type="button"
                                onClick={() => onCopy(prompt.prompt)}
                                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition hover:opacity-85 active:scale-[0.98]"
                                style={onUsePrompt ? secondaryBtnStyle : primaryBtnStyle}
                            >
                                <Copy className="size-3.5" />
                                <span>{t("common.copyPrompt")}</span>
                            </button>
                            {canToggleOrSave ? (
                                <button
                                    type="button"
                                    onClick={handleSaveAction}
                                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition hover:opacity-85 active:scale-[0.98]"
                                    style={
                                        isSaved
                                            ? {
                                                  backgroundColor: isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(23, 23, 23, 0.09)",
                                                  border: isDark ? "1px solid rgba(255, 255, 255, 0.25)" : "1px solid rgba(23, 23, 23, 0.22)",
                                                  color: isDark ? "#fafafa" : "#171717",
                                              }
                                            : secondaryBtnStyle
                                    }
                                >
                                    {isSaved ? <BookmarkCheck className="size-3.5" /> : <Bookmark className="size-3.5" />}
                                    <span>
                                        {isSaved
                                            ? t("prompts.savedToAssets", { defaultValue: "已收藏" })
                                            : t("common.addToAssets")}
                                    </span>
                                </button>
                            ) : null}
                        </div>
                    </div>
                </div>
            ) : null}
        </Modal>
    );
}
