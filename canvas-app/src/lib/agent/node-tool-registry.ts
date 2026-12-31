/**
 * 节点函数注册表（nodeTools，借鉴 Toonflow 的「节点向 Agent 注册自己的函数」模式）。
 *
 * 解决的问题：apply_ops 是全局 ops（增删改节点/连线），Agent 拿不到「某个节点自己暴露的能力」——
 * 只能盲改 metadata。注册表让节点类型声明自己的可调用函数（第一版内置生成节点四件套：
 * set_prompt / set_config / generate / get_status），Agent 经 get_node_tools 发现、
 * call_node_tool 调用；执行复用 apply_ops 同一条链（update_node / run_generation op），
 * 所以确认门控、撤销、生成管线、claim 闸门全部继承，不另起炉灶。
 *
 * 本文件刻意保持纯函数、零 store 依赖 —— 注册表结构与参数清洗可被 node 直测；
 * 执行器在 agent-tools.ts 的 call_node_tool case 里消费这里的定义。
 */
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export type AgentNodeToolSideEffect = "canvas" | "generation";

export type AgentNodeToolDefinition = {
    /** 函数名（call_node_tool 的 name 参数），小写下划线。 */
    name: string;
    /** 面向模型的中文描述（进入 get_node_tools 的清单）。 */
    description: string;
    sideEffect: AgentNodeToolSideEffect;
    /** JSON Schema 参数面（与 WEB_AGENT_TOOLS 同形态）。 */
    parameters: { type: "object"; properties: Record<string, unknown>; required?: string[] };
    /** 适用的节点类型。 */
    nodeTypes: CanvasNodeType[];
};

/** 生成节点的可调参数白名单：与 apply_ops 的 metadata 规范化同一批字段口径。 */
export const NODE_TOOL_CONFIG_KEYS = [
    "model",
    "size",
    "quality",
    "resolution",
    "count",
    "seconds",
    "background",
    "vquality",
    "videoRefMode",
    "videoSeed",
    "videoVeda",
    "videoTier",
    "videoMartialArts",
    "videoMotionSpeed",
    "audioVoice",
    "audioFormat",
    "audioSpeed",
    "audioLyrics",
    "audioSeconds",
    "audioSeed",
    "audioInstructions",
] as const;

export type NodeToolConfigPatch = Partial<Record<(typeof NODE_TOOL_CONFIG_KEYS)[number], unknown>>;

/** set_config 参数清洗：只放行白名单键、值必须是 string/number/boolean，其余原样丢弃不报错。 */
export function sanitizeNodeToolConfig(input: unknown): NodeToolConfigPatch {
    const source = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
    const patch: NodeToolConfigPatch = {};
    for (const key of NODE_TOOL_CONFIG_KEYS) {
        const value = source[key];
        if (value === undefined || value === null) continue;
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            patch[key] = value;
        }
    }
    return patch;
}

const GENERATION_NODE_TYPES = [CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio];

export const BUILTIN_NODE_TOOLS: AgentNodeToolDefinition[] = [
    {
        name: "set_prompt",
        description: "写入/替换节点的生成提示词（下次 generate 生效；不影响已生成的产物）。",
        sideEffect: "canvas",
        parameters: {
            type: "object",
            properties: { prompt: { type: "string", description: "完整提示词原文，整体替换" } },
            required: ["prompt"],
        },
        nodeTypes: GENERATION_NODE_TYPES,
    },
    {
        name: "set_config",
        description: "调整节点的生成参数（模型/尺寸/质量/分辨率/张数/时长/视频参考方式等），只改给出的键。",
        sideEffect: "canvas",
        parameters: {
            type: "object",
            properties: {
                model: { type: "string", description: "模型（画布下拉同款取值）" },
                size: { type: "string", description: "比例串（16:9/9:16/3:4/1:1）或像素串" },
                quality: { type: "string", enum: ["auto", "high", "medium", "low"] },
                resolution: { type: "string", enum: ["auto", "1K", "2K", "4K"] },
                count: { type: "string", description: "张数（字符串数字）" },
                seconds: { type: "string", description: "视频时长（字符串数字，本地引擎上限 15）" },
                background: { type: "string", enum: ["", "transparent"] },
                vquality: { type: "string", description: "本地视频清晰度档（720/540/360）" },
                videoRefMode: { type: "string", enum: ["fl", "ref"], description: "首尾帧 / 多图参考" },
                videoSeed: { type: "string", description: "视频随机种子（-1 = 每次随机；非负整数为固定种子）" },
                videoMartialArts: { type: "string", enum: ["true", "false"], description: "动态优化（打斗/快速运动画面更连贯，h3_video）" },
                videoMotionSpeed: { type: "string", description: "动作速度（-8 到 8，步长 0.5，仅动态优化开启时有效）" },
                videoTier: { type: "string", enum: ["speed", "balanced", "quality"], description: "本地视频画质档：speed 快(默认) / balanced 均衡 / quality 质量（慢，音画细节最好）" },
                audioVoice: { type: "string", description: "音频音色" },
                audioLyrics: { type: "string", description: "本地音乐/歌曲歌词（comfy-audio-* 引擎用，支持 [Verse]/[Chorus] 标记）" },
                audioSeconds: { type: "string", description: "本地音频时长秒数（字符串数字；sfx 上限 47.6、music3 上限 360）" },
                audioSeed: { type: "string", description: "本地音频随机种子（-1 = 每次随机）" },
                audioInstructions: { type: "string", description: "云端 TTS=声音指令；本地配音（comfy-tts-dub）=情绪描述（如「用兴奋的语气说」，留空用参考音自带情绪）" },
            },
            required: [],
        },
        nodeTypes: GENERATION_NODE_TYPES,
    },
    {
        name: "generate",
        description: "触发生成（可选 prompt 直接覆盖提示词），等待完成后返回产物。生成前请先确认节点参数符合用户意图。",
        sideEffect: "generation",
        parameters: {
            type: "object",
            properties: { prompt: { type: "string", description: "可选；给出则先写入提示词再生成" } },
            required: [],
        },
        nodeTypes: GENERATION_NODE_TYPES,
    },
    {
        name: "get_status",
        description: "读取节点当前生成状态（成功/生成中/失败与错误详情、耗时）。",
        sideEffect: "canvas",
        parameters: { type: "object", properties: {}, required: [] },
        nodeTypes: [CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio, CanvasNodeType.Text],
    },
];

const registeredTools: AgentNodeToolDefinition[] = [...BUILTIN_NODE_TOOLS];

/** 扩展点：插件/未来节点类型追加自己的函数（与 canvas node-registry 的模式一致）。
 *  函数名全局唯一 —— 同名即覆盖（call_node_tool 按 name 分派，重名会让分派产生歧义）。 */
export function registerNodeTools(definitions: AgentNodeToolDefinition[]) {
    for (const definition of definitions) {
        const at = registeredTools.findIndex((item) => item.name === definition.name);
        if (at >= 0) registeredTools[at] = definition;
        else registeredTools.push(definition);
    }
}

export function resetNodeTools() {
    registeredTools.splice(0, registeredTools.length, ...BUILTIN_NODE_TOOLS);
}


/** 某节点类型可用的函数清单。入参用 string：画布节点 type 是 CanvasNodeTypeId（含插件类型）。 */
export function resolveNodeToolsForType(nodeType: string): AgentNodeToolDefinition[] {
    return registeredTools.filter((tool) => tool.nodeTypes.includes(nodeType as CanvasNodeType));
}

/** 某个具体节点可用的函数；节点不存在时返回空数组。 */
export function resolveNodeToolsForNode(node: Pick<CanvasNodeData, "type"> | undefined | null): AgentNodeToolDefinition[] {
    if (!node) return [];
    return resolveNodeToolsForType(node.type);
}

export function findNodeTool(nodeType: string, name: string): AgentNodeToolDefinition | undefined {
    return registeredTools.find((tool) => tool.name === name && tool.nodeTypes.includes(nodeType as CanvasNodeType));
}

export type NodeToolCatalogEntry = {
    nodeId: string;
    /** 画布节点 type（CanvasNodeTypeId，含插件类型），所以用 string。 */
    nodeType: string;
    title: string;
    hasPrompt: boolean;
    status?: string;
    tools: Array<{ name: string; description: string; parameters: AgentNodeToolDefinition["parameters"] }>;
};

/**
 * 全画布函数目录：按「生成类节点逐个列出」+「其它类型只给类型级清单」两级，控制大画布上的字数。
 * @param limit 生成类节点最多列多少个（新的在前由调用方排序），默认 40。
 */
export function describeNodeToolCatalog(nodes: CanvasNodeData[], limit = 40): { entries: NodeToolCatalogEntry[]; typeLevel: Array<{ nodeType: CanvasNodeType; tools: string[] }> } {
    const entries: NodeToolCatalogEntry[] = [];
    for (const node of nodes) {
        const tools = resolveNodeToolsForNode(node);
        if (!tools.length) continue;
        if (entries.length >= limit) break;
        entries.push({
            nodeId: node.id,
            nodeType: node.type,
            title: node.title || "",
            hasPrompt: Boolean(typeof node.metadata?.prompt === "string" && node.metadata.prompt.trim()) || Boolean(node.metadata?.composerContent),
            status: node.metadata?.status,
            tools: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
        });
    }
    const typeLevel = [CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio, CanvasNodeType.Text]
        .map((nodeType) => ({ nodeType, tools: resolveNodeToolsForType(nodeType).map((tool) => tool.name) }))
        .filter((item) => item.tools.length);
    return { entries, typeLevel };
}

/** generate 时按节点类型推断 run_generation 的 mode。入参 string，同 CanvasNodeTypeId 兼容。 */
export function nodeToolGenerationMode(nodeType: string): "image" | "video" | "audio" | undefined {
    if (nodeType === CanvasNodeType.Image) return "image";
    if (nodeType === CanvasNodeType.Video) return "video";
    if (nodeType === CanvasNodeType.Audio) return "audio";
    return undefined;
}
