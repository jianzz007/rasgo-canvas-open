import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App, ConfigProvider } from "antd";
import type { Locale } from "antd/es/locale";
import zhCN from "antd/es/locale/zh_CN";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import { useTranslation } from "react-i18next";

import { ClientRootInit } from "@/components/layout/client-root-init";
import { changeAppLocale, type AppLocale } from "@/i18n";
import { getAntThemeConfig } from "@/lib/app-theme";
import { useThemeStore } from "@/stores/use-theme-store";

const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 30_000,
            retry: false,
            refetchOnWindowFocus: false,
        },
    },
});

export function AppProviders({ children }: { children: ReactNode }) {
    const { i18n, t } = useTranslation();
    const theme = useThemeStore((state) => state.theme);
    const dark = theme === "dark";
    const locale = i18n.resolvedLanguage as AppLocale;
    const [enLocale, setEnLocale] = useState<Locale | null>(null);

    useEffect(() => {
        if (locale !== "en-US" || enLocale) return;
        let cancelled = false;
        void import("antd/es/locale/en_US").then((mod) => {
            if (!cancelled) setEnLocale(mod.default);
        });
        return () => {
            cancelled = true;
        };
    }, [enLocale, locale]);

    useEffect(() => {
        document.documentElement.classList.toggle("dark", dark);
        document.documentElement.style.colorScheme = theme;
    }, [dark, theme]);

    useEffect(() => {
        document.documentElement.lang = locale;
        document.title = t("meta.title");
        document.querySelector('meta[name="description"]')?.setAttribute("content", t("meta.description"));
        dayjs.locale(locale === "zh-CN" ? "zh-cn" : "en");
    }, [locale, t]);

    // 同源多标签/iframe 间实时同步主题与语言，避免换主题时不得不重载正在跑任务的页面。
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === "infinite-canvas:theme_store") {
                void useThemeStore.persist.rehydrate();
            } else if (event.key === "infinite-canvas:locale" && (event.newValue === "zh-CN" || event.newValue === "en-US")) {
                void changeAppLocale(event.newValue);
            }
        };
        window.addEventListener("storage", onStorage);
        return () => window.removeEventListener("storage", onStorage);
    }, []);

    return (
        <ConfigProvider locale={locale === "en-US" && enLocale ? enLocale : zhCN} theme={getAntThemeConfig(dark)} tooltip={{ arrow: false }}>
            <App>
                <QueryClientProvider client={queryClient}>
                    <ClientRootInit>{children}</ClientRootInit>
                </QueryClientProvider>
            </App>
        </ConfigProvider>
    );
}
