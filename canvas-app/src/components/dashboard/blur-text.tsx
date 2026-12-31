import type { CSSProperties } from "react";

type BlurTextProps = {
    text: string;
    className?: string;
    style?: CSSProperties;
    /** 逐字交错延迟（ms），默认 34ms */
    staggerMs?: number;
};

/**
 * React Bits · BlurText（逐字高斯模糊聚焦浮现）。
 * 用 key={text} 驱动重挂：文案不变时（如 图片 ↔ 视频）保持稳重不重播，
 * 文案切换时（图片/视频 ↔ Agent）自动以逐字雾化聚焦完成平滑过渡。
 */
export function BlurText({ text, className, style, staggerMs = 34 }: BlurTextProps) {
    const chars = Array.from(text);
    return (
        <h1 className={className} style={style} aria-label={text}>
            <span key={text} aria-hidden="true">
                {chars.map((char, index) => (
                    <span
                        key={`${index}-${char}`}
                        className="rd-blur-char"
                        style={{ animationDelay: `${index * staggerMs}ms` }}
                    >
                        {char === " " ? "\u00A0" : char}
                    </span>
                ))}
            </span>
        </h1>
    );
}
