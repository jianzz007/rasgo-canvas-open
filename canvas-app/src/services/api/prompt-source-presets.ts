import { nanoid } from "nanoid";

export type PromptSource = {
    id: string;
    name: string;
    url: string;
    homepage: string;
    enabled: boolean;
    builtIn: boolean;
};

export const PROMPT_REGISTRY_HOMEPAGE = "https://github.com/yukkcat/image-prompts";
const PROMPT_REGISTRY_SOURCE_BASE = "https://raw.githubusercontent.com/yukkcat/image-prompts/main/dist/sources";

export function createPromptSource(source?: Partial<PromptSource>): PromptSource {
    return {
        id: source?.id?.trim() || nanoid(),
        name: source?.name?.trim() || "",
        url: source?.url?.trim() || "",
        homepage: source?.homepage?.trim() || "",
        enabled: source?.enabled ?? true,
        builtIn: source?.builtIn ?? false,
    };
}

export const DEFAULT_PROMPT_SOURCES: PromptSource[] = [
    { id: "haohaoxue-prompts", name: "好好学 AI 提示词库", url: "/prompts/haohaoxue.json", homepage: "https://www.haohaoxue.com/prompts/", enabled: true, builtIn: true },
    { id: "goodcase-prompts", name: "GoodCase.ai 案例库", url: "/prompts/goodcase.json", homepage: "https://goodcase.ai/cases", enabled: true, builtIn: true },
    // MeiGen 灵感库：数据抓自其公开搜索接口 /api/search（免登录、不花积分），静态快照随仓库发布。
    // 更新方式：node scripts 重抓写回 public/prompts/meigen.json（分类取它的 8 个官方分类名）。
    { id: "meigen-prompts", name: "MeiGen 灵感库", url: "/prompts/meigen.json", homepage: "https://www.meigen.ai/", enabled: true, builtIn: true },
    registrySource("banana-prompt-quicker", "Banana Prompt Quicker", "https://glidea.github.io/banana-prompt-quicker/"),
    registrySource("davidwu-gpt-image2-prompts", "DavidWu GPT Image 2", "https://github.com/davidwuw0811-boop/awesome-gpt-image2-prompts"),
    registrySource("freestylefly-gpt-image-2", "Freestylefly GPT Image 2", "https://github.com/freestylefly/awesome-gpt-image-2"),
    registrySource("awesome-gpt-image", "Awesome GPT Image", "https://github.com/ZeroLu/awesome-gpt-image"),
    registrySource("awesome-gpt4o-image-prompts", "Awesome GPT-4o", "https://github.com/ImgEdify/Awesome-GPT4o-Image-Prompts"),
    registrySource("youmind-gpt-image-2", "YouMind GPT Image 2", "https://github.com/YouMind-OpenLab/awesome-gpt-image-2"),
    registrySource("youmind-nano-banana-pro", "YouMind Nano Banana Pro", "https://github.com/YouMind-OpenLab/awesome-nano-banana-pro-prompts"),
    // 与 freestylefly-gpt-image-2 同一份数据（541 条），差别在封面图走 canghe CDN（国内比 GitHub raw 快），故默认关闭二选一。
    { id: "gpt-image2-gallery", name: "GPT Image 2 Gallery", url: "https://gpt-image2.canghe.ai/cases.json", homepage: "https://gpt-image2.canghe.ai/", enabled: false, builtIn: true },
];

function registrySource(id: string, name: string, homepage: string): PromptSource {
    return { id, name, url: `${PROMPT_REGISTRY_SOURCE_BASE}/${id}.json`, homepage, enabled: true, builtIn: true };
}
