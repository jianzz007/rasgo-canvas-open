import type { ImageModelSpec } from "@/lib/image/image-model-spec";
import type { VideoModelSpec } from "@/lib/video/video-model-spec";
import { apiGet } from "@/services/api/request";

export type ModelCost = {
    model: string;
    credits: number;
};

/** 内置网关下发的「模型 × 渠道」条目（不去重，同名模型来自不同渠道会各有一条）。 */
export type PublicModelEntry = {
    name: string;
    /** 展示名（服务端 label 优先、无 label 用模型名）。2026-11-14 起服务端下发，供下拉直接显示。 */
    label?: string;
    caps: string[];
    channel: string;
    providerId: string;
    /**
     * 路由/屏蔽清单用的**稳定 ref**（2026-11-14 脱敏）：非 admin = 渠道 aliasId（8 位随机码，落盘持久），
     * admin 条目缺省 = channel 真名。前端路由值「模型名（ref）」、gatewayOnly 收集都走它，
     * 渠道显示名改成「线路 N」后路由不再依赖显示文本。
     */
    ref?: string;
    /** 渠道的 base_url，用于与前端自配渠道对应（按上游地址匹配）。**仅 admin 下发**（脱敏字段）。 */
    baseUrl?: string;
    /**
     * 该渠道是「异步任务 + 比例 size」协议，直连走不通（提交只拿到任务 id），必须经内置网关。
     * 前端据此隐藏同名的直连条目，避免用户选到必然失败的那条。
     */
    /** 上游协议标记（如 "gemini"），由服务端脱敏后按需要透传给前端识别特定协议能力（如 Nano Banana 3 的 8K 档位）。 */
    protocol?: string;
    /** 视频模型渠道协议适配器（脱敏）："vendorA" | "vendorB" | "vendorC-h3"，供网关模式精确分派 JSON 协议。 */
    videoAdapter?: string;
    gatewayOnly?: boolean;
    /** 个人渠道条目（2026-10-26）：按账号自配、只影响本人，也经内置网关转发。前端据此豁免模型下拉的同名去重。 */
    personal?: boolean;
    /** 全局显示名次（2026-12-16）：来自 model-order.json；没名次时服务端给大数 9007199254740991。 */
    rank?: number;
    /**
     * 团队级隐藏（2026-12-09）：admin 在配置里关掉的模型，服务端持久化（data/model-hidden.json）
     * 并在此标记 hidden=true —— 编辑器仍可见（可重新显示），所有下拉按此过滤、不下发。全站生效。
     */
    hidden?: boolean;
    /** 管理员自定义的视频模型参数规格（画幅、清晰度、时长、参考上限、提示）。 */
    videoSpec?: VideoModelSpec;
    /** 管理员自定义的生图模型参数规格（比例、自定义尺寸、分辨率、画质、最大张数、透明底、提示）。 */
    imageSpec?: ImageModelSpec;
};

export type PublicModelChannelSetting = {
    availableModels: string[];
    /** 可选：老版本服务端不下发，缺失时前端退回按模型名去重渲染。 */
    availableModelEntries?: PublicModelEntry[];
    /**
     * 全量条目（含被隐藏项、带 hidden 标记），仅配置编辑器用（让用户能重新显示）。
     * 下拉一律用 availableModelEntries（服务端已剔除隐藏项）。老服务端不下发时退化为 availableModelEntries。
     */
    allModelEntries?: PublicModelEntry[];
    /** 当前用户被禁止使用的本地引擎模型键（如 ["qwen-image-2.1", "minimax-h3"]）。 */
    deniedLocalModels?: string[];
    /** 本地模型自定义名（2026-12-16）：[模型名] → 自定义名；只含改过名的条目。 */
    localModelLabels?: Record<string, string>;
    /** 本地模型全局名次（2026-12-16）：键 local-comfyui::模型名 → 名次。 */
    localModelRanks?: Record<string, number>;
    modelCosts: ModelCost[];
    defaultModel: string;
    defaultImageModel: string;
    defaultVideoModel: string;
    defaultTextModel: string;
    systemPrompt: string;
    allowCustomChannel: boolean | null;
};

export type PublicSettings = {
    /** 积分功能总开关（env CREDITS_ENABLED，老服务端不下发时按 undefined 处理）。关掉时积分 UI 整块隐藏。 */
    creditsEnabled?: boolean;
    /** 自助邮箱验证注册开关（env ALLOW_PUBLIC_REGISTER=1 时为 true；对内正式版默认 false/undefined）。 */
    allowPublicRegister?: boolean;
    /** Cloudflare Turnstile 公钥（服务端未配置密钥对时为空字符串，前端不渲染验证控件）。 */
    turnstileSiteKey?: string;
    modelChannel: PublicModelChannelSetting;
    auth: {
        allowRegister: boolean | null;
    };
};

export async function fetchPublicSettings(token?: string) {
    // 加时间戳破缓存：这个响应决定内置网关的模型清单（含 gatewayOnly 标记），
    // 一旦被浏览器缓存复用，改了渠道后模型下拉会一直是旧的（排查过一次，见 PROJECT_STATUS）。
    return apiGet<PublicSettings>("/api/settings", { t: Date.now() }, token);
}
