import i18n from "i18next";
import { initReactI18next } from "react-i18next";

import zhCN from "@/i18n/locales/zh-CN";

export type AppLocale = "zh-CN" | "en-US";

const LOCALE_STORAGE_KEY = "infinite-canvas:locale";

// 该模块会被测试等非浏览器环境导入，没有 localStorage 时不能在初始化阶段抛错
const localeStorage = typeof localStorage === "undefined" ? null : localStorage;
const savedLocale = localeStorage?.getItem(LOCALE_STORAGE_KEY);
const initialLocale: AppLocale = savedLocale === "en-US" ? "en-US" : "zh-CN";

let enLocaleLoading: Promise<void> | null = null;
async function ensureLocaleLoaded(locale: AppLocale) {
    if (locale === "zh-CN" || i18n.hasResourceBundle("en-US", "translation")) return;
    if (!enLocaleLoading) {
        enLocaleLoading = import("@/i18n/locales/en-US")
            .then((mod) => {
                i18n.addResourceBundle("en-US", "translation", mod.default, true, true);
            })
            .finally(() => {
                enLocaleLoading = null;
            });
    }
    await enLocaleLoading;
}

i18n.use(initReactI18next).init({
    resources: {
        "zh-CN": { translation: zhCN },
    },
    lng: "zh-CN",
    fallbackLng: "zh-CN",
    supportedLngs: ["zh-CN", "en-US"],
    initAsync: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
});

// 仅当用户本地显式选择了英文时，首屏异步拉取英文包并切换，中文默认首屏省去 120KB 词表。
if (initialLocale === "en-US") {
    void ensureLocaleLoaded("en-US").then(() => i18n.changeLanguage("en-US"));
}

export async function changeAppLocale(locale: AppLocale) {
    localeStorage?.setItem(LOCALE_STORAGE_KEY, locale);
    await ensureLocaleLoaded(locale);
    return i18n.changeLanguage(locale);
}

export default i18n;
