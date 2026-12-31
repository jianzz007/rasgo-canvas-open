import { useState, type PointerEvent as ReactPointerEvent } from "react";
import { X } from "lucide-react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { LocalAgentPanel } from "./local-agent-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { CANVAS_AGENT_PANEL_MOTION_MS, useAgentStore } from "@/stores/use-agent-store";
import { useThemeStore } from "@/stores/use-theme-store";

const PANEL_MOTION_SECONDS = CANVAS_AGENT_PANEL_MOTION_MS / 1000;

export function AgentPanel() {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const width = useAgentStore((state) => state.width);
    const [resizing, setResizing] = useState(false);
    const panelMounted = useAgentStore((state) => state.panelMounted);
    const panelOpen = useAgentStore((state) => state.panelOpen);
    const panelClosing = useAgentStore((state) => state.panelClosing);
    const closePanel = useAgentStore((state) => state.closePanel);
    const setAgentState = useAgentStore((state) => state.setAgentState);
    const isMobile = useIsMobile();
    const startResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = width;
        let nextWidth = startWidth;
        const onMove = (moveEvent: PointerEvent) => {
            const maxAllowed = Math.min(760, Math.max(360, window.innerWidth - 48));
            nextWidth = Math.min(maxAllowed, Math.max(360, startWidth + startX - moveEvent.clientX));
            setAgentState({ width: nextWidth });
        };
        const onUp = () => {
            localStorage.setItem("canvas-agent-panel-width", String(nextWidth));
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            setResizing(false);
        };
        setResizing(true);
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    };

    if (!panelMounted) return null;

    if (isMobile) {
        return (
            <>
                <motion.div
                    className="fixed inset-0 z-[88] bg-black/55 backdrop-blur-[2px]"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: panelOpen ? 1 : 0 }}
                    transition={{ duration: 0.22 }}
                    style={{ pointerEvents: panelOpen && !panelClosing ? "auto" : "none" }}
                    onClick={closePanel}
                />
                <motion.aside
                    className="fixed inset-x-0 bottom-0 z-[92] flex h-[84dvh] max-h-[84dvh] w-full flex-col overflow-hidden rounded-t-[20px] border-t shadow-2xl"
                    data-canvas-shortcuts-ignore
                    data-agent-panel-root
                    initial={{ y: "100%" }}
                    animate={{ y: panelOpen ? 0 : "100%" }}
                    transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
                    style={{
                        paddingBottom: "env(safe-area-inset-bottom, 0px)",
                        background: theme.node.panel,
                        borderColor: theme.node.stroke,
                        color: theme.node.text,
                        pointerEvents: panelOpen && !panelClosing ? "auto" : "none",
                    }}
                >
                    <div
                        className="flex shrink-0 items-center justify-between border-b px-4 py-2"
                        style={{ borderColor: theme.node.stroke }}
                    >
                        <span className="text-sm font-semibold">Agent</span>
                        <span className="h-1 w-9 rounded-full bg-current opacity-20" aria-hidden="true" />
                        <button
                            type="button"
                            onClick={closePanel}
                            aria-label={t("common.close", { defaultValue: "关闭" })}
                            className="grid size-7 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.node.muted }}
                        >
                            <X className="size-4" />
                        </button>
                    </div>
                    <div className="min-h-0 flex-1 overflow-hidden">
                        <LocalAgentPanel embedded />
                    </div>
                </motion.aside>
            </>
        );
    }

    return (
        <motion.div
            className="relative z-[70] flex h-full shrink-0"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: panelOpen ? width + 1 : 0, opacity: panelOpen ? 1 : 0 }}
            transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: "clip", pointerEvents: panelOpen && !panelClosing ? undefined : "none" }}
        >
            <motion.aside
                className="relative flex h-full shrink-0 flex-col border-l"
                data-canvas-shortcuts-ignore
                data-agent-panel-root
                initial={{ x: 48 }}
                animate={{ x: panelClosing ? 28 : 0 }}
                transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: [0.22, 1, 0.36, 1] }}
                style={{ width, background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
            >
                <button type="button" className="group/resize absolute inset-y-0 left-0 z-40 w-4 -translate-x-1/2 cursor-col-resize" onPointerDown={startResize} aria-label={t("agent.panel.resize")}>
                    <span className={`pointer-events-none mx-auto block h-full w-0.5 transition-colors ${resizing ? "bg-blue-500/70" : "bg-transparent group-hover/resize:bg-blue-500/45"}`} />
                </button>
                <LocalAgentPanel embedded />
            </motion.aside>
        </motion.div>
    );
}
