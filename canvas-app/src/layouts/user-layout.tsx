import { lazy, Suspense, useEffect, useRef, type ReactNode } from "react";

import { useAgentStore } from "@/stores/use-agent-store";
import { useConfigStore } from "@/stores/use-config-store";

const AgentPanel = lazy(() => import("@/components/agent/agent-panel").then((m) => ({ default: m.AgentPanel })));
const AppConfigModal = lazy(() => import("@/components/layout/app-config-modal").then((m) => ({ default: m.AppConfigModal })));

const isEmbedMode = () =>
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("embed");

export default function UserLayout({ children }: { children: ReactNode }) {
    const embed = isEmbedMode();
    const autoConnectRef = useRef(false);
    const bridgeEnabled = useConfigStore((state) => state.config.bridgeModeEnabled !== false);
    const configDialogOpen = useConfigStore((state) => state.isConfigOpen);
    const agentToken = useAgentStore((state) => state.token);
    const agentEnabled = useAgentStore((state) => state.enabled);
    const agentConnected = useAgentStore((state) => state.connected);
    const connectAgent = useAgentStore((state) => state.connectAgent);
    const panelMounted = useAgentStore((state) => state.panelMounted);

    useEffect(() => {
        // 桥接模式关闭时不要尝试连本机桥接：连不上会失败并把 Agent 面板顶到
        // 「连接本地 Agent」引导页（画布模型引擎根本不需要这个连接）。
        if (!bridgeEnabled) return;
        if (autoConnectRef.current || agentEnabled || agentConnected || !agentToken.trim()) return;
        autoConnectRef.current = true;
        connectAgent({ silent: true });
    }, [agentConnected, agentEnabled, agentToken, connectAgent, bridgeEnabled]);

    return (
        <div className="flex h-dvh overflow-hidden bg-background text-foreground">
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
            </div>
            {!embed && panelMounted ? (
                <Suspense fallback={null}>
                    <AgentPanel />
                </Suspense>
            ) : null}
            {!embed && configDialogOpen ? (
                <Suspense fallback={null}>
                    <AppConfigModal />
                </Suspense>
            ) : null}
        </div>
    );
}
