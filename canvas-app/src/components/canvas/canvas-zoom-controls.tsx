import React, { useEffect, useRef, useState } from "react";
import { Compass, Focus, HelpCircle } from "lucide-react";
import { Button, Modal, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import type { ViewportChannel } from "@/lib/canvas/canvas-viewport-engine";
import { useThemeStore } from "@/stores/use-theme-store";

type CanvasZoomControlsProps = {
    scale: number;
    viewportChannel?: ViewportChannel;
    onScaleChange: (scale: number) => void;
    onReset: () => void;
    fitScale?: number;
    onFitAll?: () => void;
    isMiniMapOpen: boolean;
    onToggleMiniMap: () => void;
};

export const CanvasZoomControls = React.memo(function CanvasZoomControls({
    scale,
    viewportChannel,
    onScaleChange,
    onReset,
    fitScale,
    onFitAll,
    isMiniMapOpen,
    onToggleMiniMap,
}: CanvasZoomControlsProps) {
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    /**
     * 滑条默认不显示，点百分比才在**上方浮出**一个小面板。
     *
     * 不把滑条内联展开，是因为那会把整条 dock 撑宽近一倍（176 → 276px），
     * 每次调缩放都要把 dock 挤一下再弹回来。浮框则不动 dock 的尺寸。
     *
     * `popoverX` 是浮框中心相对 dock 左边缘的位置 —— 打开时按百分比按钮实测一次，
     * 让它落在百分比正上方。这里用 ref 回调 + 同步读 `getBoundingClientRect`，
     * **不依赖 ResizeObserver / rAF**（本项目的内嵌浏览器里那两个回调不触发，见 AGENTS.md §3.5.1）。
     */
    const [sliderOpen, setSliderOpen] = useState(false);
    const [popoverX, setPopoverX] = useState<number | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const percentRef = useRef<HTMLButtonElement>(null);
    const sliderInputRef = useRef<HTMLInputElement>(null);
    const { t } = useTranslation();

    // 命令式订阅实时缩放比例：60fps 滚轮缩放期间直接改写文本节点，不触发 React 重渲染。
    useEffect(() => {
        if (!viewportChannel) return;
        const applyScale = (k: number) => {
            const pct = String(Math.round(k * 100));
            if (percentRef.current) percentRef.current.textContent = `${pct}%`;
            if (sliderInputRef.current && document.activeElement !== sliderInputRef.current) {
                sliderInputRef.current.value = pct;
            }
        };
        applyScale(viewportChannel.get().k);
        return viewportChannel.subscribe((vp) => applyScale(vp.k));
    }, [viewportChannel]);
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const dockStyle = { background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.item, boxShadow: colorTheme === "dark" ? "0 18px 45px rgba(0,0,0,.32), inset 0 1px 0 rgba(255,255,255,.07)" : "0 16px 40px rgba(23,23,23,.10), inset 0 1px 0 rgba(255,255,255,.85)" };
    const activeStyle = { background: theme.toolbar.activeBg, color: theme.toolbar.activeText };

    /** 打开浮框时量一次百分比按钮的位置，把浮框中心对上去。 */
    const toggleSlider = () => {
        if (sliderOpen) {
            setSliderOpen(false);
            return;
        }
        const root = rootRef.current;
        const percent = percentRef.current;
        if (root && percent) {
            const rootBox = root.getBoundingClientRect();
            const percentBox = percent.getBoundingClientRect();
            setPopoverX(percentBox.left - rootBox.left + percentBox.width / 2);
        }
        setSliderOpen(true);
    };

    // 点/聚焦到 dock 之外就收起浮框。用 pointerdown 捕获阶段，免得被画布的 stopPropagation 吃掉。
    useEffect(() => {
        if (!sliderOpen) return;
        const handlePointerDown = (event: PointerEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setSliderOpen(false);
        };
        document.addEventListener("pointerdown", handlePointerDown, true);
        return () => document.removeEventListener("pointerdown", handlePointerDown, true);
    }, [sliderOpen]);

    // 捕获阶段处理 Esc：确保焦点不在弹窗内时也能立即关闭，且不误清画布选区。
    useEffect(() => {
        if (!shortcutsOpen) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                setShortcutsOpen(false);
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [shortcutsOpen]);

    return (
        <>
            {/* 移动端轻浮「适配全览」单按钮：避开底部 Dock，缩放改由双指捏合 */}
            <div
                className="absolute right-2.5 z-40 md:hidden"
                style={{ bottom: "calc(64px + env(safe-area-inset-bottom, 0px))" }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                <button
                    type="button"
                    onClick={onFitAll || onReset}
                    aria-label={t("canvas.fitAll", { defaultValue: "适配全览" })}
                    className="grid size-9 place-items-center rounded-xl border shadow-lg backdrop-blur-xl"
                    style={dockStyle}
                >
                    <Focus className="size-4" />
                </button>
            </div>
            <div ref={rootRef} className="absolute bottom-5 left-5 z-50 hidden md:block" onMouseDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} onPointerLeave={() => setSliderOpen(false)}>
            <div className="flex h-11 items-center gap-1 rounded-xl border px-1.5 shadow-lg backdrop-blur-xl" style={dockStyle}>
                <Tooltip title={isMiniMapOpen ? t("canvas.miniMapClose") : t("canvas.miniMapOpen")}>
                    <Button
                        type="text"
                        className="!h-8 !w-8 !min-w-8 !p-0"
                        style={isMiniMapOpen ? activeStyle : { color: theme.toolbar.item }}
                        icon={<Compass className="size-4" />}
                        onClick={() => {
                            setSliderOpen(false);
                            onToggleMiniMap();
                        }}
                        aria-label={isMiniMapOpen ? t("canvas.miniMapClose") : t("canvas.miniMapOpen")}
                    />
                </Tooltip>
                <Tooltip title={t("canvas.resetView")}>
                    <Button type="text" className="!h-8 !w-8 !min-w-8 !p-0" style={{ color: theme.toolbar.item }} icon={<Focus className="size-4" />} onClick={onReset} aria-label={t("canvas.resetView")} />
                </Tooltip>
                {/* 百分比按钮**不套 Tooltip**：antd 的提示浮在按钮上方，正好压住
                    缩放浮框，拖滑条时会挡住手柄。无障碍名走 aria-label 就够了。 */}
                <button
                    ref={percentRef}
                    type="button"
                    className="h-8 rounded-md px-2 text-xs tabular-nums transition hover:bg-black/5 dark:hover:bg-white/10"
                    style={{ color: theme.node.muted, background: sliderOpen ? theme.toolbar.activeBg : "transparent" }}
                    aria-label={t("canvas.zoom")}
                    aria-expanded={sliderOpen}
                    onClick={toggleSlider}
                >
                    {Math.round(scale * 100)}%
                </button>
                <Tooltip title={t("canvas.shortcuts")}>
                    <Button type="text" className="!h-8 !w-8 !min-w-8 !p-0" style={shortcutsOpen ? activeStyle : { color: theme.toolbar.item }} icon={<HelpCircle className="size-4" />} onClick={() => setShortcutsOpen(true)} aria-label={t("canvas.shortcuts")} />
                </Tooltip>
            </div>
            {/* 缩放浮框：贴在 dock 正上方，中心对齐百分比按钮。
                外层盒子的 `pb-2` 不只是间距 —— 它让指针从 dock 走向浮框时**始终在
                本组件的子树内**，否则穿过那 8px 空隙会触发 dock 的 pointerleave，浮框当场消失。 */}
            {sliderOpen ? (
                <div className="absolute bottom-full z-[60] pb-2" style={{ left: popoverX ?? "50%", transform: "translateX(-50%)" }}>
                    <div className="w-48 space-y-2 rounded-xl border px-3 py-2.5 shadow-xl backdrop-blur-xl" style={{ ...dockStyle, background: colorTheme === "dark" ? "rgba(26,26,26,.94)" : "rgba(255,255,255,.95)" }}>
                        <div className="grid grid-cols-4 gap-1">
                            {(() => {
                                const fitPct = onFitAll && fitScale != null ? Math.round(fitScale * 100) : null;
                                const showDistinctFit = fitPct != null && fitPct !== 50 && fitPct !== 100 && fitPct !== 200;
                                const presets: Array<{ label: string; highlight?: boolean; title?: string; onClick: () => void }> = [
                                    ...(showDistinctFit
                                        ? [
                                              {
                                                  label: `${fitPct}%`,
                                                  highlight: true,
                                                  title: t("canvas.fitAll"),
                                                  onClick: () => {
                                                      onFitAll?.();
                                                      setSliderOpen(false);
                                                  },
                                              },
                                          ]
                                        : [{ label: "25%", onClick: () => onScaleChange(0.25) }]),
                                    { label: "50%", onClick: () => (fitPct === 50 && onFitAll ? (onFitAll(), setSliderOpen(false)) : onScaleChange(0.5)) },
                                    { label: "100%", onClick: () => (fitPct === 100 && onFitAll ? (onFitAll(), setSliderOpen(false)) : onScaleChange(1)) },
                                    { label: "200%", onClick: () => onScaleChange(2) },
                                ];
                                return presets.map((item) => (
                                    <button
                                        key={item.label}
                                        type="button"
                                        onClick={item.onClick}
                                        title={item.title}
                                        aria-label={item.title || item.label}
                                        className="h-7 cursor-pointer whitespace-nowrap rounded-md px-1 text-[11px] font-medium tabular-nums transition hover:bg-black/5 dark:hover:bg-white/10"
                                        style={{ color: item.highlight ? theme.node.text : theme.node.muted }}
                                    >
                                        {item.label}
                                    </button>
                                ));
                            })()}
                        </div>
                        <input
                            ref={sliderInputRef}
                            type="range"
                            min="5"
                            max="500"
                            step="1"
                            defaultValue={Math.round((viewportChannel?.get().k ?? scale) * 100)}
                            className="canvas-zoom-range block w-full"
                            onChange={(event) => onScaleChange(Number(event.target.value) / 100)}
                            aria-label={t("canvas.zoom")}
                            autoFocus
                        />
                    </div>
                </div>
            ) : null}
            <Modal title={t("canvas.shortcuts")} open={shortcutsOpen} onCancel={() => setShortcutsOpen(false)} footer={null} width={580} keyboard centered>
                <div className="thin-scrollbar max-h-[78vh] space-y-0.5 overflow-y-auto border-t pt-2.5 text-sm" style={{ borderColor: theme.node.stroke }}>
                    <Shortcut isDark={colorTheme === "dark"} keys={["Ctrl / Space", t("canvas.shortcut.drag")]} value={t("canvas.shortcut.toggleTool")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={[t("canvas.shortcut.wheel")]} value={t("canvas.shortcut.zoom")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={[t("canvas.shortcut.zoomSlider")]} value={t("canvas.shortcut.preciseZoom")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Ctrl / Cmd", "+ / − / 0"]} value={`${t("canvas.shortcut.zoom")} / ${t("canvas.resetView")}`} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Shift + 1 / Shift + 2"]} value={`${t("canvas.fitAll")} / ${t("canvas.fitSelection")}`} />
                    <Shortcut isDark={colorTheme === "dark"} keys={[t("canvas.shortcut.drag")]} value={t("canvas.shortcut.boxSelect")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Shift / Cmd", t("canvas.shortcut.click")]} value={t("canvas.shortcut.addSelection")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Ctrl / Cmd", "A"]} value={t("canvas.shortcut.selectAll")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Ctrl / Cmd", "C / V"]} value={t("canvas.shortcut.copyPaste")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Ctrl / Cmd", "Z"]} value={t("canvas.undo")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Ctrl / Cmd", "Shift", "Z"]} value={t("canvas.redo")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Ctrl / Cmd", "Y"]} value={t("canvas.redo")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Delete / Backspace"]} value={t("canvas.shortcut.delete")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={["Esc"]} value={t("canvas.shortcut.escape")} />
                    <Shortcut isDark={colorTheme === "dark"} keys={[t("canvas.shortcut.dropMedia")]} value={t("canvas.shortcut.upload")} />
                </div>
            </Modal>
        </div>
        </>
    );
});

function Shortcut({ keys, value, isDark }: { keys: string[]; value: string; isDark: boolean }) {
    return (
        <div className="grid grid-cols-[minmax(0,1fr)_184px] items-center gap-4 rounded-lg px-1 py-1">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                {keys.map((key, index) => (
                    <span key={`${key}-${index}`} className="flex items-center gap-1.5">
                        {index ? <span className="text-xs opacity-35">+</span> : null}
                        <kbd
                            className="min-w-8 rounded-md border px-2 py-1 text-center text-xs font-medium leading-none"
                            style={
                                isDark
                                    ? {
                                          borderColor: "rgba(255,255,255,.14)",
                                          background: "linear-gradient(rgba(255,255,255,.10), rgba(255,255,255,.05))",
                                          color: "rgba(236,238,242,.92)",
                                          boxShadow: "inset 0 -1px 0 rgba(0,0,0,.35), 0 1px 2px rgba(0,0,0,.22)",
                                      }
                                    : {
                                          borderColor: "rgba(115,115,115,.28)",
                                          background: "linear-gradient(#fff, rgba(245,245,245,.92))",
                                          color: "rgb(82,82,82)",
                                          boxShadow: "inset 0 -1px 0 rgba(0,0,0,.08), 0 1px 2px rgba(0,0,0,.06)",
                                      }
                            }
                        >
                            {key}
                        </kbd>
                    </span>
                ))}
            </span>
            <span className="text-right text-sm opacity-60">{value}</span>
        </div>
    );
}
