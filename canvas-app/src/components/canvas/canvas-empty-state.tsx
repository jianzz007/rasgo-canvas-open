import { useEffect, useState, type ReactNode } from "react";

import { useThemeStore } from "@/stores/use-theme-store";

type CanvasEmptyStateProps = {
    visible: boolean;
    onAddText: () => void;
    onAddImage: () => void;
    onAddVideo: () => void;
};

type DeckCard = {
    key: "text" | "image" | "video";
    label: string;
    slotClass: string;
    icon: ReactNode;
    onClick: () => void;
};

function IceGlassGradient({ id, isDark }: { id: string; isDark: boolean }) {
    return (
        <defs>
            <linearGradient id={id} x1="0%" y1="0%" x2="100%" y2="100%">
                {isDark ? (
                    <>
                        <stop offset="0%" stopColor="rgba(255,255,255,0.96)" />
                        <stop offset="48%" stopColor="rgba(226,232,240,0.68)" />
                        <stop offset="100%" stopColor="rgba(148,163,184,0.34)" />
                    </>
                ) : (
                    <>
                        <stop offset="0%" stopColor="rgba(38,40,48,0.92)" />
                        <stop offset="55%" stopColor="rgba(82,86,98,0.68)" />
                        <stop offset="100%" stopColor="rgba(140,146,162,0.42)" />
                    </>
                )}
            </linearGradient>
        </defs>
    );
}

/** 开源 Framework7 Icons — doc-text-fill（MIT）+ 纯白冰玻渐变 */
function F7IceDocText({ isDark }: { isDark: boolean }) {
    return (
        <svg viewBox="0 0 56 56" className="size-12" aria-hidden="true">
            <IceGlassGradient id="f7-ice-doc" isDark={isDark} />
            <path
                fill="url(#f7-ice-doc)"
                d="M15.555 53.125h24.89c4.852 0 7.266-2.461 7.266-7.336V24.508H30.742c-3 0-4.406-1.43-4.406-4.43V2.875H15.555c-4.828 0-7.266 2.484-7.266 7.36v35.554c0 4.898 2.438 7.336 7.266 7.336m15.258-31.828h16.64c-.164-.961-.844-1.899-1.945-3.047L32.57 5.102c-1.078-1.125-2.062-1.805-3.047-1.97v16.9c0 .843.446 1.265 1.29 1.265m-11.836 13.36c-.961 0-1.641-.68-1.641-1.594c0-.915.68-1.594 1.64-1.594h18.07c.938 0 1.665.68 1.665 1.593c0 .915-.727 1.594-1.664 1.594Zm0 8.929c-.961 0-1.641-.68-1.641-1.594s.68-1.594 1.64-1.594h18.07c.938 0 1.665.68 1.665 1.594s-.727 1.594-1.664 1.594Z"
            />
        </svg>
    );
}

/** 开源 Framework7 Icons — photo-fill（MIT）+ 纯白冰玻渐变 */
function F7IcePhoto({ isDark }: { isDark: boolean }) {
    return (
        <svg viewBox="0 0 56 56" className="size-12" aria-hidden="true">
            <IceGlassGradient id="f7-ice-img" isDark={isDark} />
            <path
                fill="url(#f7-ice-img)"
                d="M7.715 49.574h40.57c4.899 0 7.36-2.437 7.36-7.265V13.69c0-4.828-2.461-7.265-7.36-7.265H7.715C2.84 6.426.355 8.84.355 13.69v28.62c0 4.851 2.485 7.265 7.36 7.265m10.218-21c-3.187 0-5.789-2.601-5.789-5.789c0-3.164 2.602-5.789 5.79-5.789c3.164 0 5.765 2.625 5.765 5.79c0 3.187-2.601 5.788-5.766 5.788M7.762 45.801c-2.25 0-3.633-1.36-3.633-3.657v-1.43l7.195-6.28c1.031-.914 2.156-1.383 3.211-1.383c1.125 0 2.32.469 3.352 1.43l4.5 4.03l11.18-9.937c1.171-1.031 2.46-1.5 3.773-1.5c1.289 0 2.625.492 3.75 1.524l10.78 9.984v3.61c0 2.25-1.405 3.609-3.632 3.609Z"
            />
        </svg>
    );
}

/** 开源 Framework7 Icons — play-rectangle-fill（MIT）+ 纯白冰玻渐变 */
function F7IcePlayRect({ isDark }: { isDark: boolean }) {
    return (
        <svg viewBox="0 0 56 56" className="size-12" aria-hidden="true">
            <IceGlassGradient id="f7-ice-vid" isDark={isDark} />
            <path
                fill="url(#f7-ice-vid)"
                d="M7.715 49.574h40.57c4.899 0 7.36-2.437 7.36-7.265V13.69c0-4.828-2.461-7.265-7.36-7.265H7.715C2.84 6.426.355 8.84.355 13.69v28.62c0 4.851 2.485 7.265 7.36 7.265M23.37 37.27c-1.125.656-2.39-.07-2.39-1.243V19.973c0-1.149 1.335-1.852 2.39-1.242l13.5 8.015c.984.563 1.031 1.945 0 2.555Z"
            />
        </svg>
    );
}

/**
 * 空画布叠卡引导（方案 3）：
 * 高不透明磨砂实底 + Framework7 Icons（MIT）48px 纯白冰玻渐变纯图标（无外框）。
 */
export function CanvasEmptyState({ visible, onAddText, onAddImage, onAddVideo }: CanvasEmptyStateProps) {
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const [mounted, setMounted] = useState(visible);

    useEffect(() => {
        if (visible) {
            setMounted(true);
            return;
        }
        const timer = window.setTimeout(() => setMounted(false), 240);
        return () => window.clearTimeout(timer);
    }, [visible]);

    if (!mounted) return null;

    const iconFilter = isDark
        ? "drop-shadow(0 10px 20px rgba(255,255,255,0.08)) drop-shadow(0 8px 14px rgba(0,0,0,0.50))"
        : "drop-shadow(0 8px 16px rgba(0,0,0,0.12))";

    const cards: DeckCard[] = [
        {
            key: "text",
            label: "文本",
            slotClass: "canvas-empty-card-left",
            icon: <F7IceDocText isDark={isDark} />,
            onClick: onAddText,
        },
        {
            key: "image",
            label: "图片",
            slotClass: "canvas-empty-card-center",
            icon: <F7IcePhoto isDark={isDark} />,
            onClick: onAddImage,
        },
        {
            key: "video",
            label: "视频",
            slotClass: "canvas-empty-card-right",
            icon: <F7IcePlayRect isDark={isDark} />,
            onClick: onAddVideo,
        },
    ];

    return (
        <div
            aria-hidden={!visible}
            className={`pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center select-none transition-all duration-200 ease-out ${
                visible ? "scale-100 opacity-100" : "scale-[0.96] opacity-0"
            }`}
        >
            <div
                className="canvas-empty-deck pointer-events-auto"
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                {cards.map((card) => (
                    <button
                        key={card.key}
                        type="button"
                        onClick={(event) => {
                            event.stopPropagation();
                            card.onClick();
                        }}
                        aria-label={`新建${card.label}节点`}
                        className={`canvas-empty-card ${card.slotClass} ${
                            isDark ? "canvas-empty-card-dark" : "canvas-empty-card-light"
                        } group outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60`}
                    >
                        <div className="relative flex h-full flex-col justify-between p-4">
                            <div
                                className="flex flex-1 items-center justify-center transition-all duration-300 ease-out group-hover:-translate-y-0.5 group-hover:scale-105"
                                style={{ filter: iconFilter }}
                            >
                                {card.icon}
                            </div>
                            <span
                                className={`text-[13px] font-medium tracking-[0.02em] transition-colors ${
                                    card.key === "text"
                                        ? "self-start pl-0.5"
                                        : card.key === "video"
                                          ? "self-end pr-0.5"
                                          : "self-center"
                                }`}
                                style={{
                                    color: isDark ? "rgba(236, 238, 242, 0.82)" : "rgba(23, 23, 23, 0.74)",
                                }}
                            >
                                {card.label}
                            </span>
                        </div>
                    </button>
                ))}
            </div>

            <p
                className="text-[13px] font-normal tracking-[0.03em]"
                style={{
                    marginTop: 40,
                    color: isDark ? "rgba(236, 238, 242, 0.50)" : "rgba(23, 23, 23, 0.46)",
                }}
            >
                右键创建你的第一个创意
            </p>
        </div>
    );
}
