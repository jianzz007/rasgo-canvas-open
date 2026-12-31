import { useCallback, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent } from "react";
import { Tooltip } from "antd";
import { ArrowUpRight, Layers, Lock, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { SmartToolMeta } from "@/lib/tools/smart-tools-registry";
import type { SmartToolImageRef } from "@/lib/tools/smart-tools-runner";
import { useThemeStore } from "@/stores/use-theme-store";

export const SMART_TOOL_IMAGE_MIME = "application/x-rasgo-smart-tool-image";

const CHECKER_LIGHT: CSSProperties = {
    backgroundColor: "#ececec",
    backgroundImage:
        "linear-gradient(45deg, #d8d8d8 25%, transparent 25%), linear-gradient(-45deg, #d8d8d8 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #d8d8d8 75%), linear-gradient(-45deg, transparent 75%, #d8d8d8 75%)",
    backgroundSize: "14px 14px",
    backgroundPosition: "0 0, 0 7px, 7px -7px, -7px 0",
};

const CHECKER_DARK: CSSProperties = {
    backgroundColor: "#242428",
    backgroundImage:
        "linear-gradient(45deg, #323238 25%, transparent 25%), linear-gradient(-45deg, #323238 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #323238 75%), linear-gradient(-45deg, transparent 75%, #323238 75%)",
    backgroundSize: "14px 14px",
    backgroundPosition: "0 0, 0 7px, 7px -7px, -7px 0",
};

/**
 * 全出血一体化工具卡片：
 * - 取消下方割裂的文字底栏，整卡为纯粹 4:3 全出血视觉舞台，标题通过极柔和底部暗角自然浮于左下；
 * - 静默态即直观传达工具含义，悬停激活专属合成层微动效；
 * - 支持拖入本地图片或直接拖拽右侧「最近处理」任意成品图松手直开。
 */
export function ToolShowcaseCard({
    tool,
    isEn,
    disabled = false,
    disabledReason,
    onSelect,
    onDropFile,
    onDropImageRef,
}: {
    tool: SmartToolMeta;
    isEn: boolean;
    disabled?: boolean;
    disabledReason?: string;
    onSelect: (tool: SmartToolMeta) => void;
    onDropFile: (tool: SmartToolMeta, file: File) => void;
    onDropImageRef?: (tool: SmartToolMeta, image: SmartToolImageRef) => void;
}) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [hovered, setHovered] = useState(false);
    const [dragOver, setDragOver] = useState(false);
    const [splitPct, setSplitPct] = useState(48);
    const dragDepthRef = useRef(0);

    const title = t(tool.titleKey as any, { defaultValue: isEn ? tool.titleEn : tool.titleZh });

    const handleMouseMove = useCallback(
        (event: MouseEvent<HTMLDivElement>) => {
            if (tool.demoMode !== "splitSlider") return;
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) return;
            const pct = ((event.clientX - rect.left) / rect.width) * 100;
            setSplitPct(Math.max(10, Math.min(90, pct)));
        },
        [tool.demoMode],
    );

    const handleMouseLeave = useCallback(() => {
        setHovered(false);
        if (tool.demoMode === "splitSlider") {
            setSplitPct(48);
        }
    }, [tool.demoMode]);

    const acceptsDrag = (event: DragEvent<HTMLDivElement>) => {
        const types = Array.from(event.dataTransfer.types || []);
        return types.includes("Files") || types.includes(SMART_TOOL_IMAGE_MIME);
    };

    const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
        if (disabled || !acceptsDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current += 1;
        setDragOver(true);
    };

    const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
        if (disabled || !acceptsDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
    };

    const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
        if (disabled) return;
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
    };

    const handleDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current = 0;
        setDragOver(false);
        if (disabled) return;
        const internalRaw = event.dataTransfer.getData(SMART_TOOL_IMAGE_MIME);
        if (internalRaw && onDropImageRef) {
            try {
                const parsed = JSON.parse(internalRaw) as SmartToolImageRef;
                if (parsed?.url) {
                    onDropImageRef(tool, parsed);
                    return;
                }
            } catch {
                /* 忽略非 JSON */
            }
        }
        const file = Array.from(event.dataTransfer.files || []).find((f) => f.type.startsWith("image/"));
        if (file) onDropFile(tool, file);
    };

    const cardBorder = dragOver
        ? isDark
            ? "rgba(255,255,255,0.52)"
            : "rgba(23,23,23,0.48)"
        : hovered && !disabled
          ? isDark
              ? "rgba(255,255,255,0.22)"
              : "rgba(0,0,0,0.18)"
          : isDark
            ? "rgba(255,255,255,0.08)"
            : "rgba(0,0,0,0.07)";

    const card = (
        <div
            role="button"
            tabIndex={disabled ? -1 : 0}
            aria-disabled={disabled}
            onClick={() => {
                if (!disabled) onSelect(tool);
            }}
            onKeyDown={(e) => {
                if (!disabled && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    onSelect(tool);
                }
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={handleMouseLeave}
            onMouseMove={handleMouseMove}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`group relative aspect-[4/3] w-full overflow-hidden rounded-[12px] select-none transition-all duration-200 ${
                disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer hover:-translate-y-0.5"
            }`}
            style={{
                backgroundColor: isDark ? "#151518" : "#ededed",
                border: `1px solid ${cardBorder}`,
                boxShadow:
                    hovered && !disabled
                        ? isDark
                            ? "0 14px 28px -14px rgba(0,0,0,0.68)"
                            : "0 14px 26px -14px rgba(0,0,0,0.16)"
                        : "none",
            }}
        >
            <ToolVisualStage tool={tool} hovered={hovered && !disabled} splitPct={splitPct} isDark={isDark} />

            {/* 底部轻盈一体化渐变 + 内嵌单行标题（零底部割裂白条/黑条） */}
            <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-16"
                style={{
                    background: "linear-gradient(to top, rgba(10,10,12,0.72) 0%, rgba(10,10,12,0.28) 52%, rgba(10,10,12,0) 100%)",
                }}
            />
            <div className="pointer-events-none absolute inset-x-3 bottom-2.5 flex items-center justify-between gap-2">
                <span
                    className="truncate text-[13px] font-semibold leading-none tracking-[-0.01em]"
                    style={{ color: "#fafafa", textShadow: "0 1px 4px rgba(0,0,0,0.55)" }}
                >
                    {title}
                </span>
                <span
                    className="flex size-6 shrink-0 items-center justify-center rounded-full transition-all duration-200"
                    style={{
                        backgroundColor: "rgba(18,18,20,0.68)",
                        border: "1px solid rgba(255,255,255,0.16)",
                        backdropFilter: "blur(8px)",
                        color: "#f5f5f5",
                        opacity: disabled ? 0.9 : hovered ? 1 : 0,
                        transform: hovered && !disabled ? "scale(1)" : "scale(0.88)",
                    }}
                >
                    {disabled ? <Lock className="size-3" /> : <ArrowUpRight className="size-3" />}
                </span>
            </div>

            {/* 拖拽悬浮提示蒙层 */}
            {dragOver ? (
                <div
                    className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 backdrop-blur-sm transition-opacity"
                    style={{
                        backgroundColor: isDark ? "rgba(18,18,20,0.78)" : "rgba(255,255,255,0.82)",
                        border: `1.5px dashed ${isDark ? "rgba(255,255,255,0.5)" : "rgba(23,23,23,0.45)"}`,
                        borderRadius: 11,
                        color: isDark ? "#fafafa" : "#171717",
                    }}
                >
                    <Upload className="size-5 opacity-85" />
                    <span className="text-xs font-medium">{title}</span>
                </div>
            ) : null}
        </div>
    );

    if (disabled && disabledReason) {
        return <Tooltip title={disabledReason}>{card}</Tooltip>;
    }
    return card;
}

function ToolVisualStage({
    tool,
    hovered,
    splitPct,
    isDark,
}: {
    tool: SmartToolMeta;
    hovered: boolean;
    splitPct: number;
    isDark: boolean;
}) {
    const imgBase = "pointer-events-none absolute inset-0 h-full w-full object-cover";

    if (tool.demoMode === "mask") {
        return (
            <>
                <img src={tool.covers.before} alt="" draggable={false} className={imgBase} />
                {tool.covers.after ? (
                    <img
                        src={tool.covers.after}
                        alt=""
                        draggable={false}
                        className={`${imgBase} transition-opacity duration-500 ease-out`}
                        style={{ opacity: hovered ? 1 : 0 }}
                    />
                ) : null}
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute right-[6%] top-[36%] h-[48%] w-[34%] rounded-[44%_56%_48%_52%/52%_44%_56%_48%] transition-all duration-500 ease-out"
                    style={{
                        border: "1.5px dashed rgba(255,255,255,0.88)",
                        background: hovered
                            ? "radial-gradient(circle, rgba(255,255,255,0.22) 0%, rgba(255,255,255,0) 72%)"
                            : "radial-gradient(circle, rgba(255,255,255,0.16) 0%, rgba(255,255,255,0.03) 70%)",
                        boxShadow: "0 0 0 1px rgba(0,0,0,0.18), inset 0 0 18px rgba(255,255,255,0.14)",
                        opacity: hovered ? 0.25 : 0.92,
                        transform: hovered ? "scale(1.04)" : "scale(1)",
                    }}
                />
            </>
        );
    }

    if (tool.demoMode === "layers") {
        const bgSrc = tool.covers.after || tool.covers.before;
        const midSrc = tool.covers.layerMid;
        return (
            <div className="relative h-full w-full overflow-hidden" style={isDark ? CHECKER_DARK : CHECKER_LIGHT}>
                <img
                    src={tool.covers.before}
                    alt=""
                    draggable={false}
                    className={`${imgBase} transition-all duration-500 ease-out`}
                    style={{ opacity: hovered ? 0 : 1, transform: hovered ? "scale(0.96)" : "scale(1)" }}
                />
                <div
                    className="pointer-events-none absolute inset-[8%] overflow-hidden rounded-[8px] transition-all duration-500 ease-out"
                    style={{
                        opacity: hovered ? 0.92 : 0,
                        transform: hovered ? "translate(-10%, -5%) scale(0.84) rotate(-2deg)" : "translate(0, 0) scale(1)",
                        boxShadow: "0 10px 24px rgba(0,0,0,0.28)",
                        border: "1px solid rgba(255,255,255,0.22)",
                    }}
                >
                    <img src={bgSrc} alt="" draggable={false} className="h-full w-full object-cover" />
                </div>
                {midSrc ? (
                    <div
                        className="pointer-events-none absolute inset-[6%] flex items-center justify-center overflow-hidden rounded-[8px] transition-all duration-500 ease-out"
                        style={{
                            ...(isDark ? CHECKER_DARK : CHECKER_LIGHT),
                            backgroundColor: isDark ? "rgba(30,30,34,0.45)" : "rgba(255,255,255,0.42)",
                            opacity: hovered ? 1 : 0,
                            transform: hovered ? "translate(4%, 2%) scale(0.88)" : "translate(0, 0) scale(1)",
                            boxShadow: "0 16px 32px rgba(0,0,0,0.34)",
                            border: "1px solid rgba(255,255,255,0.38)",
                        }}
                    >
                        <img
                            src={midSrc}
                            alt=""
                            draggable={false}
                            className="h-full w-full object-cover drop-shadow-[0_10px_18px_rgba(0,0,0,0.35)]"
                        />
                    </div>
                ) : null}
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute right-[7%] top-[14%] h-[58%] w-[26%] rounded-[8px] transition-all duration-500 ease-out"
                    style={{
                        opacity: hovered ? 1 : 0,
                        transform: hovered ? "translate(6%, 8%) rotate(2deg)" : "translate(-6%, 0)",
                        background: "linear-gradient(145deg, rgba(255,255,255,0.20) 0%, rgba(255,255,255,0.04) 100%)",
                        border: "1px solid rgba(255,255,255,0.34)",
                        backdropFilter: "blur(2px)",
                        boxShadow: "0 12px 24px rgba(0,0,0,0.22)",
                    }}
                />
                {/* 左上角轻盈叠层徽标（避开左下标题） */}
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute left-2.5 top-2.5 flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                    style={{
                        backgroundColor: "rgba(18,18,20,0.66)",
                        border: "1px solid rgba(255,255,255,0.14)",
                        backdropFilter: "blur(8px)",
                        color: "#f5f5f5",
                    }}
                >
                    <Layers className="size-3" />
                    <span>3</span>
                </div>
            </div>
        );
    }

    if (tool.demoMode === "outpaint") {
        return (
            <>
                <img
                    src={tool.covers.before}
                    alt=""
                    draggable={false}
                    className={`${imgBase} transition-transform duration-500 ease-out`}
                    style={{ transform: hovered ? "scale(1.02)" : "scale(1)" }}
                />
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 transition-opacity duration-500 ease-out"
                    style={{
                        opacity: hovered ? 0 : 1,
                        boxShadow: "inset 0 0 0 999px rgba(12,12,14,0.34)",
                        clipPath: "polygon(0% 0%, 0% 100%, 24% 100%, 24% 14%, 76% 14%, 76% 78%, 24% 78%, 24% 100%, 100% 100%, 100% 0%)",
                    }}
                />
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute transition-all duration-500 ease-out"
                    style={{
                        left: hovered ? "4%" : "24%",
                        right: hovered ? "4%" : "24%",
                        top: hovered ? "6%" : "14%",
                        bottom: hovered ? "8%" : "22%",
                        border: `1.5px ${hovered ? "dashed" : "solid"} rgba(255,255,255,${hovered ? 0.72 : 0.92})`,
                        borderRadius: 4,
                        boxShadow: "0 0 0 1px rgba(0,0,0,0.22)",
                    }}
                >
                    <span className="absolute -left-1 -top-1 size-2 rounded-full bg-white shadow" />
                    <span className="absolute -right-1 -top-1 size-2 rounded-full bg-white shadow" />
                    <span className="absolute -bottom-1 -left-1 size-2 rounded-full bg-white shadow" />
                    <span className="absolute -bottom-1 -right-1 size-2 rounded-full bg-white shadow" />
                </div>
            </>
        );
    }

    if (tool.demoMode === "splitSlider") {
        return (
            <>
                <img src={tool.covers.after || tool.covers.before} alt="" draggable={false} className={imgBase} />
                <img
                    src={tool.covers.before}
                    alt=""
                    draggable={false}
                    className={imgBase}
                    style={{
                        clipPath: `inset(0 ${100 - splitPct}% 0 0)`,
                        transition: hovered ? "none" : "clip-path 380ms cubic-bezier(0.16, 1, 0.3, 1)",
                    }}
                />
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 w-[1.5px]"
                    style={{
                        left: `${splitPct}%`,
                        backgroundColor: "rgba(255,255,255,0.92)",
                        boxShadow: "0 0 10px rgba(0,0,0,0.45)",
                        transition: hovered ? "none" : "left 380ms cubic-bezier(0.16, 1, 0.3, 1)",
                    }}
                >
                    <div
                        className="absolute left-1/2 top-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full"
                        style={{
                            backgroundColor: "rgba(18,18,20,0.74)",
                            border: "1.5px solid rgba(255,255,255,0.9)",
                            backdropFilter: "blur(6px)",
                        }}
                    >
                        <span className="h-2.5 w-[1px] bg-white/90" />
                    </div>
                </div>
            </>
        );
    }

    if (tool.demoMode === "matting") {
        return (
            <div className="relative h-full w-full" style={isDark ? CHECKER_DARK : CHECKER_LIGHT}>
                <img
                    src={tool.covers.before}
                    alt=""
                    draggable={false}
                    className={`${imgBase} transition-[clip-path] duration-500 ease-out`}
                    style={{ clipPath: hovered ? "inset(0 100% 0 0)" : "inset(0 50% 0 0)" }}
                />
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-1/2 w-[1px] transition-opacity duration-300"
                    style={{ backgroundColor: "rgba(255,255,255,0.65)", opacity: hovered ? 0 : 0.75 }}
                />
                {tool.covers.after ? (
                    <img
                        src={tool.covers.after}
                        alt=""
                        draggable={false}
                        className={`${imgBase} transition-transform duration-500 ease-out`}
                        style={{
                            transform: hovered ? "scale(1.035) translateY(-2px)" : "scale(1)",
                            filter: hovered ? "drop-shadow(0 12px 18px rgba(0,0,0,0.28))" : "none",
                        }}
                    />
                ) : null}
            </div>
        );
    }

    if (tool.demoMode === "angle") {
        return (
            <>
                <img
                    src={tool.covers.before}
                    alt=""
                    draggable={false}
                    className={`${imgBase} transition-all duration-500 ease-out`}
                    style={{ opacity: hovered ? 0 : 1, transform: hovered ? "scale(1.03)" : "scale(1)" }}
                />
                {tool.covers.after ? (
                    <img
                        src={tool.covers.after}
                        alt=""
                        draggable={false}
                        className={`${imgBase} transition-all duration-500 ease-out`}
                        style={{ opacity: hovered ? 1 : 0, transform: hovered ? "scale(1)" : "scale(0.97)" }}
                    />
                ) : null}
                {/* 3D 环绕弧轨微抬，避开左下标题 */}
                <svg
                    aria-hidden="true"
                    viewBox="0 0 240 40"
                    className="pointer-events-none absolute inset-x-[14%] bottom-6 h-7 w-[72%]"
                    fill="none"
                >
                    <path
                        d="M 16 16 C 58 30, 182 30, 224 16"
                        stroke="rgba(23,23,23,0.36)"
                        strokeWidth="1.35"
                        strokeDasharray="3.5 3"
                    />
                    <circle
                        cx={hovered ? 182 : 120}
                        cy={hovered ? 23 : 27}
                        r="4"
                        fill="#171717"
                        stroke="rgba(255,255,255,0.9)"
                        strokeWidth="1.5"
                        style={{ transition: "all 480ms cubic-bezier(0.16, 1, 0.3, 1)" }}
                    />
                </svg>
            </>
        );
    }

    if (tool.demoMode === "svgLayering") {
        return (
            <div className="relative h-full w-full overflow-hidden" style={isDark ? CHECKER_DARK : CHECKER_LIGHT}>
                <img
                    src={tool.covers.before}
                    alt=""
                    draggable={false}
                    className={`${imgBase} transition-all duration-500 ease-out`}
                    style={{
                        filter: hovered ? "saturate(0.85) brightness(0.86)" : "none",
                        transform: hovered ? "scale(0.96)" : "scale(1)",
                    }}
                />
                {/* 矢量选框 + 锚点叠加：悬停时浮现可编辑图层形态 */}
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-[22%_20%] rounded-[4px] transition-all duration-500 ease-out"
                    style={{
                        border: `1.5px solid ${isDark ? "rgba(245,245,245,0.9)" : "rgba(255,255,255,0.92)"}`,
                        boxShadow: "0 10px 28px rgba(0,0,0,0.32)",
                        opacity: hovered ? 1 : 0.72,
                        transform: hovered ? "translate(-2px, -3px) scale(1.03)" : "translate(0, 0) scale(1)",
                    }}
                >
                    {(["-left-1 -top-1", "-right-1 -top-1", "-left-1 -bottom-1", "-right-1 -bottom-1"] as const).map((pos) => (
                        <span
                            key={pos}
                            className={`absolute size-2 rounded-full ${pos}`}
                            style={{ background: "#fafafa", border: "1.5px solid #171717" }}
                        />
                    ))}
                    <div
                        className="flex h-full items-start justify-start p-2 transition-transform duration-500 ease-out"
                        style={{ transform: hovered ? "translate(2px, -2px)" : "translate(0, 0)" }}
                    >
                        <span
                            className="rounded-[5px] px-1.5 py-0.5 text-[11px] font-semibold tracking-tight"
                            style={{
                                background: "rgba(20,20,20,0.78)",
                                color: "#fafafa",
                                border: "1px solid rgba(255,255,255,0.22)",
                                backdropFilter: "blur(8px)",
                            }}
                        >
                            Aa
                        </span>
                    </div>
                </div>
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute left-2.5 top-2.5 rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold tracking-wide transition-all duration-300"
                    style={{
                        background: "rgba(20,20,20,0.78)",
                        color: "#f5f5f5",
                        border: "1px solid rgba(255,255,255,0.18)",
                        backdropFilter: "blur(8px)",
                        opacity: hovered ? 1 : 0.85,
                    }}
                >
                    SVG
                </span>
            </div>
        );
    }

    if (tool.demoMode === "material") {
        return (
            <>
                <img src={tool.covers.before} alt="" draggable={false} className={imgBase} />
                {tool.covers.after ? (
                    <img
                        src={tool.covers.after}
                        alt=""
                        draggable={false}
                        className={`${imgBase} transition-all duration-500 ease-out`}
                        style={{
                            clipPath: hovered
                                ? "polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%)"
                                : "polygon(55% 0%, 100% 0%, 100% 100%, 45% 100%)",
                            transform: hovered ? "scale(1.02)" : "scale(1)",
                        }}
                    />
                ) : null}
                {/* 斜切金属分界扫光线：静默态 50/50 对半展示「素模石膏 → 金属铬银」，悬停丝滑展开 */}
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 transition-opacity duration-300"
                    style={{ opacity: hovered ? 0 : 0.9 }}
                >
                    <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="h-full w-full">
                        <line x1="55" y1="0" x2="45" y2="100" stroke="rgba(255,255,255,0.78)" strokeWidth="0.8" />
                    </svg>
                </div>
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-2.5 top-2.5 size-5 rounded-full transition-all duration-300"
                    style={{
                        background:
                            "radial-gradient(circle at 30% 26%, #ffffff 0%, #dbe4f0 28%, #7c8798 58%, #1d2129 88%, #c9d4e3 100%)",
                        boxShadow: hovered
                            ? "inset 0 0 0 1px rgba(255,255,255,0.85), 0 0 16px rgba(255,255,255,0.45)"
                            : "inset 0 0 0 1px rgba(255,255,255,0.65), 0 2px 8px rgba(0,0,0,0.4)",
                        transform: hovered ? "scale(1.12)" : "scale(1)",
                    }}
                />
            </>
        );
    }

    return (
        <>
            <img src={tool.covers.before} alt="" draggable={false} className={imgBase} />
            {tool.covers.after ? (
                <img
                    src={tool.covers.after}
                    alt=""
                    draggable={false}
                    className={`${imgBase} transition-all duration-500 ease-out`}
                    style={{
                        maskImage: hovered
                            ? "linear-gradient(115deg, rgba(0,0,0,1) 0%, rgba(0,0,0,1) 100%)"
                            : "linear-gradient(115deg, rgba(0,0,0,0) 36%, rgba(0,0,0,1) 62%)",
                        WebkitMaskImage: hovered
                            ? "linear-gradient(115deg, rgba(0,0,0,1) 0%, rgba(0,0,0,1) 100%)"
                            : "linear-gradient(115deg, rgba(0,0,0,0) 36%, rgba(0,0,0,1) 62%)",
                    }}
                />
            ) : null}
            <div
                aria-hidden="true"
                className="pointer-events-none absolute right-[16%] top-[16%] size-3 rounded-full transition-all duration-500 ease-out"
                style={{
                    backgroundColor: "#fde68a",
                    boxShadow: hovered ? "0 0 26px 10px rgba(251,191,36,0.55)" : "0 0 12px 4px rgba(251,191,36,0.35)",
                    transform: hovered ? "translate(-8px, 6px) scale(1.2)" : "translate(0, 0) scale(1)",
                }}
            />
        </>
    );
}
