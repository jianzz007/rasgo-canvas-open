import { type ReactNode, useEffect, useState } from "react";

import { SlidingTabs, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { CountBadge } from "@/components/ui/surface-controls";
import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/use-theme-store";

/**
 * 画布节点与工作台参数弹层的共享视觉原语（严格对齐 2026-12-07 全站 UI 规范 · R2 方案 A）：
 * - 圆角阶梯：浮层 10px → 滑轨 8px（h-8）→ 选项格 7px → 滑块/角标 6px；
 * - 纯扁平中性灰体系，全部按 isDark 显式内联着色，杜绝暗色 Tailwind 覆盖与冷灰/默认蓝；
 * - 全部交互节点拦截 onMouseDown 冒泡，防止触发画布拖拽或抢走输入框焦点。
 */

export function useSettingsPalette() {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    return {
        isDark,
        text: isDark ? "#eceef2" : "#141414",
        rowLabel: isDark ? "#e2e4e9" : "#262626",
        muted: isDark ? "#9ba0ad" : "#525252",
        faint: isDark ? "#6c717e" : "#737373",
        trackBg: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.048)",
        hoverBg: isDark ? "rgba(255, 255, 255, 0.065)" : "rgba(0, 0, 0, 0.07)",
        activeBg: isDark ? "rgba(255, 255, 255, 0.11)" : "#171717",
        activeText: isDark ? "#fafafa" : "#fafafa",
        activeBorder: isDark ? "transparent" : "#171717",
        pillActiveBg: isDark ? "rgba(255, 255, 255, 0.14)" : "#171717",
        pillActiveText: "#fafafa",
        inputBorder: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.10)",
        divider: isDark ? "rgba(255, 255, 255, 0.075)" : "rgba(0, 0, 0, 0.075)",
        switchOffBg: isDark ? "rgba(255, 255, 255, 0.09)" : "rgba(0, 0, 0, 0.10)",
        switchOffKnob: isDark ? "#a1a1a1" : "#737373",
        switchOnBg: isDark ? "#f3f4f6" : "#171717",
        switchOnKnob: isDark ? "#15161a" : "#fafafa",
    };
}

export function SettingsSection({
    title,
    badge,
    hint,
    meta,
    right,
    children,
    className,
}: {
    title: string;
    badge?: string | number | null;
    hint?: string;
    /** 标题右侧极轻范围/辅助数值（无底色胶囊，避免抢主层级）。 */
    meta?: string | null;
    right?: ReactNode;
    children: ReactNode;
    className?: string;
}) {
    const p = useSettingsPalette();
    return (
        <div className={cn("space-y-1.5", className)}>
            <div className="flex min-h-5 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 text-xs font-medium leading-none" style={{ color: p.muted }}>
                        {title}
                    </span>
                    {badge !== undefined && badge !== null && badge !== "" ? (
                        <CountBadge count={badge} className="translate-y-0" />
                    ) : null}
                    {hint ? (
                        <span
                            className="min-w-0 truncate text-[11px] leading-4"
                            style={{ color: p.faint }}
                            title={hint}
                        >
                            {hint}
                        </span>
                    ) : null}
                </div>
                {right || meta ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                        {meta ? (
                            <span className="text-[11px] leading-none tabular-nums" style={{ color: p.faint }}>
                                {meta}
                            </span>
                        ) : null}
                        {right}
                    </div>
                ) : null}
            </div>
            {children}
        </div>
    );
}

/** 复用全站纯扁平 SlidingTabs（8px 外轨 + 6px 同心滑块 + 260ms 平滑位移）。 */
export function SettingsSegmented<T extends string>({
    items,
    value,
    onChange,
    className,
}: {
    items: SlidingTabItem<T>[];
    value: T;
    onChange: (key: T) => void;
    className?: string;
}) {
    return (
        <div className={className} onMouseDown={(event) => event.stopPropagation()}>
            <SlidingTabs items={items} value={value} onChange={onChange} size="sm" fullWidth />
        </div>
    );
}

/** 多行网格选项块（无硬线框微面块，7px 圆角，选中态清晰高亮）。 */
export function SettingsOptionTile({
    selected,
    disabled = false,
    onClick,
    children,
    className,
    title,
}: {
    selected: boolean;
    disabled?: boolean;
    onClick: () => void;
    children: ReactNode;
    className?: string;
    title?: string;
}) {
    const p = useSettingsPalette();
    const [hovered, setHovered] = useState(false);

    return (
        <button
            type="button"
            disabled={disabled}
            title={title}
            className={cn(
                "flex h-8 cursor-pointer items-center justify-center rounded-[7px] border px-2 text-xs tabular-nums transition-colors duration-150 outline-none disabled:cursor-not-allowed disabled:opacity-40",
                className,
            )}
            style={{
                fontSize: 12,
                lineHeight: 1,
                backgroundColor: selected ? p.pillActiveBg : hovered && !disabled ? p.hoverBg : p.trackBg,
                borderColor: selected ? p.activeBorder : "transparent",
                color: selected ? p.pillActiveText : hovered && !disabled ? p.text : p.muted,
                fontWeight: selected ? 600 : 500,
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onClick}
        >
            {children}
        </button>
    );
}

/** 宽高比网格块（48px / 44px 高，内嵌精准圆角比例小框）。 */
export function SettingsAspectTile({
    selected,
    label,
    subLabel,
    ratioWidth = 0,
    ratioHeight = 0,
    compact = false,
    onClick,
    className,
}: {
    selected: boolean;
    label: string;
    subLabel?: string | null;
    ratioWidth?: number;
    ratioHeight?: number;
    compact?: boolean;
    onClick: () => void;
    className?: string;
}) {
    const p = useSettingsPalette();
    const [hovered, setHovered] = useState(false);
    const hasBox = ratioWidth > 0 && ratioHeight > 0;
    const ratio = hasBox ? ratioWidth / Math.max(1, ratioHeight) : 1;
    const maxEdge = compact ? 15 : 16;
    const minEdge = 7;
    const boxW = ratio >= 1 ? maxEdge : Math.max(minEdge, Math.round(maxEdge * ratio));
    const boxH = ratio >= 1 ? Math.max(minEdge, Math.round(maxEdge / ratio)) : maxEdge;

    return (
        <button
            type="button"
            className={cn(
                "flex cursor-pointer flex-col items-center justify-center rounded-[7px] border px-1 transition-colors duration-150 outline-none",
                compact ? "h-[44px] gap-1" : "h-[46px] gap-1",
                className,
            )}
            style={{
                fontSize: 11.5,
                lineHeight: 1,
                backgroundColor: selected ? p.activeBg : hovered ? p.hoverBg : p.trackBg,
                borderColor: selected ? p.activeBorder : "transparent",
                color: selected ? p.activeText : hovered ? p.text : p.muted,
                fontWeight: selected ? 600 : 500,
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onClick}
        >
            {hasBox ? (
                <span className="grid h-[16px] w-5 place-items-center">
                    <span
                        className="rounded-[2px] border-[1.25px]"
                        style={{
                            width: boxW,
                            height: boxH,
                            borderColor: "currentColor",
                            opacity: selected ? 1 : 0.72,
                        }}
                    />
                </span>
            ) : null}
            <span className="text-[11.5px] leading-none tabular-nums">{label}</span>
            {subLabel ? (
                <span className="text-[10px] leading-none tabular-nums opacity-60">{subLabel}</span>
            ) : null}
        </button>
    );
}

/** 标题栏右侧轻量切换按钮（用于「自定义」像素开关，6px 圆角）。 */
export function SettingsMiniButton({
    active,
    onClick,
    children,
    title,
}: {
    active?: boolean;
    onClick: () => void;
    children: ReactNode;
    title?: string;
}) {
    const p = useSettingsPalette();
    const [hovered, setHovered] = useState(false);

    return (
        <button
            type="button"
            title={title}
            className="inline-flex h-[22px] cursor-pointer items-center justify-center rounded-[6px] px-2 text-[11.5px] transition-colors duration-150 outline-none"
            style={{
                fontSize: 11.5,
                lineHeight: 1,
                backgroundColor: active
                    ? p.isDark
                        ? "rgba(255, 255, 255, 0.13)"
                        : "rgba(0, 0, 0, 0.08)"
                    : hovered
                      ? p.trackBg
                      : "transparent",
                color: active || hovered ? p.text : p.muted,
                fontWeight: active ? 600 : 500,
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onClick}
        >
            {children}
        </button>
    );
}

/** 纯中性单色开关（完全替换 Antd 蓝 Switch，34×20px）。 */
export function SettingsSwitch({
    checked,
    disabled = false,
    onChange,
    ariaLabel,
}: {
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
    ariaLabel?: string;
}) {
    const p = useSettingsPalette();
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={ariaLabel}
            disabled={disabled}
            className="relative inline-flex h-[18px] w-[32px] shrink-0 cursor-pointer items-center rounded-full transition-colors duration-150 outline-none disabled:cursor-not-allowed disabled:opacity-45"
            style={{
                backgroundColor: checked ? p.switchOnBg : p.switchOffBg,
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => {
                if (!disabled) onChange(!checked);
            }}
        >
            <span
                className="pointer-events-none block size-3 rounded-full transition-transform duration-150"
                style={{
                    backgroundColor: checked ? p.switchOnKnob : p.switchOffKnob,
                    transform: checked ? "translateX(17px)" : "translateX(3px)",
                    transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
                }}
            />
        </button>
    );
}

/** 透明背景微棋盘格图标。 */
export function SettingsAlphaIcon() {
    const p = useSettingsPalette();
    return (
        <span
            aria-hidden="true"
            className="inline-block size-3.5 shrink-0 rounded-[4px] border"
            style={{
                borderColor: p.inputBorder,
                opacity: 0.72,
                backgroundImage: `linear-gradient(45deg, ${p.muted} 25%, transparent 25%), linear-gradient(-45deg, ${p.muted} 25%, transparent 25%), linear-gradient(45deg, transparent 75%, ${p.muted} 75%), linear-gradient(-45deg, transparent 75%, ${p.muted} 75%)`,
                backgroundSize: "6px 6px",
                backgroundPosition: "0 0, 0 3px, 3px -3px, -3px 0",
            }}
        />
    );
}

/** 单行开关项（支持顶部分隔线或面块内嵌两种形态）。 */
export function SettingsSwitchRow({
    label,
    icon,
    checked,
    disabled = false,
    onChange,
    title,
    borderedTop = false,
    surface = false,
}: {
    label: string;
    icon?: ReactNode;
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
    title?: string;
    borderedTop?: boolean;
    surface?: boolean;
}) {
    const p = useSettingsPalette();
    return (
        <div
            title={title}
            className={cn(
                "flex items-center justify-between gap-2.5",
                surface ? "h-8 rounded-[7px] px-2.5" : borderedTop ? "border-t pt-2.5" : "min-h-7",
            )}
            style={{
                borderColor: borderedTop ? p.divider : undefined,
                backgroundColor: surface ? p.trackBg : undefined,
            }}
        >
            <span
                className="flex min-w-0 items-center gap-1.5 truncate text-xs font-medium"
                style={{ fontSize: 12, color: p.rowLabel, opacity: disabled ? 0.5 : 1 }}
            >
                {icon}
                <span className="truncate">{label}</span>
            </span>
            <SettingsSwitch checked={checked} disabled={disabled} onChange={onChange} ariaLabel={label} />
        </div>
    );
}

/** 紧凑数字输入框（h-8 rounded-[8px]，纯平微底槽与 SlidingTabs 同源，支持自由退格编辑后失焦/回车提交）。 */
export function SettingsNumberBox({
    value,
    min,
    max,
    step,
    suffix,
    disabled = false,
    className,
    onChange,
    onBlur,
}: {
    value: string | number;
    min?: number;
    max?: number;
    step?: number;
    suffix?: string;
    disabled?: boolean;
    className?: string;
    onChange: (value: string) => void;
    onBlur?: (value: string) => void;
}) {
    const p = useSettingsPalette();
    const [focused, setFocused] = useState(false);
    const [draft, setDraft] = useState(String(value));

    useEffect(() => {
        if (!focused) setDraft(String(value));
    }, [value, focused]);

    return (
        <label
            className={cn(
                "flex h-8 w-full items-center overflow-hidden rounded-[8px] border transition-colors",
                disabled ? "opacity-45" : "",
                className,
            )}
            style={{
                borderColor: focused ? p.inputBorder : "transparent",
                backgroundColor: p.trackBg,
                color: p.text,
            }}
            onMouseDown={(event) => event.stopPropagation()}
        >
            <input
                type="number"
                min={min}
                max={max}
                step={step}
                disabled={disabled}
                className="min-w-0 flex-1 bg-transparent px-2 text-center text-xs font-medium tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                style={{ fontSize: 12, lineHeight: 1, color: p.text, WebkitTextFillColor: p.text }}
                value={focused ? draft : String(value)}
                onFocus={() => {
                    setFocused(true);
                    setDraft(String(value));
                }}
                onChange={(event) => {
                    const next = event.target.value;
                    setDraft(next);
                    onChange(next);
                }}
                onBlur={(event) => {
                    setFocused(false);
                    const raw = event.target.value;
                    onBlur?.(raw);
                    setDraft(String(value));
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
            {suffix ? (
                <span className="pr-2 text-[11px] font-medium" style={{ color: p.muted }}>
                    {suffix}
                </span>
            ) : null}
        </label>
    );
}

/** W / H 像素输入框（h-8 rounded-[7px]，纯平微底槽）。 */
export function SettingsDimensionInput({
    prefix,
    value,
    disabled = false,
    onCommit,
}: {
    prefix: "W" | "H";
    value: number;
    disabled?: boolean;
    onCommit: (value: number) => void;
}) {
    const p = useSettingsPalette();
    return (
        <label
            className="flex h-8 items-center gap-1.5 overflow-hidden rounded-[7px] px-2.5 text-xs"
            style={{
                backgroundColor: p.trackBg,
                color: p.text,
                opacity: disabled ? 0.5 : 1,
            }}
            onMouseDown={(event) => event.stopPropagation()}
        >
            <span className="text-[11px] font-medium" style={{ color: p.muted }}>
                {prefix}
            </span>
            <input
                type="number"
                min={1}
                disabled={disabled}
                className="min-w-0 flex-1 bg-transparent text-xs font-medium tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                style={{ fontSize: 12, lineHeight: 1, color: p.text, WebkitTextFillColor: p.text }}
                defaultValue={value || ""}
                key={`${prefix}-${value}`}
                onBlur={(event) => {
                    const next = Math.max(1, Math.floor(Number(event.currentTarget.value) || value || 1024));
                    event.currentTarget.value = String(next);
                    onCommit(next);
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}

/** 16 倍数对齐紧凑按钮（h-8 rounded-[7px]）。 */
export function SettingsSnapButton({
    active,
    title,
    onClick,
}: {
    active: boolean;
    title?: string;
    onClick: () => void;
}) {
    const p = useSettingsPalette();
    return (
        <button
            type="button"
            title={title}
            aria-pressed={active}
            className="h-8 shrink-0 cursor-pointer rounded-[7px] border px-2 text-[11.5px] font-semibold tabular-nums transition-colors duration-150 outline-none"
            style={{
                fontSize: 11.5,
                lineHeight: 1,
                backgroundColor: active ? p.activeBg : p.trackBg,
                borderColor: active ? p.activeBorder : "transparent",
                color: active ? p.activeText : p.muted,
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onClick}
        >
            16×
        </button>
    );
}

/** 音频指令/歌词等文本输入域（8px 圆角微底槽）。 */
export function SettingsTextarea({
    value,
    placeholder,
    onChange,
    className,
}: {
    value: string;
    placeholder?: string;
    onChange: (value: string) => void;
    className?: string;
}) {
    const p = useSettingsPalette();
    return (
        <textarea
            value={value}
            placeholder={placeholder}
            className={cn(
                "thin-scrollbar w-full resize-none rounded-[8px] border px-2.5 py-2 text-xs leading-5 outline-none transition-colors",
                className,
            )}
            style={{
                fontSize: 12,
                lineHeight: "18px",
                backgroundColor: p.trackBg,
                borderColor: p.inputBorder,
                color: p.text,
            }}
            onChange={(event) => onChange(event.target.value)}
            onMouseDown={(event) => event.stopPropagation()}
        />
    );
}
