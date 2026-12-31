import i18n from "@/i18n";

import { nanoid } from "nanoid";

import type { CanvasAgentOp, CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import { summarizeCanvasAgentOps, layoutAgentBatchPositions } from "@/lib/canvas/canvas-agent-ops";
import { emitCanvasEvent } from "@/lib/canvas/canvas-event-bus";
import { splitDataUrl } from "@/lib/canvas/canvas-image-data";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { findCustomImageModelSpec, specImageMaxCountForRole, specImageQualityFor, specImageResolutionFor, specImageSizeFor } from "@/lib/image/image-model-spec";
import { isAdminUser } from "@/services/api/auth";
import { useUserStore } from "@/stores/use-user-store";
import { listAllSkills, listSkills, loadProjectMemory, saveProjectMemory, saveSkill, SKILL_MAX_CHARS, SKILL_MAX_ITEMS } from "@/lib/agent/agent-memory";
import { computeSpatialHints, diagnoseGenerationError, type ErrorDiagnosis } from "@/lib/agent/canvas-spatial-and-diag";
import { selectCollectedGenerationNodeIds, shouldKeepWaitingForGenerations } from "@/lib/agent/generation-guard";
import { resolveInheritedAspectRatio } from "@/lib/agent/media-aspect-inherit";
import { formatCanvasImageInjectionLabel, type WebToolImageMeta } from "@/lib/agent/vision-injection";
import { BUILTIN_SKILLS } from "@/lib/agent/builtin-skills";
import { describeNodeToolCatalog, findNodeTool, nodeToolGenerationMode, resolveNodeToolsForNode, sanitizeNodeToolConfig } from "@/lib/agent/node-tool-registry";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeStatus } from "@/types/canvas";
import { requestMatting, type MattingModelId } from "@/services/api/matting";
import { fetchPrompts } from "@/services/api/prompts";
import { requestUpscale, type UpscaleModelId } from "@/services/api/upscale";
import { imageToDataUrl, storeServerImage, uploadImage } from "@/services/image-storage";
import { useAgentStore, type AgentMessageAttachment } from "@/stores/use-agent-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { useConfigStore } from "@/stores/use-config-store";

/** 画布模型（模式二）的工具目录：与浏览器执行器 1:1，schema 走 OpenAI function calling 格式。 */
export const WEB_AGENT_TOOLS = [
    {
        type: "function" as const,
        function: {
            name: "get_canvas_snapshot",
            description: "获取当前画布快照（节点、连线、选中项）。回答画布相关问题前先调用。",
            parameters: { type: "object", properties: {}, required: [] },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "apply_ops",
            description:
                "批量应用画布操作（add_node/update_node/delete_node/delete_connections/connect_nodes/group_nodes/align_nodes/set_viewport/select_nodes/run_generation）。生成类操作：add_node 建节点（必须显式给 id）后紧跟 run_generation 且 nodeId 用同一个 id。不要预建『产物图片』占位节点——生成管线会自动创建产物节点并连线。跨步骤要沿用前一步产物（角色/画风/场景一致，如先角色卡后分镜）时：先等该步生成完成（generations 返回非空），再 connect_nodes 把产物节点连到下一步的新节点当参考图——参考图只从连线收集，不连线就是纯文生图。",
            parameters: {
                type: "object",
                properties: {
                    ops: {
                        type: "array",
                        description: "要依次应用的操作列表",
                        items: {
                            type: "object",
                            oneOf: [
                                {
                                    type: "object",
                                    properties: {
                                        type: { enum: ["add_node"] },
                                        id: { type: "string", description: "节点 id（必须提供，供后续 run_generation/connect 引用）" },
                                        nodeType: { type: "string", description: "image/text/video/audio/group（生图请用 image 生成卡片节点；不要用 config——那是生图工作台节点，会跳转工作台并改写其配置）" },
                                        title: { type: "string" },
                                        position: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } },
                                        width: { type: "number" },
                                        height: { type: "number" },
                                    },
                                    required: ["type"],
                                },
                                {
                                    type: "object",
                                    properties: {
                                        type: { enum: ["update_node"] },
                                        id: { type: "string", description: "目标节点 id" },
                                        patch: { type: "object", properties: { title: { type: "string" }, content: { type: "string" }, prompt: { type: "string" } } },
                                    },
                                    required: ["type", "id"],
                                },
                                {
                                    type: "object",
                                    properties: {
                                        type: { enum: ["delete_node"] },
                                        id: { type: "string" },
                                        ids: { type: "array", items: { type: "string" } },
                                    },
                                    required: ["type"],
                                },
                                {
                                    type: "object",
                                    properties: {
                                        type: { enum: ["delete_connections"] },
                                        id: { type: "string", description: "单条连线 id" },
                                        ids: { type: "array", items: { type: "string" }, description: "多条连线 id" },
                                        all: { type: "boolean", description: "true 时清空全部连线（慎用）" },
                                    },
                                    required: ["type"],
                                },
                                {
                                    type: "object",
                                    properties: {
                                        type: { enum: ["set_viewport"] },
                                        viewport: {
                                            type: "object",
                                            description: "视口变换：x/y 平移（画布坐标）、k 缩放倍率（0.1~4）",
                                            properties: { x: { type: "number" }, y: { type: "number" }, k: { type: "number" } },
                                            required: ["x", "y", "k"],
                                        },
                                    },
                                    required: ["type", "viewport"],
                                },
                                {
                                    type: "object",
                                    description: "连线：上游节点连到生成节点。生成时上游图片自动成为该节点的参考图（图生图），上游文本自动拼进提示词；要沿用前一步产物的角色/画风/场景时必须连线——参考图只从连线收集，只写提示词=纯文生图，画出来必然漂移。",
                                    properties: {
                                        type: { enum: ["connect_nodes"] },
                                        fromNodeId: { type: "string", description: "参考来源节点 id（如前一步生成完的产物图片节点）" },
                                        toNodeId: { type: "string", description: "目标生成节点 id" },
                                    },
                                    required: ["type", "fromNodeId", "toNodeId"],
                                },
                                {
                                    type: "object",
                                    properties: {
                                        type: { enum: ["select_nodes"] },
                                        ids: { type: "array", items: { type: "string" } },
                                    },
                                    required: ["type", "ids"],
                                },
                                {
                                    type: "object",
                                    description: "编组：将多个节点框进一个带标题的新分组节点（Group），用于归类系列产出或参考区。",
                                    properties: {
                                        type: { enum: ["group_nodes"] },
                                        id: { type: "string" },
                                        nodeIds: { type: "array", items: { type: "string" }, description: "要编组的节点 id 列表" },
                                        title: { type: "string", description: "分组标题（如「方向一 · 极简海报」）" },
                                    },
                                    required: ["type", "nodeIds"],
                                },
                                {
                                    type: "object",
                                    description: "自动排版整理：将指定节点（缺省则整理全部顶层节点）按干净网格对齐排列。",
                                    properties: {
                                        type: { enum: ["align_nodes"] },
                                        nodeIds: { type: "array", items: { type: "string" }, description: "可选；要整理的节点 id，缺省整理全部顶层节点" },
                                        columns: { type: "number", description: "每行列数（默认 4，范围 1-8）" },
                                        gap: { type: "number", description: "间距像素（默认 40）" },
                                    },
                                    required: ["type"],
                                },
                                {
                                    type: "object",
                                    properties: {
                                        type: { enum: ["run_generation"] },
                                        nodeId: { type: "string", description: "目标节点 id：必须是画布已有节点，或本批次 add_node 显式给出的 id" },
                                        mode: { type: "string", enum: ["text", "image", "video", "audio"] },
                                        prompt: { type: "string" },
                                    },
                                    required: ["type", "nodeId"],
                                },
                            ],
                        },
                    },
                },
                required: ["ops"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "get_canvas_node_details",
            description: "查看指定节点的完整信息（提示词全文、生成参数、内容、图片元数据）。快照里只有摘要，需要节点详情时调用。",
            parameters: {
                type: "object",
                properties: { nodeId: { type: "string", description: "目标节点 id（从快照获取）" } },
                required: ["nodeId"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "get_nodes",
            description: "批量查看多个节点的完整信息（提示词全文、生成参数、内容、图片元数据）。快照被截断或需要比较多个节点时用这个，比逐个 get_canvas_node_details 高效。",
            parameters: {
                type: "object",
                properties: {
                    ids: { type: "array", items: { type: "string" }, description: "节点 id 列表（从快照获取），一次最多 20 个" },
                },
                required: ["ids"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "read_canvas_image",
            description: "读取画布上的图片内容（作为多模态输入注入下一条消息），用于看图分析：描述图片、对比图片、依据图片改提示词等。每次调用读一张。",
            parameters: {
                type: "object",
                properties: { nodeId: { type: "string", description: "图片节点 id（从快照获取）" } },
                required: ["nodeId"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "get_artifact",
            description: "读取被截断的工具结果完整内容（工具结果超长时返回 artifactId）。支持 offset/length 分段读取，避免一次拉取过大。",
            parameters: {
                type: "object",
                properties: {
                    artifactId: { type: "string", description: "工具结果里返回的 artifactId" },
                    offset: { type: "number", description: "起始字符位置（默认 0）" },
                    length: { type: "number", description: "读取字符数（默认 8000）" },
                },
                required: ["artifactId"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "save_project_memory",
            description: "保存本画布项目的长期记忆（品牌色、风格偏好、角色设定、用户约定等），会覆盖原有记忆并在之后每次对话自动生效。用户说「记住…」「以后都…」时调用。",
            parameters: {
                type: "object",
                properties: {
                    content: { type: "string", description: "记忆内容，markdown 要点列表，最多 4000 字；传空字符串清除记忆" },
                },
                required: ["content"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "save_skill_pack",
            description: "把本次对话中验证有效的创作流程/方法沉淀为可复用技能包（之后可经 /技能名 或 load_skill 调用）。用户说「把这个流程存成技能」「以后都按这个方法做」时调用。",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string", description: "技能包名称，简短明确（如：电商主图流程），最多 40 字；不得与已有技能（含内置技能）重名，重名会被拒绝、不会覆盖" },
                    content: { type: "string", description: "技能内容，markdown：流程步骤 + 质量检查点 + 常见错误纠正，最多 8000 字（超出会被拒绝、不截断）；不能为空，本工具不用于删除技能" },
                },
                required: ["name", "content"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "list_skills",
            description: "列出可用的技能包（可复用的流程知识，如绘制流程、排版规范）。回答创作类任务前可先看看有哪些技能。",
            parameters: { type: "object", properties: {}, required: [] },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "load_skill",
            description: "读取一个技能包的完整内容（流程步骤、规范要求），加载后按其中步骤执行。",
            parameters: {
                type: "object",
                properties: { name: { type: "string", description: "技能名（从 list_skills 获取）" } },
                required: ["name"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "fetch_skill_from_url",
            description: "抓取一个网页的文本内容（用于从 GitHub 开源技能仓库/文档学习并沉淀为技能包）。GitHub 链接自动转 raw 地址；其他站点若不允许浏览器跨域抓取会明确报错。抓取后：提炼有效流程 → 调 save_skill_pack 保存（需用户确认）。",
            parameters: {
                type: "object",
                properties: {
                    url: { type: "string", description: "目标网页 URL（GitHub 仓库/blob 链接会自动转 raw）" },
                },
                required: ["url"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "propose_generation_plan",
            description: "向用户提交 2-3 个创作方向方案供其选择（用户要求「几种风格/几个方向/先出方案/对比一下」等时必须先调用本工具，用户选定后才可提交生成）。每个方案给一个方向标签和一段完整可直接执行的生图或生视频提示词；若是视频创作务必传 mediaType: \"video\"。",
            parameters: {
                type: "object",
                properties: {
                    mediaType: {
                        type: "string",
                        enum: ["image", "video"],
                        description: "生成类型：生视频方案传 video，生图方案传 image（默认 image）",
                    },
                    options: {
                        type: "array",
                        description: "2-3 个候选方向",
                        items: {
                            type: "object",
                            properties: {
                                label: { type: "string", description: "方向短标签，如「方案A · 暮色蓝调」" },
                                prompt: { type: "string", description: "该方向的完整生图/生视频提示词，选中后将直接用它生成" },
                            },
                            required: ["label", "prompt"],
                        },
                    },
                    note: { type: "string", description: "可选：一句话说明各方向差异或推荐" },
                },
                required: ["options"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "get_generation_status",
            description: "汇总画布中带生成状态的节点（生成中/成功/失败与产物链接）。",
            parameters: { type: "object", properties: {}, required: [] },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "undo_ops",
            description: "撤销最近一次 apply_ops 造成的画布变更。",
            parameters: { type: "object", properties: {}, required: [] },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "get_node_tools",
            description: "列出节点注册的函数（生成节点的 set_prompt/set_config/generate/get_status 等）。想按函数名操作某个节点前，先发现它支持什么。",
            parameters: {
                type: "object",
                properties: { nodeId: { type: "string", description: "可选；给出则只列该节点的函数，缺省给全画布目录" } },
                required: [],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "call_node_tool",
            description: "调用节点注册的函数：set_prompt 写提示词、set_config 调参数、generate 触发生成（等待完成并返回产物）、get_status 查状态。修改与生成会走确认。",
            parameters: {
                type: "object",
                properties: {
                    nodeId: { type: "string", description: "目标节点 id" },
                    name: { type: "string", description: "函数名（先经 get_node_tools 发现）" },
                    args: { type: "object", description: "函数参数（如 {prompt} / {size,quality}），get_status 无参" },
                },
                required: ["nodeId", "name"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "search_prompts",
            description: "搜索提示词库里的现成优秀提示词灵感，支持按关键词、分类或标签过滤。",
            parameters: {
                type: "object",
                properties: {
                    keyword: { type: "string", description: "搜索关键词" },
                    category: { type: "string", description: "可选分类" },
                    tags: { type: "array", items: { type: "string" }, description: "可选标签" },
                    pageSize: { type: "number", description: "返回条数（默认 10，最大 20）" },
                },
                required: [],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "list_my_assets",
            description: "查看用户的「我的素材库」（图片、文本、视频素材），支持按类型与关键词过滤。找到素材 id 后可用 add_asset_to_canvas 放到当前画布。",
            parameters: {
                type: "object",
                properties: {
                    kind: { type: "string", enum: ["all", "image", "text", "video"], description: "素材类型，默认 all" },
                    keyword: { type: "string", description: "可选标题/标签/备注关键词" },
                    pageSize: { type: "number", description: "返回条数（默认 15，最大 30）" },
                },
                required: [],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "add_asset_to_canvas",
            description: "把「我的素材库」里的一个或多个素材（图片/文本）添加到当前画布并选中，返回新建的 nodeId 供后续连线或改图。",
            parameters: {
                type: "object",
                properties: {
                    assetIds: { type: "array", items: { type: "string" }, description: "素材 id 列表（来自 list_my_assets）" },
                },
                required: ["assetIds"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "save_node_to_assets",
            description: "将画布上指定的一个或多个图片/文本节点一键收藏存入「我的素材库」。",
            parameters: {
                type: "object",
                properties: {
                    nodeIds: { type: "array", items: { type: "string" }, description: "要收藏的画布节点 id 列表" },
                    tags: { type: "array", items: { type: "string" }, description: "可选标签列表" },
                    note: { type: "string", description: "可选备注说明" },
                },
                required: ["nodeIds"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "remove_background",
            description: "对画布上一个或多个已有图片节点执行 AI 一键抠图（去背景，输出透明 PNG），自动将抠图产物作为新节点放到原图右侧并连线。",
            parameters: {
                type: "object",
                properties: {
                    nodeIds: { type: "array", items: { type: "string" }, description: "需要抠图的画布图片节点 id 列表（一次最多 6 张）" },
                    model: { type: "string", enum: ["lucida", "feynobg", "rmbg2"], description: "抠图模型，默认 lucida（综合最优）" },
                },
                required: ["nodeIds"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "upscale_image",
            description: "对画布上一个或多个已有图片节点执行高清超分放大，自动将高清产物作为新节点放到原图右侧并连线。",
            parameters: {
                type: "object",
                properties: {
                    nodeIds: { type: "array", items: { type: "string" }, description: "需要高清放大的画布图片节点 id 列表（一次最多 4 张）" },
                    targetLongEdge: { type: "number", description: "目标长边像素（默认 4096，即 4K；2K 传 2048）" },
                    model: { type: "string", enum: ["x4plus", "anime", "hat-sharper", "hat", "adcsr", "osediff", "sr-v3"], description: "超分模型，默认 x4plus（快速稳妥），含文字/海报推荐 adcsr 或 hat" },
                },
                required: ["nodeIds"],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "split_image_grid",
            description: "把画布上的多宫格图片（如 2x2 四宫格、3x3 九宫格）均等切分成多个独立图片节点并整齐排布在原图右侧。",
            parameters: {
                type: "object",
                properties: {
                    nodeId: { type: "string", description: "待切图的画布图片节点 id" },
                    rows: { type: "number", description: "行数（1-4，默认 2）" },
                    columns: { type: "number", description: "列数（1-4，默认 2）" },
                },
                required: ["nodeId"],
            },
        },
    },
];

export type WebAgentToolName = (typeof WEB_AGENT_TOOLS)[number]["function"]["name"];
export type WebAgentToolCall = { id: string; name: string; arguments: string };
/** images：多模态图片（dataUrl），由运行时注入下一条 user 消息供视觉模型分析；不进 tool 结果 JSON。 */
export type WebToolExecution = { result: unknown; attachments?: AgentMessageAttachment[]; images?: string[]; imageMeta?: WebToolImageMeta[] };

/**
 * 工具契约（借鉴 ZCode「工具副作用契约」约定）：每个工具声明只读性、破坏性、副作用范围、
 * 超时与结果上限，供运行时做统一门控分级 / 超时保护 / 结果截断，不随 schema 发给模型。
 * - requiresConfirmation：手动确认模式下是否弹确认卡片（恢复性操作 undo_ops 不弹，行为与历史一致）
 * - timeoutMs 仅约束只读工具：写工具等待用户确认不能被超时误杀，且内部自带轮询上限
 */
export type WebAgentToolContract = {
    readOnly: boolean;
    destructive: boolean;
    sideEffect: "none" | "canvas" | "generation" | "memory";
    requiresConfirmation: boolean;
    timeoutMs: number;
    maxResultChars: number;
};

export const WEB_AGENT_TOOL_CONTRACTS: Record<WebAgentToolName, WebAgentToolContract> = {
    get_canvas_snapshot: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 15_000, maxResultChars: 4096 },
    apply_ops: { readOnly: false, destructive: false, sideEffect: "generation", requiresConfirmation: true, timeoutMs: 300_000, maxResultChars: 4096 },
    get_canvas_node_details: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 15_000, maxResultChars: 4096 },
    get_nodes: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 15_000, maxResultChars: 8192 },
    get_artifact: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 10_000, maxResultChars: 16_000 },
    save_project_memory: { readOnly: false, destructive: false, sideEffect: "memory", requiresConfirmation: true, timeoutMs: 10_000, maxResultChars: 1024 },
    list_skills: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 10_000, maxResultChars: 2048 },
    save_skill_pack: { readOnly: false, destructive: false, sideEffect: "memory", requiresConfirmation: true, timeoutMs: 10_000, maxResultChars: 1024 },
    fetch_skill_from_url: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 30_000, maxResultChars: 16_000 },
    // load_skill 上限 16384：包文产品口径 8000 字 + JSON 转义膨胀 ~3%，8192 会把整包打成 artifact（模型只剩 600 字 preview，正砸在停顿点上）。2026-10-14 Chief 拍板提上限。
    load_skill: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 10_000, maxResultChars: 16_384 },
    read_canvas_image: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 30_000, maxResultChars: 1024 },
    propose_generation_plan: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 60_000, maxResultChars: 2048 },
    get_generation_status: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 15_000, maxResultChars: 2048 },
    undo_ops: { readOnly: false, destructive: false, sideEffect: "canvas", requiresConfirmation: false, timeoutMs: 15_000, maxResultChars: 1024 },
    get_node_tools: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 15_000, maxResultChars: 8192 },
    // call_node_tool 的静态契约取最严形态（sideEffect=generation + 需确认）：generate 走生成确认组；
    // set_prompt/set_config/get_status 在执行器内部各自精化（get_status 实际只读不弹卡）。
    // 超时不包（与 apply_ops 同理：等待确认 + 生成轮询不能被误杀）。
    call_node_tool: { readOnly: false, destructive: false, sideEffect: "generation", requiresConfirmation: true, timeoutMs: 300_000, maxResultChars: 4096 },
    search_prompts: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 20_000, maxResultChars: 6144 },
    list_my_assets: { readOnly: true, destructive: false, sideEffect: "none", requiresConfirmation: false, timeoutMs: 15_000, maxResultChars: 6144 },
    add_asset_to_canvas: { readOnly: false, destructive: false, sideEffect: "canvas", requiresConfirmation: true, timeoutMs: 30_000, maxResultChars: 2048 },
    save_node_to_assets: { readOnly: false, destructive: false, sideEffect: "memory", requiresConfirmation: true, timeoutMs: 60_000, maxResultChars: 2048 },
    remove_background: { readOnly: false, destructive: false, sideEffect: "generation", requiresConfirmation: true, timeoutMs: 300_000, maxResultChars: 4096 },
    upscale_image: { readOnly: false, destructive: false, sideEffect: "generation", requiresConfirmation: true, timeoutMs: 600_000, maxResultChars: 4096 },
    split_image_grid: { readOnly: false, destructive: false, sideEffect: "canvas", requiresConfirmation: true, timeoutMs: 60_000, maxResultChars: 4096 },
};

export function webAgentToolContract(name: string): WebAgentToolContract | undefined {
    return (WEB_AGENT_TOOL_CONTRACTS as Record<string, WebAgentToolContract | undefined>)[name];
}

const TOOL_RESULT_MAX_CHARS = 2048;
/**
 * tool 结果 artifact 存储（借鉴 ZCode「大结果不回灌上下文」约定）：
 * 超过契约上限的工具结果不整体塞进对话，只回填「摘要 + artifactId」，
 * 模型需要完整内容时经 get_artifact 按需取回。容量封顶，最旧淘汰。
 */
const ARTIFACT_MAX_ITEMS = 20;
const ARTIFACT_MAX_TOTAL_CHARS = 2_000_000;
const artifacts = new Map<string, string>();

export function putArtifact(content: string): string {
    const id = `art-${nanoid(10)}`;
    artifacts.set(id, content);
    while (artifacts.size > ARTIFACT_MAX_ITEMS || [...artifacts.values()].reduce((sum, item) => sum + item.length, 0) > ARTIFACT_MAX_TOTAL_CHARS) {
        const oldest = artifacts.keys().next().value as string | undefined;
        if (!oldest) break;
        artifacts.delete(oldest);
    }
    return id;
}
const GENERATION_POLL_INTERVAL_MS = 1500;
/**
 * 等生成落定的上限。**与服务端任务表的看门狗同一条线**（`server/generationJobs.js` 的
 * `GENERATION_JOB_MAX_MS`，13 分钟）：那边一到就把任务判死，这边再等也等不到东西。
 *
 * 为什么从 180 秒提上来：任务化之后一轮里的 N 张是**各自独立的后台任务**，而按既定选择
 * 服务端不设并发闸，渠道内部排队的长短只能体现在总耗时上（历史上单张最长实测 201 秒，
 * 批量 + q=high 更容易顶到）。180 秒会让 agent 在图其实还在跑时就回「未完成」。
 */
const GENERATION_POLL_TIMEOUT_MS = 780_000;
const SNAPSHOT_NODE_LIMIT = 80;
/**
 * 快照里标注「最近生成的产物节点」的条数（错图延展修复 ①，2026-10-15）。
 *
 * 背景：重画/迭代时模型需要知道「上一轮那张新图是哪个节点」，但快照原本没有任何时序信息，
 * 模型只能凭 title/prompt 猜，猜到画布上的旧图就把旧图当参考继续改（用户实测的错图延展）。
 * 这里给模型一条可靠的「最近产物」清单，作为判定「原节点」的唯一权威来源。
 */
const LATEST_GENERATED_LIMIT = 3;

function canvasContext() {
    const context = useAgentStore.getState().canvasContext;
    if (!context) throw new Error(i18n.t("agent.web.canvasRequired"));
    return context;
}

/** 是否需要确认门控：按工具契约判定（手动确认模式下弹卡片）。 */
export function isWebCanvasWriteTool(name: string) {
    return webAgentToolContract(name)?.requiresConfirmation ?? false;
}

/**
 * 方案确认制的闸门判据（方案一）：本次工具调用是否属于「用户已要求先出方案、但方案还没被选中」
 * 的违规生图。两处闸门共用（executeWebAgentTool 入口拦独立生图工具 + apply_ops 分支拦 run_generation）。
 * acceptedProposal 为空 = 方案未定；proposalPending = 方案已提交还在等用户选。
 */
export function needsProposalGate(name: string, input: Record<string, unknown> | undefined): boolean {
    const state = useAgentStore.getState();
    if (state.acceptedProposal) return false; // 用户已选定方案，放行
    if (!state.agentProposal) return false; // 没有方案在途——闸门不追历史请求（收窄在 panel 层做）
    const isStandaloneGeneration = name === "run_generation";
    const hasGenerationOp =
        name === "apply_ops" &&
        Array.isArray(input?.ops) &&
        (input.ops as unknown[]).some((op) => op && typeof op === "object" && (op as { type?: unknown }).type === "run_generation");
    return isStandaloneGeneration || hasGenerationOp;
}

/**
 * ⑤ 权限门控的分组依据：本次调用是否含删除类 op（delete_node / delete_connections）。
 * automatic 档下非破坏性写入自动执行，删除类仍要确认一次；request 档全部按组弹卡。
 */
export function isDestructiveWebToolCall(name: string, input: Record<string, unknown> | undefined) {
    if (name !== "apply_ops") return false;
    const ops = Array.isArray(input?.ops) ? (input.ops as unknown[]) : [];
    return ops.some((op) => {
        const type = op && typeof op === "object" ? (op as { type?: unknown }).type : undefined;
        return type === "delete_node" || type === "delete_connections";
    });
}

/**
 * 付费视频生成判据（2026-12-23 用户拍板）：automatic 权限档下非破坏性画布写入一律自动放行，
 * 但视频生成又慢又贵（几分钟 + 视频积分），即使 explicit 也要单独弹一次确认卡。
 * 两条生成路径都算：apply_ops 的 run_generation（mode === video，或目标节点本身是 video），
 * 以及 call_node_tool 的 generate 打到 video 节点。
 * nodeTypeOf 可注入（单测用），缺省读当前画布快照。
 */
export function isVideoGenerationWebToolCall(name: string, input: Record<string, unknown> | undefined, nodeTypeOf?: (nodeId: string) => string | undefined): boolean {
    const lookup = nodeTypeOf ?? ((nodeId: string) => useAgentStore.getState().canvasContext?.snapshot.nodes.find((node) => node.id === nodeId)?.type);
    if (name === "apply_ops") {
        const ops = Array.isArray(input?.ops) ? (input.ops as Array<Record<string, unknown>>) : [];
        const videoIds = new Set<string>();
        for (const op of ops) {
            if (op && op.type === "add_node" && op.nodeType === "video" && typeof op.id === "string") videoIds.add(op.id);
        }
        return ops.some((op) => {
            if (!op || op.type !== "run_generation") return false;
            const nodeId = String(op.nodeId || "");
            return op.mode === "video" || videoIds.has(nodeId) || lookup(nodeId) === "video";
        });
    }
    if (name === "call_node_tool") {
        if (String(input?.name || "") !== "generate") return false;
        return lookup(String(input?.nodeId || "")) === "video";
    }
    return false;
}

function serializeSnapshot(snapshot: CanvasAgentSnapshot) {
    // ① 最近生成的媒体产物节点（降序，涵盖图/视频/音频）：重画/迭代时判定「刚才那张/那段」的权威列表。
    const latestGeneratedNodeIds = snapshot.nodes
        .filter(
            (node) =>
                (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio) &&
                Boolean(node.metadata?.content) &&
                Boolean(node.metadata?.generationStartedAt),
        )
        .sort((a, b) => Number(b.metadata?.generationStartedAt || 0) - Number(a.metadata?.generationStartedAt || 0))
        .slice(0, LATEST_GENERATED_LIMIT)
        .map((node) => node.id);
    // 截断方向：选中节点优先保底（防大画布截断把用户当前选中的老节点裁掉）+ 时间倒序挑出保留集合。
    const selectedSet = new Set(snapshot.selectedNodeIds);
    const ranked = snapshot.nodes
        .map((node, index) => ({ node, index }))
        .sort((a, b) => {
            const aSel = selectedSet.has(a.node.id) ? 1 : 0;
            const bSel = selectedSet.has(b.node.id) ? 1 : 0;
            if (bSel !== aSel) return bSel - aSel;
            const aTime = Number(a.node.metadata?.generationStartedAt || Date.parse(String(a.node.metadata?.createdAt || "")) || 0);
            const bTime = Number(b.node.metadata?.generationStartedAt || Date.parse(String(b.node.metadata?.createdAt || "")) || 0);
            if (bTime !== aTime) return bTime - aTime;
            return a.index - b.index;
        });
    const keepIds = new Set(ranked.slice(0, SNAPSHOT_NODE_LIMIT).map((item) => item.node.id));
    // Phase B 空间语境标注：让模型直接听懂「左边那张」「我选中的」「刚才那两张」「分镜组里的」。
    const spatialHints = computeSpatialHints(snapshot.nodes, snapshot.selectedNodeIds, latestGeneratedNodeIds);
    const nodes = snapshot.nodes
        .filter((node) => keepIds.has(node.id))
        .map((node) => {
            const spatial = spatialHints.get(node.id);
            return {
                id: node.id,
                type: node.type,
                title: node.title,
                position: node.position,
                width: node.width,
                height: node.height,
                status: node.metadata?.status,
                prompt: node.metadata?.prompt ? String(node.metadata.prompt).slice(0, 80) : undefined,
                hasContent: Boolean(node.metadata?.content),
                ...(spatial?.isSelected ? { isSelected: true } : {}),
                ...(spatial?.isRecent ? { isRecent: true } : {}),
                ...(spatial?.groupTitle ? { groupTitle: spatial.groupTitle } : {}),
                ...(spatial?.positionHint ? { positionHint: spatial.positionHint } : {}),
                // ① 时序锚点：让模型能判断谁才是最新产物（事故根因：没有时序 → 凭 title 猜节点）。
                createdAt: node.metadata?.createdAt,
                generationStartedAt: node.metadata?.generationStartedAt ?? undefined,
            };
        });
    // 类型/状态分布概要：大画布快照被截断时，模型仍能从统计里把握整体构成（卡2 分级加载）。
    const byType: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    for (const node of snapshot.nodes) {
        byType[node.type] = (byType[node.type] || 0) + 1;
        const status = node.metadata?.status;
        if (status) byStatus[status] = (byStatus[status] || 0) + 1;
    }
    return {
        projectId: snapshot.projectId,
        title: snapshot.title,
        nodeCount: snapshot.nodes.length,
        stats: { byType, byStatus },
        nodesTruncated: snapshot.nodes.length > SNAPSHOT_NODE_LIMIT || undefined,
        nodes,
        // 连线带 id：delete_connections 按 id 删除时需要（快照是 id 的唯一来源）。
        connections: snapshot.connections.map((connection) => ({ id: connection.id, from: connection.fromNodeId, to: connection.toNodeId })),
        selectedNodeIds: snapshot.selectedNodeIds,
        // ① 最近 N 个生成产物（新的在前）：模型判定「上一轮那张新图」的权威依据，
        //    与每个节点的 createdAt/generationStartedAt 一起补上快照原本缺失的时序信息。
        latestGeneratedNodeIds: latestGeneratedNodeIds.length ? latestGeneratedNodeIds : undefined,
    };
}

function imageStillLoading(node: CanvasNodeData) {
    return node.metadata?.status === "loading";
}

/** 节点完整详情：快照只有摘要（prompt 截 80 字），本函数返回给模型深入分析用的全量信息。 */
function serializeNodeDetails(node: CanvasNodeData) {
    return {
        id: node.id,
        type: node.type,
        title: node.title,
        position: node.position,
        width: node.width,
        height: node.height,
        status: node.metadata?.status,
        prompt: node.metadata?.prompt,
        content: node.metadata?.content,
        generationMode: node.metadata?.generationMode,
        model: node.metadata?.model,
        size: node.metadata?.size,
        count: node.metadata?.count,
        quality: node.metadata?.quality,
        error: node.metadata?.status === "error" ? node.metadata?.errorDetails : undefined,
        image: node.type === CanvasNodeType.Image && node.metadata?.content ? { url: node.metadata.content, width: node.metadata?.naturalWidth, height: node.metadata?.naturalHeight } : undefined,
    };
}

function collectGeneratedImages(snapshot: CanvasAgentSnapshot, nodeIds: string[]) {
    const attachments: AgentMessageAttachment[] = [];
    type ProducedImage = { url?: string; status?: CanvasNodeStatus; width?: number; height?: number; error?: string };
    const produced: Array<{ nodeId: string; title: string; images: ProducedImage[]; error?: string; diagnosis?: ErrorDiagnosis; note?: string }> = [];
    for (const nodeId of nodeIds) {
        const node = snapshot.nodes.find((item) => item.id === nodeId);
        if (!node) continue;
        const isImage = node.type === CanvasNodeType.Image;
        const isVideo = node.type === CanvasNodeType.Video;
        const isMedia = isImage || isVideo || node.type === CanvasNodeType.Audio;
        const hasMedia = isMedia && Boolean(node.metadata?.content);
        const status = node.metadata?.status;
        const errorText = status === "error" && node.metadata?.errorDetails ? String(node.metadata.errorDetails) : undefined;
        const diagnosis = errorText ? diagnoseGenerationError(errorText) : undefined;
        if (!hasMedia && status !== "loading") {
            // 失败/未起跑的批次节点也必须回执：这个列表是模型判断「几张成了、几张没成」的唯一依据，
            // 静默跳过它就会以为全批成功（2026-10-29 实测：6 分镜批里 1 个上游 400 + 1 个漏发
            // run_generation，回执只有 4 条，模型毫无感知）。
            if (node.metadata?.prompt || status === "error") {
                produced.push({
                    nodeId,
                    title: node.title,
                    images: [],
                    ...(errorText ? { error: errorText } : {}),
                    ...(diagnosis ? { diagnosis } : {}),
                    ...(status === "error" ? {} : { note: "未触发生成（节点仍是 idle）。若用户意图是生成，须立即对该节点补发 run_generation" }),
                });
            }
            continue;
        }
        produced.push({
            nodeId,
            title: node.title,
            images: hasMedia
                ? [
                      {
                          url: node.metadata?.content || undefined,
                          status,
                          width: node.metadata?.naturalWidth,
                          height: node.metadata?.naturalHeight,
                          error: errorText,
                      },
                  ]
                : [],
            ...(diagnosis ? { diagnosis } : {}),
        });
        if ((isImage || isVideo) && hasMedia && status === "success" && node.metadata?.content) {
            attachments.push({
                id: node.id,
                name: `${node.title || i18n.t(isVideo ? "assets.kinds.video" : "agent.web.generatedImage")}`,
                url: node.metadata.content,
                type: node.metadata?.mimeType || (isVideo ? "video/mp4" : "image/png"),
                width: node.metadata?.naturalWidth,
                height: node.metadata?.naturalHeight,
            });
        }
    }
    return { attachments, produced };
}

async function waitGenerationsSettled(
    targetNodeIds: string[],
    newNodeIds: string[],
    signal?: AbortSignal,
    extra?: { beforeIds?: ReadonlySet<string>; existingMediaTargetIds?: ReadonlySet<string>; spawnGraceMs?: number },
) {
    const watchIds = [...new Set([...targetNodeIds, ...newNodeIds])].filter(Boolean);
    if (!watchIds.length) return { settled: true };
    const startedAt = Date.now();
    const deadline = startedAt + GENERATION_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (signal?.aborted) return { settled: false };
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
            }, GENERATION_POLL_INTERVAL_MS);
            const onAbort = () => {
                clearTimeout(timer);
                resolve();
            };
            signal?.addEventListener("abort", onAbort, { once: true });
        });
        if (signal?.aborted) return { settled: false };
        const snapshot = useAgentStore.getState().canvasContext?.snapshot;
        if (!snapshot) return { settled: false };
        const keepWaiting = shouldKeepWaitingForGenerations({
            snapshotNodes: snapshot.nodes.map((node) => ({ id: node.id, type: node.type, status: node.metadata?.status })),
            watchIds,
            beforeIds: extra?.beforeIds,
            existingMediaTargetIds: extra?.existingMediaTargetIds,
            elapsedMs: Date.now() - startedAt,
            spawnGraceMs: extra?.spawnGraceMs,
        });
        if (!keepWaiting) return { settled: true };
    }
    return { settled: false };
}

/** 执行一个画布模型工具调用；写操作经 confirm 回调走既有确认门控，拒绝以 {rejected:true} 回填。 */
export async function executeWebAgentTool(call: WebAgentToolCall, options: { confirm: (name: string, input: Record<string, unknown>) => Promise<boolean>; onAfterConfirm?: () => void; generationHints?: { size?: string; resolution?: string; quality?: string }; proposalExecuting?: boolean; memorySource?: import("@/lib/agent/agent-memory").ProjectMemorySource; signal?: AbortSignal }): Promise<WebToolExecution> {
    // 方案执行轮硬闸门：用户已点选方案并触发「直接生成」，本轮禁止再调 propose_generation_plan，
    // 杜绝弱模型忽视 prompt 指令导致反复弹新方案卡、白烧对话积分。
    if (options.proposalExecuting && call.name === "propose_generation_plan") {
        return {
            result: {
                blocked: "proposal_already_selected",
                error: "用户已选定方案并点击了「直接生成」，本轮禁止再次提交新方案。",
                hint: "请立即调用 apply_ops（add_node + run_generation）按用户选定的提示词执行生成。",
            },
        };
    }
    // 方案确认制闸门（第一路，入口）：用户要求先出方案且方案未选定前，独立生图工具调用直接拦下。
    if (needsProposalGate(call.name, undefined)) {
        return { result: { blocked: "proposal_required", error: i18n.t("agent.web.proposalGate.blocked"), hint: i18n.t("agent.web.proposalGate.hint") } };
    }
    const contract = webAgentToolContract(call.name);
    // 只读工具用契约超时兜底（避免模型轮询卡死整个 turn）；
    // 写工具不包裹——apply_ops 内含「等待用户确认 + 生成轮询上限 180s」，超时误杀会让副作用悬空。
    if (contract && contract.readOnly) {
        return Promise.race([
            executeWebAgentToolInner(call, options),
            new Promise<WebToolExecution>((_, reject) =>
                setTimeout(() => reject(new Error(i18n.t("agent.web.toolTimeout", { tool: call.name, timeout: Math.round(contract.timeoutMs / 1000) }))), contract.timeoutMs),
            ),
        ]);
    }
    return executeWebAgentToolInner(call, options);
}

async function executeWebAgentToolInner(call: WebAgentToolCall, options: { confirm: (name: string, input: Record<string, unknown>) => Promise<boolean>; onAfterConfirm?: () => void; generationHints?: { size?: string; resolution?: string; quality?: string }; proposalExecuting?: boolean; memorySource?: import("@/lib/agent/agent-memory").ProjectMemorySource; signal?: AbortSignal }): Promise<WebToolExecution> {
    let args: Record<string, unknown> = {};
    if (call.arguments) {
        try {
            args = JSON.parse(call.arguments) as Record<string, unknown>;
        } catch {
            throw new Error(i18n.t("agent.web.invalidToolArguments", { tool: call.name }));
        }
    }
    const emitFocusNodes = (nodeIds: string[]) => {
        const unique = [...new Set(nodeIds.filter(Boolean))];
        if (unique.length === 1) emitCanvasEvent("agent:focus-node", { nodeId: unique[0] });
        else if (unique.length > 1) emitCanvasEvent("agent:focus-bounds", { nodeIds: unique });
    };
    const emitHighlightNodes = (nodeIds: string[], kind: "read" | "write") => {
        const unique = [...new Set(nodeIds.filter(Boolean))];
        if (unique.length) emitCanvasEvent("agent:highlight-nodes", { nodeIds: unique, kind });
    };

    switch (call.name) {
        case "get_canvas_snapshot": {
            const context = canvasContext();
            return { result: serializeSnapshot(context.snapshot) };
        }
        case "get_canvas_node_details": {
            const context = canvasContext();
            const nodeId = String(args.nodeId || "");
            const node = context.snapshot.nodes.find((item) => item.id === nodeId);
            if (!node) return { result: { error: `node_not_found: ${nodeId}` } };
            return { result: serializeNodeDetails(node) };
        }
        case "get_nodes": {
            const context = canvasContext();
            const ids = (Array.isArray(args.ids) ? args.ids : []).map(String).filter(Boolean).slice(0, 20);
            if (!ids.length) return { result: { error: "ids_required" } };
            const found = ids.map((id) => context.snapshot.nodes.find((item) => item.id === id)).filter((node): node is CanvasNodeData => Boolean(node));
            return {
                result: {
                    found: found.map(serializeNodeDetails),
                    missing: ids.filter((id) => !found.some((node) => node.id === id)),
                },
            };
        }
        case "read_canvas_image": {
            const context = canvasContext();
            const nodeId = String(args.nodeId || "");
            const node = context.snapshot.nodes.find((item) => item.id === nodeId);
            if (!node) return { result: { error: `node_not_found: ${nodeId}` } };
            emitHighlightNodes([nodeId], "read");
            const storageKey = node.metadata?.storageKey;
            const dataUrl = await imageToDataUrl({ storageKey, dataUrl: node.metadata?.content || undefined });
            if (!dataUrl || !dataUrl.startsWith("data:image/")) {
                return { result: { error: `image_read_failed: ${nodeId}`, nodeId, title: node.title } };
            }
            return {
                result: { ok: true, nodeId, title: node.title, width: node.metadata?.naturalWidth, height: node.metadata?.naturalHeight, note: "图片已作为多模态输入附在下一条消息中" },
                images: [dataUrl],
                imageMeta: [{ nodeId, title: node.title || undefined, label: formatCanvasImageInjectionLabel(nodeId, node.title) }],
            };
        }
        case "apply_ops": {
            const rawOps = Array.isArray(args.ops) ? (args.ops as CanvasAgentOp[]) : [];
            // 生图一律走「生成卡片」节点：config 是生图工作台节点，会跳转 /image 并改写工作台配置。
            // 这里做一次规范化兜底，避免旧模型/降级协议仍提交 config 节点。
            const config = useConfigStore.getState().config;
            const ops = rawOps.map((op) => {
                if (op.type !== "add_node") return op;
                const metadata = { ...((op.metadata || {}) as Record<string, unknown>) };
                // 生图一律走「生成卡片」节点：config 是生图工作台节点，会跳转 /image 并改写工作台配置。
                // 这里做一次规范化兜底，避免旧模型/降级协议仍提交 config 节点。
                const isWorkbenchNode = op.nodeType === "config" || typeof metadata.composerContent === "string";
                // image+prompt 的生成源节点同样需要参数兜底：否则 count 会落到画布全局默认值，
                // 与模式一（显式 1 张）可能不一致——模型会如实汇报「N 张」，与用户「生成一张」的意图偏差。
                const isImageGenSource = op.nodeType === "image" && (metadata.prompt !== undefined || metadata.generationMode !== undefined);
                // 生视频 / 空图片节点兜底：Agent 对话框选过的模型优先于 LLM 自拟值，也优先于配置页默认。
                // 2026-12-23 两处修正：
                // ① 判据不能挂在 `metadata.prompt !== undefined` 上——现场路径是「先 add_node 建空节点，
                //   再 set_prompt / set_config / generate」，建节点时没有 prompt，面板选择整个被绕过，
                //   LLM 自拟的假模型名（minimax-hailuo-03）反而生效、连报「视频任务不存在或已过期」。
                // ② 旧代码 `return op` 把上面写进 metadata 的覆盖全丢了（metadata 只是浅拷贝），
                //   等于这段兜底从来没生效过；必须把 metadata 一起返回。
                if (!isWorkbenchNode && !isImageGenSource) {
                    const isVideoNode = op.nodeType === "video";
                    const isImageNode = op.nodeType === "image";
                    const mediaOverride = isVideoNode ? useAgentStore.getState().agentVideoModel : isImageNode ? useAgentStore.getState().agentImageModel : "";
                    // 同生图：面板显式选过 → 面板值覆盖 LLM 自拟 model 并落 modelExplicit
                    // （管线 buildGenerationConfig canvas-generation-helpers.ts:135 只认 explicit，
                    // 否则按系统默认重新解析）；没选过 → 只在缺失时补默认，不落 modelExplicit
                    // （保住「改系统默认能覆盖老节点」的语义）。
                    if (isVideoNode || isImageNode) {
                        if (mediaOverride) {
                            metadata.model = mediaOverride;
                            metadata.modelExplicit = true;
                        } else if (metadata.model === undefined) {
                            metadata.model = isVideoNode ? config.videoModel : config.imageModel;
                        }
                    }
                    // 确认卡里临时切换的视频模型（仅本次生效，不改动全局 agentVideoModel）：优先级高于面板默认并清理临时字段。
                    const confirmModelOverride = isVideoNode && typeof metadata._agentVideoModelOverride === "string" ? metadata._agentVideoModelOverride.trim() : "";
                    if (confirmModelOverride) {
                        delete metadata._agentVideoModelOverride;
                        metadata.model = confirmModelOverride;
                        metadata.modelExplicit = true;
                    }
                    if (isVideoNode && metadata.count === undefined) metadata.count = config.count || "1";
                    if (isVideoNode && typeof metadata.composerContent === "string" && metadata.prompt === undefined) {
                        metadata.prompt = metadata.composerContent;
                        delete metadata.composerContent;
                    }
                    return { ...op, metadata } as CanvasAgentOp;
                }
                if (typeof metadata.composerContent === "string" && metadata.prompt === undefined) metadata.prompt = metadata.composerContent;
                delete metadata.composerContent;
                // 与模式一（桥接 runGenerationTurn）保持一致的生成参数：
                // 缺 model/size/count/quality 时画布会额外派生产物节点（出现"空源节点 + 产物节点"两个节点）
                // 2026-10-15 用户实测补充（系统默认 sunburst、面板选 flare、agent 仍出 sunburst）：
                // 只写 metadata.model 不够——生成管线 buildGenerationConfig
                // （canvas-generation-helpers.ts:135）只在 `modelExplicit === true` 时才采信节点模型，
                // 否则丢弃 metadata.model、按偏好设置里的系统默认重新解析一遍。
                // 2026-10-15 复核再补（审查员探针复现）：面板选值必须覆盖 LLM 自拟 model——
                // 旧判据只在 model===undefined 时填面板值、却无条件落 modelExplicit，等于让管线
                // 采信 LLM 的自拟值、旁路面板选择；且 LLM 常把展示 label 当 id 写（kv-cyber-grid
                // 节点实证：全角括号 label 匹配不上任何渠道）。语义（用户原话「按照我在agent的
                // 对话框下的模型选择来生图」）：面板显式选过 → 面板值覆盖 LLM 值并落 modelExplicit；
                // 没选过 → 值原样保留、不落 modelExplicit（只是快照，改系统默认仍能覆盖）。
                const agentImageModel = useAgentStore.getState().agentImageModel;
                if (agentImageModel) {
                    metadata.model = agentImageModel;
                    metadata.modelExplicit = true;
                } else if (metadata.model === undefined) {
                    metadata.model = config.imageModel;
                }
                // ⑤ 上下文参数延续：size/quality/resolution 缺失时优先继承「画布上最近一次生成」的参数，
                //    而非直接跳全局默认——「直接生成/再来一张」这类确认语场景，用户预期延续上一张的 16:9、2K 档位，
                //    不该每轮都退回 1:1/auto。系列图一致性是设计工作流的自然预期。
                //    注意三个参数是独立维度：size=比例串、resolution=分辨率档（"2K"/"4K" 大写）、quality=画质（low/medium/high）。
                //    优先级：模型显式写入 > 用户消息硬解析（generationHints）> 继承最近生成节点 > 全局默认。
                const previousGenNode = (useAgentStore.getState().canvasContext?.snapshot.nodes || [])
                    .filter((node) => node.type === CanvasNodeType.Image && node.metadata?.generationStartedAt && node.metadata?.size)
                    .sort((a, b) => Number(b.metadata?.generationStartedAt || 0) - Number(a.metadata?.generationStartedAt || 0))[0];
                const hints = options.generationHints || {};
                if (metadata.size === undefined) metadata.size = hints.size || previousGenNode?.metadata?.size || config.size || "auto";
                if (metadata.quality === undefined) metadata.quality = hints.quality || previousGenNode?.metadata?.quality || config.quality || "auto";
                if (metadata.resolution === undefined) metadata.resolution = hints.resolution || previousGenNode?.metadata?.resolution || undefined;
                if (metadata.model === undefined && previousGenNode?.metadata?.model) metadata.model = previousGenNode.metadata.model;
                // 用户约定：指定了分辨率（2K/4K）但没提质量 → 质量默认高质量（高分辨率配高质量）
                if (metadata.resolution && metadata.quality === undefined) metadata.quality = "high";
                // 用户约定：说了高质量但没提分辨率 → 分辨率默认 2K（仅限 high，避免 auto/low 被误升 2K）
                if (metadata.quality === "high" && metadata.resolution === undefined) metadata.resolution = "2K";
                // K 大小写归一：2k/4k → "2K"/"4K"（渠道大小写敏感，小写会被静默回退）
                if (typeof metadata.resolution === "string" && metadata.resolution) metadata.resolution = metadata.resolution.trim().toUpperCase();
                if (metadata.count === undefined) metadata.count = config.count || "1";
                // 若当前生图模型配置了自定义 imageSpec，按规格收口参数，避免节点携带上游不支持的字段。
                const imageSpec = findCustomImageModelSpec(config.channels, typeof metadata.model === "string" ? metadata.model : config.imageModel);
                if (imageSpec) {
                    metadata.size = specImageSizeFor(typeof metadata.size === "string" ? metadata.size : undefined, imageSpec);
                    const nextQuality = specImageQualityFor(typeof metadata.quality === "string" ? metadata.quality : undefined, imageSpec);
                    if (nextQuality) metadata.quality = nextQuality;
                    else delete metadata.quality;
                    const nextRes = specImageResolutionFor(typeof metadata.resolution === "string" ? metadata.resolution : undefined, imageSpec);
                    if (nextRes && nextRes !== "auto") metadata.resolution = nextRes.toUpperCase();
                    else if (nextRes === "auto") metadata.resolution = "auto";
                    else delete metadata.resolution;
                    const cap = specImageMaxCountForRole(imageSpec, isAdminUser(useUserStore.getState().user), 8);
                    metadata.count = String(Math.max(1, Math.min(cap, Math.floor(Math.abs(Number(metadata.count)) || 1))));
                    if (!imageSpec.transparentBackground && metadata.background === "transparent") delete metadata.background;
                }
                return { ...op, nodeType: "image", metadata } as CanvasAgentOp;
            });
            if (!ops.length) throw new Error(i18n.t("agent.web.opsRequired"));
            // ── 模型失误自动修复（实测三类高频错误 → 空图片节点 + 悬空连线）──
            // ① add_node 不给 id：apply 层内部生成的 id 模型无从知晓，后续 run_generation 只能瞎编 nodeId。
            //    就地补显式 id，保证批次内可引用。
            // ② run_generation 指向不存在的节点：若本批次恰好有未占用的新建空图片节点（且有 prompt 可用），改指过去
            //    （画布对空图片节点是原地填充，不会多出节点）；否则丢弃该 op 并告知模型。
            // ③ 批次内「无 prompt、未被任何 run_generation 引用」的图片占位节点：直接删除——
            //    生成管线会自动创建产物节点，保留只会得到一个永远空着的图片节点。
            const repairs: string[] = [];
            const existingIds = new Set(useAgentStore.getState().canvasContext?.snapshot.nodes.map((node) => node.id) || []);
            const addOps = ops.filter((op): op is Extract<CanvasAgentOp, { type: "add_node" }> => op.type === "add_node");
            addOps.forEach((op) => {
                if (!op.id) {
                    op.id = nanoid();
                    repairs.push(`add_node 缺 id，已自动分配 ${op.id}`);
                }
            });
            const addOpsWithId = addOps as Array<Extract<CanvasAgentOp, { type: "add_node" }> & { id: string }>;
            // ④-a 参考图画幅自动继承：连线了上游参考图（如竖版海报）且用户未显式指定比例时，
            // 自动按参考图真实宽高比回填视频/图片画幅，防止竖版海报生成横版 16:9 视频。
            const snapForAspect = useAgentStore.getState().canvasContext?.snapshot;
            const userExplicitSize = options.generationHints?.size;
            for (const addOp of addOpsWithId) {
                if (addOp.nodeType !== "video" && addOp.nodeType !== "image") continue;
                const md = { ...((addOp.metadata || {}) as Record<string, unknown>) };
                const currentSize = typeof md.size === "string" ? md.size.trim().toLowerCase() : "";
                const shouldInherit = addOp.nodeType === "video" || !currentSize || currentSize === "auto";
                if (!shouldInherit) continue;
                const inherited = resolveInheritedAspectRatio({
                    targetNodeId: addOp.id,
                    targetType: addOp.nodeType === "video" ? "video" : "image",
                    existingNodes: snapForAspect?.nodes || [],
                    existingConnections: snapForAspect?.connections || [],
                    batchOps: ops,
                });
                if (!inherited) {
                    // 没有可继承的参考图：视频按用户/运行时显式给的画幅（高于 LLM 自拟值）
                    if (addOp.nodeType === "video" && userExplicitSize) {
                        md.size = userExplicitSize;
                        addOp.metadata = md as typeof addOp.metadata;
                    }
                    continue;
                }
                if (userExplicitSize) {
                    // 用户显式比例 / 运行时按已选参考图回填的比例优先（高于 LLM 自拟值）；
                    // 若与继承结果一致，仍标上继承来源——否则确认卡显示 9:16 却漏掉「自动继承参考图」。
                    if (addOp.nodeType === "video") {
                        md.size = userExplicitSize;
                        if (userExplicitSize === inherited.size) {
                            md._agentInheritedAspectTitle = inherited.sourceTitle || inherited.sourceNodeId;
                            md._agentInheritedAspectOrientation = inherited.orientationLabel;
                        }
                        addOp.metadata = md as typeof addOp.metadata;
                    }
                    continue;
                }
                if (md.size !== inherited.size) {
                    md.size = inherited.size;
                    repairs.push(`节点 ${addOp.id} 已按参考图「${inherited.sourceTitle || inherited.sourceNodeId}」自动继承${inherited.orientationLabel}画幅 ${inherited.size}`);
                }
                md._agentInheritedAspectTitle = inherited.sourceTitle || inherited.sourceNodeId;
                md._agentInheritedAspectOrientation = inherited.orientationLabel;
                addOp.metadata = md as typeof addOp.metadata;
            }
            // ④ run_generation 参数兜底（实测漏发场景：模型只写 add_node 的 prompt 就以为完成）：
            //    mode 缺失按目标节点类型推断；prompt 缺失从目标节点（本批次新建或画布已有）的 metadata.prompt 取。
            for (const op of ops) {
                if (op.type !== "run_generation") continue;
                const target = addOpsWithId.find((a) => a.id === op.nodeId)
                    || useAgentStore.getState().canvasContext?.snapshot.nodes.find((node) => node.id === op.nodeId);
                const targetType = target ? ("nodeType" in target ? target.nodeType : (target as CanvasNodeData).type) : undefined;
                if (!op.mode && targetType) op.mode = targetType === "image" ? "image" : targetType === "text" ? "text" : targetType === "video" ? "video" : targetType === "audio" ? "audio" : op.mode;
                if (!op.prompt && target) {
                    const batchUpdate = ops.find((item): item is Extract<CanvasAgentOp, { type: "update_node" }> => item.type === "update_node" && item.id === op.nodeId);
                    const batchMd = (batchUpdate?.metadata || {}) as Record<string, unknown>;
                    const targetMetadata = ("metadata" in target ? target.metadata : (target as CanvasNodeData).metadata) as Record<string, unknown> | undefined;
                    const candidatePrompt =
                        (typeof batchMd.prompt === "string" && batchMd.prompt.trim() ? batchMd.prompt : "") ||
                        (typeof batchMd.composerContent === "string" && batchMd.composerContent.trim() ? batchMd.composerContent : "") ||
                        (typeof targetMetadata?.prompt === "string" && targetMetadata.prompt.trim() ? targetMetadata.prompt : "") ||
                        (typeof targetMetadata?.composerContent === "string" && targetMetadata.composerContent.trim() ? targetMetadata.composerContent : "");
                    if (candidatePrompt.trim()) op.prompt = candidatePrompt;
                }
            }
            const generationOpsRaw = ops.filter((op): op is Extract<CanvasAgentOp, { type: "run_generation" }> => op.type === "run_generation" && Boolean(op.nodeId));
            const usedTargets = new Set(generationOpsRaw.map((op) => op.nodeId));
            const droppedGeneration = new Set<CanvasAgentOp>();
            for (const op of generationOpsRaw) {
                if (addOpsWithId.some((a) => a.id === op.nodeId) || existingIds.has(op.nodeId)) continue;
                const fallback = addOpsWithId.find((a) => a.nodeType === "image" && !usedTargets.has(a.id) && (op.prompt?.trim() || (a.metadata as Record<string, unknown> | undefined)?.prompt));
                if (fallback) {
                    repairs.push(`run_generation 的 nodeId "${op.nodeId}" 在画布上不存在，已改指到本批次新建节点 ${fallback.id}`);
                    op.nodeId = fallback.id;
                    usedTargets.add(fallback.id);
                } else {
                    repairs.push(`run_generation 的 nodeId "${op.nodeId}" 不存在且无可用落点，已忽略该操作`);
                    droppedGeneration.add(op);
                }
            }
            const hasEffectiveGeneration = generationOpsRaw.some((op) => !droppedGeneration.has(op));
            if (hasEffectiveGeneration) {
                for (const addOp of addOpsWithId) {
                    if (addOp.nodeType !== "image" || usedTargets.has(addOp.id)) continue;
                    const md = (addOp.metadata || {}) as Record<string, unknown>;
                    if (md.prompt || md.composerContent) continue; // 带提示词的是生成源节点，保留
                    const at = ops.indexOf(addOp);
                    if (at >= 0) {
                        ops.splice(at, 1);
                        repairs.push(`已删除未被生成引用的图片占位节点（画布会自动创建产物节点，保留会成为空图片节点）`);
                    }
                }
                // ⑥ 漏发兜底（2026-10-29 实测：模型建 6 个分镜节点只发了 5 个 run_generation——
                // 未被引用的带提示词图片节点永远不起跑，画布留一个 idle 节点、IM 少一张卡，模型还毫无感知）。
                // 对这类节点自动补发 run_generation（prompt 从节点 metadata 取），与 ④ 的参数兜底同语义。
                for (const addOp of addOpsWithId) {
                    if (addOp.nodeType !== "image" || usedTargets.has(addOp.id)) continue;
                    const md = (addOp.metadata || {}) as Record<string, unknown>;
                    const healPrompt = typeof md.prompt === "string" && md.prompt.trim() ? md.prompt : typeof md.composerContent === "string" ? md.composerContent.trim() : "";
                    if (!healPrompt) continue;
                    ops.push({ type: "run_generation", nodeId: addOp.id, mode: "image", prompt: healPrompt });
                    usedTargets.add(addOp.id);
                    repairs.push(`节点 ${addOp.id} 带提示词但批次内没有对应的 run_generation，已自动补发生成`);
                }
            }
            if (droppedGeneration.size) {
                droppedGeneration.forEach((op) => {
                    const at = ops.indexOf(op);
                    if (at >= 0) ops.splice(at, 1);
                });
            }
            // ⑤ 批量排布兜底：模型一次建 N 个节点却通常不给 position，而 apply 层的兜底是 index*36
            //    —— 相对 340×240 的节点等于整批叠成一摞，用户看到「说了 10 张却只有 1 张」。
            const laidOut = layoutAgentBatchPositions(ops, useAgentStore.getState().canvasContext?.snapshot.nodes || []);
            if (laidOut) repairs.push(`${laidOut} 个生图节点已统一按网格排布在既有内容右侧（含忽略模型自带的散乱位置/尺寸）`);
            // 方案确认制闸门（第二路，apply_ops 分支）：LLM 自主生图常走 apply_ops 批次夹带 run_generation，
            // 只拦入口的独立工具会被绕过；确认前再拦一次，两条路都盖住（Chief 必改点）。
            if (needsProposalGate("apply_ops", { ops })) {
                return { result: { blocked: "proposal_required", error: i18n.t("agent.web.proposalGate.blocked"), hint: i18n.t("agent.web.proposalGate.hint") } };
            }
            const confirmed = await options.confirm("apply_ops", { ops });
            if (!confirmed) return { result: { rejected: true } };
            if (ops.some((op) => op.type === "run_generation" && Boolean(op.nodeId))) {
                options.onAfterConfirm?.();
            }
            // 剥离确认卡展示用的临时继承注解与临时模型覆写标记，避免落盘到画布节点 metadata。
            for (const op of ops) {
                if ((op.type === "add_node" || op.type === "update_node") && op.metadata && typeof op.metadata === "object") {
                    const md = op.metadata as Record<string, unknown>;
                    delete md._agentInheritedAspectTitle;
                    delete md._agentInheritedAspectOrientation;
                    if (typeof md._agentVideoModelOverride === "string" && md._agentVideoModelOverride.trim()) {
                        md.model = md._agentVideoModelOverride.trim();
                        md.modelExplicit = true;
                    }
                    delete md._agentVideoModelOverride;
                }
            }
            const context = canvasContext();
            const beforeIds = new Set(context.snapshot.nodes.map((node) => node.id));
            // ④ 图生图显形（错图延展修复）：本批次 run_generation 若指向**已有图的图片节点**，
            // 生成管线会把那张旧图当作参考图（project.tsx 的 sourceReference → generationType="edit"）。
            // 这条路径此前对模型完全静默 —— 模型以为自己在文生图，实际是在旧图上改，
            // 用户侧就表现为「拿画布上不相关的旧图当参考继续改」。这里显式回执告知。
            const generationOpsBeforeApply = ops.filter((op): op is Extract<CanvasAgentOp, { type: "run_generation" }> => op.type === "run_generation" && Boolean(op.nodeId));
            const referenceTargets = generationOpsBeforeApply
                .map((op) => context.snapshot.nodes.find((node) => node.id === op.nodeId))
                .filter((node): node is CanvasNodeData => Boolean(node) && node?.type === CanvasNodeType.Image && Boolean(node?.metadata?.content))
                .map((node) => node.id);
            const referenceNotice = referenceTargets.length
                ? i18n.t("agent.web.generationReferenceNotice", { ids: referenceTargets.join(", ") })
                : undefined;
            const snapshot = context.applyOps(ops);
            // 自动聚焦：单节点居中、多节点框选进视野；并给新建/改写节点一个短暂脉冲高亮。
            const createdNodeIds = snapshot.nodes.filter((node) => !beforeIds.has(node.id)).map((node) => node.id);
            const updatedNodeIds = ops.filter((op): op is Extract<CanvasAgentOp, { type: "update_node" }> => op.type === "update_node" && Boolean(op.id)).map((op) => op.id);
            if (createdNodeIds.length) emitFocusNodes(createdNodeIds);
            emitHighlightNodes([...createdNodeIds, ...updatedNodeIds], "write");
            const generationOps = ops.filter((op): op is Extract<CanvasAgentOp, { type: "run_generation" }> => op.type === "run_generation" && Boolean(op.nodeId));
            if (!generationOps.length) {
                // 批次里创建了带 prompt 的生图节点但没有触发任何生成：显式警告模型补发，
                // 防止模型在用户已确认「直接生成」的情况下只建节点就回复「已完成」（实测 bug）。
                const createdImageNodeWithPrompt = ops.some((op) => op.type === "add_node" && op.nodeType === "image" && typeof (op.metadata as Record<string, unknown> | undefined)?.prompt === "string" && String((op.metadata as Record<string, unknown>).prompt).trim());
                return {
                    result: {
                        ok: true,
                        applied: summarizeCanvasAgentOps(ops),
                        nodeCount: snapshot.nodes.length,
                        ...(createdImageNodeWithPrompt ? { warning: i18n.t("agent.web.createdWithoutGeneration") } : {}),
                        ...(repairs.length ? { repairs } : {}),
                    },
                };
            }
            const existingMediaTargetIds = new Set(referenceTargets);
            const settled = await waitGenerationsSettled(
                generationOps.map((op) => op.nodeId),
                snapshot.nodes.filter((node) => !beforeIds.has(node.id)).map((node) => node.id),
                options.signal,
                { beforeIds, existingMediaTargetIds },
            );
            // 生成产物节点（对已有图片节点重绘派生的子节点）由生成管线在 applyOps 之后异步创建，
            // 因此用最新快照里「apply 之前不存在」的节点来收集产物；并剔除已被当作参考源的旧父节点，
            // 防止回执与聊天卡片混入旧图 URL 误导模型以为「命中缓存」进而反复重画。
            const latest = useAgentStore.getState().canvasContext?.snapshot || snapshot;
            const freshNodeIds = latest.nodes.filter((node) => !beforeIds.has(node.id)).map((node) => node.id);
            if (!createdNodeIds.length && freshNodeIds.length) {
                emitFocusNodes(freshNodeIds);
                emitHighlightNodes(freshNodeIds, "write");
            }
            const collectIds = selectCollectedGenerationNodeIds(
                generationOps.map((op) => op.nodeId),
                existingMediaTargetIds,
                freshNodeIds,
            );
            const { attachments, produced } = collectGeneratedImages(latest, collectIds);
            return {
                result: {
                    ok: true,
                    applied: summarizeCanvasAgentOps(ops),
                    generations: produced,
                    settled,
                    // ④ 显式告知模型：这些 nodeId 上已有图，本次是图生图（这才有可能让模型下一轮意识到自己改错图）。
                    ...(referenceNotice ? { referenceNotice } : {}),
                    ...(repairs.length ? { repairs } : {}),
                },
                attachments,
            };
        }
        case "get_artifact": {
            const artifactId = String(args.artifactId || "");
            const content = artifacts.get(artifactId);
            if (content === undefined) return { result: { error: `artifact_not_found: ${artifactId}`, hint: "artifactId 无效或已被淘汰，可重新调用产生该结果的工具" } };
            const offset = Math.max(0, Number(args.offset) || 0);
            const length = Math.min(Math.max(0, Number(args.length) || 8000), 16_000);
            return {
                result: { artifactId, totalLength: content.length, offset, hasMore: offset + length < content.length, content: content.slice(offset, offset + length) },
            };
        }
        case "save_project_memory": {
            const context = canvasContext();
            const projectId = context.snapshot.projectId;
            const content = String(args.content ?? "");
            const confirmed = await options.confirm("save_project_memory", { content: content.slice(0, 400) });
            if (!confirmed) return { result: { rejected: true } };
            // ②记忆：来源字段（本轮对话片段）由运行时注入，列表据此展示「从哪轮对话来」。
            await saveProjectMemory(projectId, content, options.memorySource);
            return { result: { ok: true, projectId, cleared: !content.trim(), chars: content.trim().length, note: "记忆已保存，之后每次对话自动注入" } };
        }
        case "list_skills": {
            const skills = await listAllSkills();
            return { result: { skills: skills.map((skill) => ({ name: skill.name, description: skill.description || "", chars: skill.content.length, builtin: skill.builtin || false })) } };
        }
        case "save_skill_pack": {
            // 技能中心审查（2026-12-09）：对齐技能页保存规则，不再绕开保护——
            // 空内容报错（不再等同删除）、超长拒绝（不静默截断）、与内置/自建重名拒绝（不覆盖、不藏内置）、
            // 达 SKILL_MAX_ITEMS 上限时确认卡先列出将淘汰的技能，保存后把实际淘汰列表回给模型。
            const name = String(args.name || "").trim();
            const content = String(args.content ?? "").trim();
            if (!name) return { result: { error: "name_required" } };
            if (name.length > 40) return { result: { error: "name_too_long", limit: 40, chars: name.length, hint: "技能名最多 40 字，请缩短后重试" } };
            if (!content) return { result: { error: "content_required", hint: "技能内容不能为空；本工具不用于删除技能，删除请让用户到技能中心操作" } };
            if (content.length > SKILL_MAX_CHARS) return { result: { error: "content_too_long", limit: SKILL_MAX_CHARS, chars: content.length, hint: `内容超出 ${SKILL_MAX_CHARS} 字上限，未保存；请精简后重试` } };
            if (BUILTIN_SKILLS.some((skill) => skill.name === name)) return { result: { error: "name_conflict_builtin", name, hint: "与内置技能重名，未保存；请换一个名称" } };
            const userSkills = await listSkills();
            if (userSkills.some((skill) => skill.name === name)) return { result: { error: "name_conflict_custom", name, hint: "已有同名自建技能，未保存；请换一个名称（修改已有技能请让用户到技能中心编辑）" } };
            const overflow = userSkills.length + 1 - SKILL_MAX_ITEMS;
            const willEvict = overflow > 0
                ? [...userSkills].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0)).slice(0, overflow).map((skill) => skill.name)
                : [];
            const confirmed = await options.confirm("save_skill_pack", { name, content: content.slice(0, 400), chars: content.length, ...(willEvict.length ? { evicts: willEvict } : {}) });
            if (!confirmed) return { result: { rejected: true } };
            const saved = await saveSkill(name, content);
            return {
                result: {
                    ok: true,
                    name,
                    chars: content.length,
                    ...(saved.evicted.length ? { evicted: saved.evicted } : {}),
                    note: saved.evicted.length
                        ? `技能包已保存；已达 ${SKILL_MAX_ITEMS} 条上限，已移除最久未更新的：${saved.evicted.join("、")}。请如实告知用户`
                        : "技能包已保存，之后可用 /技能名 或 load_skill 调用",
                },
            };
        }
        case "load_skill": {
            const name = String(args.name || "");
            const skills = await listAllSkills();
            const skill = skills.find((item) => item.name === name);
            if (!skill) return { result: { error: `skill_not_found: ${name}`, available: skills.map((item) => item.name) } };
            return { result: { name: skill.name, content: skill.content } };
        }
        case "fetch_skill_from_url": {
            const rawUrl = String(args.url || "").trim();
            if (!/^https:\/\//i.test(rawUrl)) return { result: { error: "invalid_url", hint: "仅支持 https 链接" } };
            // GitHub 页面链接 → raw 文本地址（github.com 不允许跨域，raw.githubusercontent.com 允许）
            const gh = /^(https?:\/\/)github\.com\/([^/]+)\/([^/]+)(?:\/tree\/[^/]+)?(?:\/blob\/([^/]+)\/(.+))?/i.exec(rawUrl);
            let fetchUrl = rawUrl;
            let converted = false;
            if (gh) {
                const [, proto, owner, repo, branch, path] = gh;
                fetchUrl = path
                    ? `${proto}raw.githubusercontent.com/${owner}/${repo}/${branch || "HEAD"}/${path}`
                    : `${proto}raw.githubusercontent.com/${owner}/${repo}/HEAD/README.md`;
                converted = fetchUrl !== rawUrl;
            }
            try {
                const response = await fetch(fetchUrl, { signal: AbortSignal.timeout(20_000) });
                if (!response.ok) return { result: { error: `fetch_failed_${response.status}`, url: fetchUrl, hint: response.status === 404 ? "文件不存在：仓库链接请指向具体文件（如 SKILL.md / README.md）" : "目标站点拒绝访问" } };
                const type = response.headers.get("content-type") || "";
                if (!/text\/|json|markdown|xml/i.test(type)) return { result: { error: "unsupported_content_type", contentType: type, hint: "只能抓取文本类内容（md/txt/json 等）" } };
                const text = (await response.text()).slice(0, 200_000);
                if (!text.trim()) return { result: { error: "empty_content", url: fetchUrl } };
                return { result: { url: fetchUrl, originalUrl: converted ? rawUrl : undefined, contentType: type, totalLength: text.length, content: text, note: "请提炼其中可复用的流程/规范，经 save_skill_pack 保存为技能包（保存前与用户确认名称与要点）" } };
            } catch (error) {
                return { result: { error: "fetch_error", url: fetchUrl, message: error instanceof Error ? error.message.slice(0, 200) : String(error), hint: "跨域被拒或网络不可达：该站点可能不允许浏览器直接抓取，可让用户复制内容粘贴进对话" } };
            }
        }
        case "get_generation_status": {
            const context = canvasContext();
            const generations = context.snapshot.nodes
                .filter((node) => node.metadata?.status === "loading" || node.metadata?.generationMode || (node.type === CanvasNodeType.Image && Boolean(node.metadata?.content)))
                .map((node) => ({
                    nodeId: node.id,
                    type: node.type,
                    title: node.title,
                    status: node.metadata?.status,
                    error: node.metadata?.status === "error" ? node.metadata?.errorDetails : undefined,
                    prompt: node.metadata?.prompt ? String(node.metadata.prompt).slice(0, 80) : undefined,
                    image: node.type === CanvasNodeType.Image && node.metadata?.content ? { url: node.metadata.content, width: node.metadata?.naturalWidth, height: node.metadata?.naturalHeight } : undefined,
                }));
            return { result: { generations } };
        }
        case "propose_generation_plan": {
            // 方案确认制（方案一）：工具本身只把方案登记进会话状态供 UI 渲染选择卡，
            // 不落画布、不触发生成——放行信号由用户点选后写入 agentStore.acceptedProposal。
            const rawOptions = Array.isArray(args.options) ? (args.options as unknown[]) : [];
            const options = rawOptions
                .map((raw) => {
                    const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
                    const label = typeof item.label === "string" ? item.label.trim() : "";
                    const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
                    return label && prompt ? { label, prompt } : null;
                })
                .filter((item): item is { label: string; prompt: string } => Boolean(item))
                .slice(0, 3);
            if (options.length < 2) return { result: { error: "options_required", hint: "至少给出 2 个有效方向（label+prompt）" } };
            const note = typeof args.note === "string" ? args.note.trim().slice(0, 200) : undefined;
            const mediaType = args.mediaType === "video" || args.mediaType === "image" ? args.mediaType : undefined;
            const planId = `plan-${nanoid(8)}`;
            // 刷新恢复：走 store 的 setProposal（登记内存态 + 落盘绑定当前线程），
            // 不再直接 setState——否则刷新后卡消失、闸门读不到在途方案（2026-10-14 ①拍板）。
            useAgentStore.getState().setProposal({ id: planId, options, note, ...(mediaType ? { mediaType } : {}) });
            return {
                result: {
                    ok: true,
                    planId,
                    options: options.map((item) => item.label),
                    note: i18n.t("agent.web.proposalSubmitted"),
                },
            };
        }
        case "undo_ops": {
            const context = canvasContext();
            const restored = context.undoOps();
            if (!restored) return { result: { ok: false, reason: "nothing_to_undo" } };
            return { result: { ok: true, nodeCount: restored.nodes.length } };
        }
        case "get_node_tools": {
            const context = canvasContext();
            const nodeId = String(args.nodeId || "");
            if (nodeId) {
                const node = context.snapshot.nodes.find((item) => item.id === nodeId);
                if (!node) return { result: { error: `node_not_found: ${nodeId}` } };
                const tools = resolveNodeToolsForNode(node);
                return {
                    result: {
                        nodeId,
                        nodeType: node.type,
                        tools: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
                    },
                };
            }
            return { result: describeNodeToolCatalog(context.snapshot.nodes) };
        }
        case "call_node_tool": {
            const context = canvasContext();
            const nodeId = String(args.nodeId || "");
            const toolName = String(args.name || "");
            const node = context.snapshot.nodes.find((item) => item.id === nodeId);
            if (!node) return { result: { error: `node_not_found: ${nodeId}` } };
            const definition = findNodeTool(node.type, toolName);
            if (!definition) {
                return {
                    result: {
                        error: `tool_not_available: ${toolName}`,
                        available: resolveNodeToolsForNode(node).map((tool) => tool.name),
                    },
                };
            }
            const toolArgs = (args.args && typeof args.args === "object" && !Array.isArray(args.args) ? args.args : {}) as Record<string, unknown>;
            // get_status 是纯读取，不弹确认也不改画布；其余函数统一在工具层确认一次。
            if (toolName === "get_status") {
                const metadata = node.metadata || {};
                return {
                    result: {
                        ok: true,
                        nodeId,
                        status: metadata.status,
                        generationStartedAt: metadata.generationStartedAt,
                        generationDurationMs: metadata.generationDurationMs,
                        errorDetails: metadata.errorDetails,
                    },
                };
            }
            // 方案确认制：call_node_tool 的 generate 与 apply_ops 夹带 run_generation 同权，两路都盖住。
            if (definition.sideEffect === "generation" && needsProposalGate("apply_ops", { ops: [{ type: "run_generation" }] })) {
                return { result: { blocked: "proposal_required", error: i18n.t("agent.web.proposalGate.blocked"), hint: i18n.t("agent.web.proposalGate.hint") } };
            }
            let inheritedVideoSize: string | undefined;
            if (toolName === "generate" && node.type === CanvasNodeType.Video && !options.generationHints?.size) {
                const existingSize = typeof node.metadata?.size === "string" ? node.metadata.size.trim().toLowerCase() : "";
                if (!existingSize || existingSize === "auto") {
                    const inherited = resolveInheritedAspectRatio({
                        targetNodeId: nodeId,
                        targetType: "video",
                        existingNodes: context.snapshot.nodes,
                        existingConnections: context.snapshot.connections,
                    });
                    if (inherited) {
                        inheritedVideoSize = inherited.size;
                        toolArgs.size = inherited.size;
                        toolArgs._agentInheritedAspectTitle = inherited.sourceTitle || inherited.sourceNodeId;
                        toolArgs._agentInheritedAspectOrientation = inherited.orientationLabel;
                    }
                }
            }
            const confirmed = await options.confirm("call_node_tool", { nodeId, name: toolName, args: toolArgs });
            if (!confirmed) return { result: { rejected: true } };
            if (toolName === "generate") {
                options.onAfterConfirm?.();
            }
            const ops: CanvasAgentOp[] = [];
            if (toolName === "set_prompt") {
                const prompt = String(toolArgs.prompt ?? "").trim();
                if (!prompt) return { result: { error: "prompt_required" } };
                ops.push({ type: "update_node", id: nodeId, metadata: { prompt } });
            } else if (toolName === "set_config") {
                const patch = sanitizeNodeToolConfig(toolArgs);
                const keys = Object.keys(patch);
                if (!keys.length) return { result: { error: "no_valid_keys", allowed: "model/size/quality/resolution/count/seconds/background/vquality/videoRefMode/videoTier/videoSeed/videoVeda/audioVoice/audioFormat/audioSpeed/audioLyrics/audioSeconds/audioSeed" } };
                const normalizedPatch: Record<string, unknown> = { ...patch };
                if (typeof normalizedPatch.model === "string" && normalizedPatch.model.trim()) {
                    // 对话框里显式选过的媒体模型优先于 LLM 自拟值（2026-12-23）：
                    // 现场是 Agent 把猜来的 minimax-hailuo-03 写进 set_config，把对话框选的真实
                    // 视频模型顶掉，连报「视频任务不存在或已过期」。语义与 apply_ops / add_node
                    // 兜底一致：面板选过 → 覆盖 LLM 值并落 modelExplicit；没选过 → 保留 LLM 值。
                    const mediaOverride =
                        node.type === CanvasNodeType.Video
                            ? useAgentStore.getState().agentVideoModel
                            : node.type === CanvasNodeType.Image
                              ? useAgentStore.getState().agentImageModel
                              : "";
                    if (mediaOverride) normalizedPatch.model = mediaOverride;
                    normalizedPatch.modelExplicit = true;
                }
                if (typeof normalizedPatch.resolution === "string" && normalizedPatch.resolution.trim()) {
                    normalizedPatch.resolution = normalizedPatch.resolution.trim().toUpperCase();
                }
                // 清洗只放行原始类型值，字段集合与 CanvasNodeMetadata 的可写生成参数一致，这里的断言是类型收敛不是绕过。
                ops.push({ type: "update_node", id: nodeId, metadata: normalizedPatch as CanvasNodeData["metadata"] });
            } else if (toolName === "generate") {
                const prompt = typeof toolArgs.prompt === "string" ? toolArgs.prompt.trim() : "";
                const rawOverrides = (toolArgs.__videoOverrides && typeof toolArgs.__videoOverrides === "object" && !Array.isArray(toolArgs.__videoOverrides))
                    ? (toolArgs.__videoOverrides as Record<string, unknown>)
                    : undefined;
                const prePatch: Record<string, unknown> = {};
                if (inheritedVideoSize) prePatch.size = inheritedVideoSize;
                if (rawOverrides) {
                    const clean = sanitizeNodeToolConfig(rawOverrides);
                    Object.assign(prePatch, clean);
                    if (typeof clean.model === "string" && clean.model.trim()) {
                        prePatch.model = clean.model.trim();
                        prePatch.modelExplicit = true;
                    }
                }
                if (prompt) prePatch.prompt = prompt;
                if (Object.keys(prePatch).length) {
                    ops.push({ type: "update_node", id: nodeId, metadata: prePatch as CanvasNodeData["metadata"] });
                }
                const mode = nodeToolGenerationMode(node.type);
                if (!mode) return { result: { error: `generation_not_supported_for_type: ${node.type}` } };
                ops.push({ type: "run_generation", nodeId, mode, ...(prompt ? { prompt } : {}) });
            } else {
                return { result: { error: `tool_execution_unimplemented: ${toolName}` } };
            }
            const beforeIds = new Set(context.snapshot.nodes.map((item) => item.id));
            const existingMediaTargetIds = new Set(node.type === CanvasNodeType.Image && node.metadata?.content ? [nodeId] : []);
            const snapshot = context.applyOps(ops);
            emitHighlightNodes([nodeId], "write");
            if (toolName !== "generate") {
                return { result: { ok: true, nodeId, applied: summarizeCanvasAgentOps(ops), nodeCount: snapshot.nodes.length } };
            }
            // generate：与 apply_ops 的 run_generation 同一条收尾 —— 动态等派生子节点落定，只归集真正新产物。
            const settled = await waitGenerationsSettled([nodeId], [], options.signal, { beforeIds, existingMediaTargetIds });
            const latest = useAgentStore.getState().canvasContext?.snapshot || snapshot;
            const freshNodeIds = latest.nodes.filter((item) => !beforeIds.has(item.id)).map((item) => item.id);
            if (freshNodeIds.length) {
                emitFocusNodes(freshNodeIds);
                emitHighlightNodes(freshNodeIds, "write");
            }
            const collectIds = selectCollectedGenerationNodeIds([nodeId], existingMediaTargetIds, freshNodeIds);
            const { attachments, produced } = collectGeneratedImages(latest, collectIds);
            return { result: { ok: true, nodeId: freshNodeIds[0] || nodeId, generations: produced, settled }, attachments };
        }
        case "search_prompts": {
            const pageSize = Math.max(1, Math.min(20, Math.floor(Number(args.pageSize)) || 10));
            const tags = Array.isArray(args.tags) ? args.tags.filter((tag): tag is string => typeof tag === "string") : [];
            const result = await fetchPrompts({
                keyword: String(args.keyword || ""),
                category: String(args.category || i18n.t("common.all")),
                tag: tags,
                page: 1,
                pageSize,
            });
            return {
                result: {
                    total: result.total,
                    items: result.items.map((item) => ({
                        id: item.id,
                        title: item.title,
                        prompt: item.prompt,
                        category: item.category,
                        tags: item.tags,
                    })),
                },
            };
        }
        case "list_my_assets": {
            const { assets, hydrated } = useAssetStore.getState();
            if (!hydrated) return { result: { error: "assets_loading" } };
            const kind = args.kind === "image" || args.kind === "text" || args.kind === "video" ? args.kind : "all";
            const keyword = String(args.keyword || "").trim().toLowerCase();
            const pageSize = Math.max(1, Math.min(30, Math.floor(Number(args.pageSize)) || 15));
            const filtered = assets.filter((asset) => {
                if (kind !== "all" && asset.kind !== kind) return false;
                if (!keyword) return true;
                return [asset.title, asset.note, asset.source, ...asset.tags].filter(Boolean).join(" ").toLowerCase().includes(keyword);
            });
            return {
                result: {
                    total: filtered.length,
                    items: filtered.slice(0, pageSize).map((asset) => ({
                        id: asset.id,
                        kind: asset.kind,
                        title: asset.title,
                        tags: asset.tags,
                        note: asset.note,
                        coverUrl: asset.coverUrl || undefined,
                        content: asset.kind === "text" ? asset.data.content.slice(0, 300) : undefined,
                    })),
                },
            };
        }
        case "add_asset_to_canvas": {
            const context = canvasContext();
            const assetIds = Array.isArray(args.assetIds) ? args.assetIds.map(String).filter(Boolean).slice(0, 12) : [];
            if (!assetIds.length) return { result: { error: "assetIds_required" } };
            const confirmed = await options.confirm("add_asset_to_canvas", { assetIds });
            if (!confirmed) return { result: { rejected: true } };
            const { assets } = useAssetStore.getState();
            const ops: CanvasAgentOp[] = [];
            const created: Array<{ assetId: string; nodeId: string; title: string; kind: string }> = [];
            const attachments: AgentMessageAttachment[] = [];
            for (const assetId of assetIds) {
                const asset = assets.find((item) => item.id === assetId);
                if (!asset) continue;
                const nodeId = `${asset.kind}-${nanoid(8)}`;
                if (asset.kind === "image") {
                    const url = asset.data.dataUrl || asset.coverUrl;
                    if (!url) continue;
                    const fitted = fitNodeSize(asset.data.width || 1024, asset.data.height || 1024);
                    ops.push({
                        type: "add_node",
                        id: nodeId,
                        nodeType: CanvasNodeType.Image,
                        title: asset.title,
                        width: fitted.width,
                        height: fitted.height,
                        metadata: {
                            content: url,
                            storageKey: asset.data.storageKey,
                            mimeType: asset.data.mimeType || "image/png",
                            naturalWidth: asset.data.width,
                            naturalHeight: asset.data.height,
                            status: "success",
                        },
                    });
                    attachments.push({ id: nodeId, name: asset.title, url, type: asset.data.mimeType || "image/png", width: asset.data.width, height: asset.data.height });
                    created.push({ assetId, nodeId, title: asset.title, kind: "image" });
                } else if (asset.kind === "text") {
                    ops.push({
                        type: "add_node",
                        id: nodeId,
                        nodeType: CanvasNodeType.Text,
                        title: asset.title,
                        metadata: { content: asset.data.content, status: "success" },
                    });
                    created.push({ assetId, nodeId, title: asset.title, kind: "text" });
                }
            }
            if (!ops.length) return { result: { error: "no_valid_assets_found" } };
            layoutAgentBatchPositions(ops, context.snapshot.nodes);
            context.applyOps([...ops, { type: "select_nodes", ids: created.map((item) => item.nodeId) }]);
            emitFocusNodes(created.map((item) => item.nodeId));
            emitHighlightNodes(created.map((item) => item.nodeId), "write");
            return { result: { ok: true, created }, attachments };
        }
        case "save_node_to_assets": {
            const context = canvasContext();
            const nodeIds = Array.isArray(args.nodeIds) ? args.nodeIds.map(String).filter(Boolean).slice(0, 12) : [];
            if (!nodeIds.length) return { result: { error: "nodeIds_required" } };
            const confirmed = await options.confirm("save_node_to_assets", { nodeIds });
            if (!confirmed) return { result: { rejected: true } };
            const tags = Array.isArray(args.tags) ? args.tags.filter((tag): tag is string => typeof tag === "string") : [];
            const note = typeof args.note === "string" ? args.note : undefined;
            const assetStore = useAssetStore.getState();
            const saved: Array<{ nodeId: string; assetId: string; title: string; kind: string }> = [];
            const errors: Array<{ nodeId: string; error: string }> = [];
            for (const nodeId of nodeIds) {
                const node = context.snapshot.nodes.find((item) => item.id === nodeId);
                if (!node) {
                    errors.push({ nodeId, error: "node_not_found" });
                    continue;
                }
                if (node.type === CanvasNodeType.Image && node.metadata?.content) {
                    try {
                        const stored = await uploadImage(node.metadata.content, { compress: false });
                        const assetId = assetStore.addAsset({
                            kind: "image",
                            title: node.title || i18n.t("agent.web.generatedImage"),
                            coverUrl: stored.url,
                            tags,
                            source: "Agent",
                            note,
                            data: { dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType },
                        });
                        saved.push({ nodeId, assetId, title: node.title, kind: "image" });
                    } catch (err) {
                        errors.push({ nodeId, error: err instanceof Error ? err.message : "upload_failed" });
                    }
                } else if (node.type === CanvasNodeType.Text && node.metadata?.content) {
                    const assetId = assetStore.addAsset({
                        kind: "text",
                        title: node.title || "Text",
                        coverUrl: "",
                        tags,
                        source: "Agent",
                        note,
                        data: { content: node.metadata.content },
                    });
                    saved.push({ nodeId, assetId, title: node.title, kind: "text" });
                } else {
                    errors.push({ nodeId, error: "unsupported_or_empty_node" });
                }
            }
            return { result: { ok: saved.length > 0, saved, ...(errors.length ? { errors } : {}) } };
        }
        case "remove_background": {
            const context = canvasContext();
            const nodeIds = Array.isArray(args.nodeIds) ? args.nodeIds.map(String).filter(Boolean).slice(0, 6) : [];
            if (!nodeIds.length) return { result: { error: "nodeIds_required" } };
            const model: MattingModelId = args.model === "rmbg2" || args.model === "feynobg" ? args.model : "lucida";
            const confirmed = await options.confirm("remove_background", { nodeIds, model });
            if (!confirmed) return { result: { rejected: true } };
            options.onAfterConfirm?.();
            const ops: CanvasAgentOp[] = [];
            const produced: Array<{ sourceNodeId: string; nodeId: string; url: string }> = [];
            const attachments: AgentMessageAttachment[] = [];
            const errors: Array<{ nodeId: string; error: string }> = [];
            for (const sourceId of nodeIds) {
                if (options.signal?.aborted) break;
                const node = useAgentStore.getState().canvasContext?.snapshot.nodes.find((item) => item.id === sourceId);
                if (!node || node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                    errors.push({ nodeId: sourceId, error: "image_node_not_found" });
                    continue;
                }
                try {
                    const pngDataUrl = await requestMatting(node.metadata.content, { model }, { signal: options.signal });
                    const stored = await uploadImage(pngDataUrl, { compress: false });
                    const newNodeId = `image-matting-${nanoid(8)}`;
                    const fitted = fitNodeSize(stored.width || node.width || 512, stored.height || node.height || 512);
                    const title = `${node.title || i18n.t("agent.web.generatedImage")} · 抠图`;
                    ops.push(
                        {
                            type: "add_node",
                            id: newNodeId,
                            nodeType: CanvasNodeType.Image,
                            title,
                            position: { x: Math.round(node.position.x + (node.width || 300) + 96), y: Math.round(node.position.y) },
                            width: fitted.width,
                            height: fitted.height,
                            metadata: {
                                content: stored.url,
                                storageKey: stored.storageKey,
                                mimeType: stored.mimeType || "image/png",
                                naturalWidth: stored.width,
                                naturalHeight: stored.height,
                                status: "success",
                            },
                        },
                        { type: "connect_nodes", fromNodeId: sourceId, toNodeId: newNodeId },
                    );
                    produced.push({ sourceNodeId: sourceId, nodeId: newNodeId, url: stored.url });
                    attachments.push({ id: newNodeId, name: title, url: stored.url, type: stored.mimeType || "image/png", width: stored.width, height: stored.height });
                } catch (err) {
                    errors.push({ nodeId: sourceId, error: err instanceof Error ? err.message : "matting_failed" });
                }
            }
            if (ops.length) {
                context.applyOps(ops);
                const ids = produced.map((item) => item.nodeId);
                emitFocusNodes(ids);
                emitHighlightNodes(ids, "write");
            }
            return { result: { ok: produced.length > 0, produced, ...(errors.length ? { errors } : {}) }, attachments };
        }
        case "upscale_image": {
            const context = canvasContext();
            const nodeIds = Array.isArray(args.nodeIds) ? args.nodeIds.map(String).filter(Boolean).slice(0, 4) : [];
            if (!nodeIds.length) return { result: { error: "nodeIds_required" } };
            const validModels: UpscaleModelId[] = ["x4plus", "anime", "hat-sharper", "hat", "osediff", "adcsr", "sr-v3"];
            const model: UpscaleModelId = validModels.includes(args.model as UpscaleModelId) ? (args.model as UpscaleModelId) : "x4plus";
            const targetLongEdge = Math.max(512, Math.min(6000, Math.round(Number(args.targetLongEdge)) || 4096));
            const confirmed = await options.confirm("upscale_image", { nodeIds, model, targetLongEdge });
            if (!confirmed) return { result: { rejected: true } };
            options.onAfterConfirm?.();
            const ops: CanvasAgentOp[] = [];
            const produced: Array<{ sourceNodeId: string; nodeId: string; url: string; width?: number; height?: number }> = [];
            const attachments: AgentMessageAttachment[] = [];
            const errors: Array<{ nodeId: string; error: string }> = [];
            for (const sourceId of nodeIds) {
                if (options.signal?.aborted) break;
                const node = useAgentStore.getState().canvasContext?.snapshot.nodes.find((item) => item.id === sourceId);
                if (!node || node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                    errors.push({ nodeId: sourceId, error: "image_node_not_found" });
                    continue;
                }
                try {
                    const res = await requestUpscale(
                        node.metadata.content,
                        { model, targetLongEdge },
                        { signal: options.signal, persistCanvasId: context.snapshot.projectId, prompt: node.title },
                    );
                    let url = "";
                    let storageKey: string | undefined;
                    let mimeType = "image/png";
                    let width: number | undefined;
                    let height: number | undefined;
                    if (res.serverPersisted) {
                        const stored = await storeServerImage(res.serverPersisted);
                        url = stored.url;
                        storageKey = stored.storageKey;
                        mimeType = stored.mimeType || "image/png";
                        width = stored.width;
                        height = stored.height;
                    } else if (res.dataUrl) {
                        const stored = await uploadImage(res.dataUrl, { compress: false });
                        url = stored.url;
                        storageKey = stored.storageKey;
                        mimeType = stored.mimeType || "image/png";
                        width = stored.width;
                        height = stored.height;
                    }
                    if (!url) throw new Error("upscale_empty_result");
                    const newNodeId = `image-sr-${nanoid(8)}`;
                    const fitted = fitNodeSize(width || node.width || 1024, height || node.height || 1024);
                    const title = `${node.title || i18n.t("agent.web.generatedImage")} · 超分`;
                    ops.push(
                        {
                            type: "add_node",
                            id: newNodeId,
                            nodeType: CanvasNodeType.Image,
                            title,
                            position: { x: Math.round(node.position.x + (node.width || 300) + 96), y: Math.round(node.position.y) },
                            width: fitted.width,
                            height: fitted.height,
                            metadata: { content: url, storageKey, mimeType, naturalWidth: width, naturalHeight: height, status: "success" },
                        },
                        { type: "connect_nodes", fromNodeId: sourceId, toNodeId: newNodeId },
                    );
                    produced.push({ sourceNodeId: sourceId, nodeId: newNodeId, url, width, height });
                    attachments.push({ id: newNodeId, name: title, url, type: mimeType, width, height });
                } catch (err) {
                    errors.push({ nodeId: sourceId, error: err instanceof Error ? err.message : "upscale_failed" });
                }
            }
            if (ops.length) {
                context.applyOps(ops);
                const ids = produced.map((item) => item.nodeId);
                emitFocusNodes(ids);
                emitHighlightNodes(ids, "write");
            }
            return { result: { ok: produced.length > 0, produced, ...(errors.length ? { errors } : {}) }, attachments };
        }
        case "split_image_grid": {
            const context = canvasContext();
            const nodeId = String(args.nodeId || "");
            const rows = Math.max(1, Math.min(4, Math.floor(Number(args.rows)) || 2));
            const columns = Math.max(1, Math.min(4, Math.floor(Number(args.columns)) || 2));
            const node = context.snapshot.nodes.find((item) => item.id === nodeId);
            if (!node || node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                return { result: { error: "image_node_not_found" } };
            }
            const confirmed = await options.confirm("split_image_grid", { nodeId, rows, columns });
            if (!confirmed) return { result: { rejected: true } };
            options.onAfterConfirm?.();
            const dataUrl = await imageToDataUrl({ url: node.metadata.content, storageKey: node.metadata.storageKey });
            const pieces = await splitDataUrl(dataUrl, { rows, columns });
            const ops: CanvasAgentOp[] = [];
            const attachments: AgentMessageAttachment[] = [];
            const created: Array<{ nodeId: string; row: number; column: number }> = [];
            const baseX = Math.round(node.position.x + (node.width || 300) + 96);
            const baseY = Math.round(node.position.y);
            const cellGap = 24;
            for (const piece of pieces) {
                if (options.signal?.aborted) break;
                const stored = await uploadImage(piece.dataUrl, { compress: false });
                const pieceNodeId = `image-split-${nanoid(8)}`;
                const fitted = fitNodeSize(stored.width || 512, stored.height || 512);
                const title = `${node.title || i18n.t("agent.web.generatedImage")} · ${piece.row + 1}-${piece.column + 1}`;
                ops.push(
                    {
                        type: "add_node",
                        id: pieceNodeId,
                        nodeType: CanvasNodeType.Image,
                        title,
                        position: {
                            x: baseX + piece.column * (fitted.width + cellGap),
                            y: baseY + piece.row * (fitted.height + cellGap),
                        },
                        width: fitted.width,
                        height: fitted.height,
                        metadata: {
                            content: stored.url,
                            storageKey: stored.storageKey,
                            mimeType: stored.mimeType || "image/png",
                            naturalWidth: stored.width,
                            naturalHeight: stored.height,
                            status: "success",
                        },
                    },
                    { type: "connect_nodes", fromNodeId: nodeId, toNodeId: pieceNodeId },
                );
                created.push({ nodeId: pieceNodeId, row: piece.row + 1, column: piece.column + 1 });
                attachments.push({ id: pieceNodeId, name: title, url: stored.url, type: stored.mimeType || "image/png", width: stored.width, height: stored.height });
            }
            if (ops.length) {
                context.applyOps(ops);
                const ids = created.map((item) => item.nodeId);
                emitFocusNodes(ids);
                emitHighlightNodes(ids, "write");
            }
            return { result: { ok: created.length > 0, count: created.length, created }, attachments };
        }
        default:
            throw new Error(i18n.t("agent.web.unknownTool", { tool: call.name }));
    }
}

/** 工具结果超契约上限时：原文入 artifact，只回填「摘要 + artifactId」引用（卡3），模型可经 get_artifact 取回。 */
export function truncateToolResult(result: unknown, maxChars: number = TOOL_RESULT_MAX_CHARS) {
    const text = JSON.stringify(result) ?? "null";
    if (text.length <= maxChars) return text;
    const artifactId = putArtifact(text);
    return JSON.stringify({
        truncated: true,
        artifactId,
        fullLength: text.length,
        preview: text.slice(0, 600),
        hint: i18n.t("agent.web.artifactHint"),
    });
}

export { waitGenerationsSettled, collectGeneratedImages };

export function webToolLabel(name: string) {
    return i18n.t(`agent.web.toolLabels.${name}`, { defaultValue: name });
}

export type AgentGenerationProposal = {
    id: string;
    options: Array<{ label: string; prompt: string }>;
    note?: string;
    mediaType?: "image" | "video";
    createdAt: number;
};

export type AgentAcceptedProposal = {
    planId: string;
    index: number;
    label: string;
    prompt: string;
    rawPrompt?: string;
    mediaType?: "image" | "video";
    model?: string;
    size?: string;
    vquality?: string;
    seconds?: string;
    createdAt: number;
};