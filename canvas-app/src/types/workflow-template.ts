export type WorkflowCategory = "image" | "video" | "audio";

export interface WorkflowTemplate {
    // 基础信息
    id: string; // nanoid 生成的唯一 ID
    name: string; // 显示名称
    description: string; // 模板说明

    category: WorkflowCategory;
    /** 场景标签（如 电商 / 时尚 / 角色 / 空间 / 设计 / 品牌 / 社媒 / 视频 / 配音） */
    sceneTag?: string;

    // 基础配置（与 AiConfig 对应字段同值域；值域由各设置面板约束，这里只做搬运）
    model?: string; // 模型键 (如 'user-openaiCompat::gpt-image-2.5')
    quality?: string; // 生图质量 ("auto" | "high" | "medium" | "low")
    resolution?: string; // 分辨率 ("auto" | "1k" | "2k" | "4k")
    size?: string; // 尺寸或比例 ("16:9", "auto", "1024x1024")
    count?: number; // 张数

    background?: string; // 背景("" | "transparent")

    // 视频参数
    videoSeconds?: string; // 视频时长
    vquality?: string; // 视频分辨率 ("720", "540", "360")
    videoRefMode?: "fl" | "ref"; // 视频参考模式
    videoVeda?: string; // Veda 优化开关（bool 的字符串形态，与 AiConfig 一致）
    videoTier?: string; // 画质/速度档位（"speed" | "balanced" | "quality"，与 AiConfig 一致）

    // 音频参数
    audioVoice?: string; // 音色
    audioFormat?: string; // 音频格式
    audioSpeed?: string; // 语速
    audioLyrics?: string; // 本地引擎歌词
    audioSeconds?: string; // 本地引擎时长（秒）
    audioSeed?: string; // 本地引擎种子

    // 元数据
    createdAt: number; // Unix timestamp
    updatedAt: number;
    isSystem?: boolean; // 是否系统内置模板 (只读)

    /** 链式模板：一条「节点+连线」的工作流整体落画布；无 chain 的模板按单节点参数预设创建 */
    chain?: WorkflowTemplateChain;
}

export type WorkflowTemplateStepType = "image" | "video" | "audio" | "text";

export interface WorkflowTemplateStep {
    type: WorkflowTemplateStepType;
    /** 节点标题覆盖（链路可读性靠它，如「①产品图」） */
    title?: string;
    /** 预填内容：生成节点是提示词（留空则吃上游连线的内容），文本节点是 content 文案 */
    prompt?: string;
    /** 节点级参数（视频时长用 videoSeconds 命名，落节点 metadata 时映射成 seconds） */
    params?: Partial<
        Pick<WorkflowTemplate, "size" | "quality" | "resolution" | "background" | "count" | "videoSeconds" | "vquality" | "videoRefMode" | "videoVeda" | "videoTier" | "audioVoice" | "audioFormat" | "audioSpeed" | "audioLyrics" | "audioSeconds" | "audioSeed">
    >;
}

export interface WorkflowTemplateChain {
    steps: WorkflowTemplateStep[];
    /** 连线：from/to 是 steps 的下标，方向 = 生成时的上游 → 下游 */
    edges: Array<{ from: number; to: number }>;
}

// 模板存储接口
export interface WorkflowTemplateStore {
    templates: WorkflowTemplate[];
    version: number; // 存储版本，用于迁移
    lastModified: number;
}

/** 服务端同步记录（逐条 + 墓碑，同资产库/线程机制）：`template` 为 null 表示该条是墓碑。 */
export interface WorkflowTemplateRecord {
    id: string;
    template: WorkflowTemplate | null;
    createdAt?: number;
    updatedAt: number;
    deletedAt?: number;
}

import { nanoid } from "nanoid";

/** 生成新模板的基础结构 */
export function createEmptyTemplate(
    category: WorkflowCategory,
    overrides?: Partial<WorkflowTemplate>,
): WorkflowTemplate {
    const now = Date.now();
    return {
        id: nanoid(),
        name: "新模板",
        description: "",
        category,
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

/** 验证模板必填字段（用于从 localStorage 等外部来源读取时过滤脏数据） */
export function validateTemplate(template: unknown): template is WorkflowTemplate {
    if (typeof template !== "object" || template === null) return false;

    const t = template as Record<string, unknown>;
    const requiredFields = ["id", "name", "category", "createdAt", "updatedAt"];

    for (const field of requiredFields) {
        if (!(field in t)) return false;
    }

    if (!["image", "video", "audio"].includes(t.category as string)) return false;

    return true;
}
