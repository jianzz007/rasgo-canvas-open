// Filerobot 自带的英文词典走的是包内深路径（没有对外 exports，也没有 .d.ts）。
// 这里只补一个最小声明，供 `lib/image-editor/translations.ts` 在英文界面下把词典“还原”成英文。
declare module "react-filerobot-image-editor/lib/context/defaultTranslations" {
    const translations: Record<string, string>;
    export default translations;
}
