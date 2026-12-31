import { useTranslation } from "react-i18next";

import { AppConfigPanel } from "@/components/layout/app-config-modal";
import { useThemeStore } from "@/stores/use-theme-store";

export default function ConfigPage() {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    return (
        <main
            className="h-full overflow-y-auto"
            style={{
                backgroundColor: isDark ? "#101114" : "#f7f7f7",
                color: isDark ? "#f5f5f5" : "#171717",
            }}
        >
            <div className="mx-auto max-w-6xl px-3 py-3 sm:px-6 sm:py-6">
                <div className="mb-4 hidden md:block sm:mb-5">
                    <h1
                        className="!m-0 text-[19px] font-semibold leading-none tracking-tight"
                        style={{ color: isDark ? "#f5f5f5" : "#141414" }}
                    >
                        {t("config.title")}
                    </h1>
                </div>
                <div
                    className="rounded-[12px] p-3.5 sm:p-5"
                    style={{
                        backgroundColor: isDark ? "#18191e" : "#ffffff",
                        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
                    }}
                >
                    <AppConfigPanel />
                </div>
            </div>
        </main>
    );
}
