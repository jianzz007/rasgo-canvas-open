import { UsageStatsPanel } from "@/components/stats/usage-stats-panel";
import { useThemeStore } from "@/stores/use-theme-store";

export default function StatsPage() {
    const isDark = useThemeStore((state) => state.theme) === "dark";

    return (
        <main
            className="h-full overflow-y-auto"
            style={{
                backgroundColor: isDark ? "#101114" : "#f7f7f7",
                color: isDark ? "#f5f5f5" : "#171717",
            }}
        >
            <div className="mx-auto max-w-6xl px-6 py-6">
                <div className="mb-5">
                    <h1
                        className="!m-0 text-[19px] font-semibold leading-none tracking-tight"
                        style={{ color: isDark ? "#f5f5f5" : "#141414" }}
                    >
                        使用统计
                    </h1>
                </div>
                <UsageStatsPanel />
            </div>
        </main>
    );
}
