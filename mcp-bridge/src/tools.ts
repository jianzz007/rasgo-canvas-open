export type ToolDefinition = {
    name: string;
    description: string;
    inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
};

type JsonSchemaObject = Record<string, unknown>;

const opSchema = (properties: JsonSchemaObject, required: string[] = []): JsonSchemaObject => ({
    type: "object",
    properties: { type: { const: properties.type }, ...omitType(properties) },
    required: ["type", ...required],
    additionalProperties: true,
});

function omitType(properties: JsonSchemaObject): JsonSchemaObject {
    const rest: JsonSchemaObject = {};
    for (const [key, value] of Object.entries(properties)) {
        if (key !== "type") rest[key] = value;
    }
    return rest;
}

const canvasOpSchemas: JsonSchemaObject[] = [
    opSchema({
        type: "add_node",
        id: { type: "string", description: "可选，自定义新节点 id" },
        nodeType: { type: "string", description: "节点类型（Text/Image/Video/Audio/Config/Group 或插件类型）" },
        title: { type: "string" },
        position: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } },
        x: { type: "number" },
        y: { type: "number" },
        width: { type: "number" },
        height: { type: "number" },
        metadata: { type: "object" },
    }),
    opSchema(
        {
            type: "update_node",
            id: { type: "string" },
            patch: { type: "object", description: "要更新的节点字段" },
            metadata: { type: "object" },
        },
        ["id"],
    ),
    opSchema({
        type: "delete_node",
        id: { type: "string" },
        ids: { type: "array", items: { type: "string" } },
        nodeType: { type: "string" },
    }),
    opSchema({
        type: "delete_connections",
        id: { type: "string" },
        ids: { type: "array", items: { type: "string" } },
        all: { type: "boolean" },
    }),
    opSchema(
        {
            type: "connect_nodes",
            id: { type: "string" },
            fromNodeId: { type: "string" },
            toNodeId: { type: "string" },
        },
        ["fromNodeId", "toNodeId"],
    ),
    opSchema({ type: "set_viewport", viewport: { type: "object", description: "视口对象，可从 canvas_get_snapshot 读取当前值" } }, ["viewport"]),
    opSchema({ type: "select_nodes", ids: { type: "array", items: { type: "string" } } }, ["ids"]),
    opSchema(
        {
            type: "run_generation",
            nodeId: { type: "string" },
            mode: { type: "string", enum: ["text", "image", "video", "audio"] },
            prompt: { type: "string" },
        },
        ["nodeId"],
    ),
];

const canvasOpsInput = { type: "array", items: { anyOf: canvasOpSchemas } };

export const TOOLS: ToolDefinition[] = [
    {
        name: "canvas_get_snapshot",
        description: "获取画布当前完整快照（项目信息、节点列表、连线、选中节点、视口）。操作画布前建议先调用以了解现状。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "canvas_apply_ops",
        description:
            "对当前打开的画布批量执行操作：add_node 增加节点、update_node 更新节点、delete_node 删除节点、delete_connections 删除连线、connect_nodes 连接两个节点、set_viewport 设置视口、select_nodes 选中节点、run_generation 在节点上触发生成（mode 支持 text/image/video/audio，可带 prompt）。需要先在网页中打开一个画布项目。",
        inputSchema: { type: "object", properties: { ops: canvasOpsInput }, required: ["ops"], additionalProperties: false },
    },
    {
        name: "canvas_create_attachment_nodes",
        description: "在当前画布批量创建附件节点。输入 nodes 数组，每项为附件描述对象（字段沿用画布现有实现）。需要先打开画布。",
        inputSchema: {
            type: "object",
            properties: { nodes: { type: "array", items: { type: "object" } } },
            required: ["nodes"],
            additionalProperties: false,
        },
    },
    {
        name: "site_navigate",
        description: "在画布应用内跳转页面：/image 生图工作台、/video 视频创作台、/assets 资产库、/prompts 提示词、/canvas 画布列表。",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
    },
    {
        name: "canvas_list_projects",
        description: "列出所有画布项目（含 id 与标题）。项目 id 可用于拼出 /canvas/{id} 地址，配合 site_navigate 打开对应画布。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "generation_get_status",
        description: "查询生成任务状态：合并画布节点状态与生图/生视频工作台任务，返回摘要计数与明细，可用于轮询生成进度。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "workbench_image_get_config",
        description: "读取生图工作台当前配置（模型、质量、尺寸、数量等）。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "workbench_image_generate",
        description:
            "在生图工作台按参数生成图片：写入配置并跳转 /image，派发生成任务后立即返回（不等待生成完成），产物会自动落到画布。用 generation_get_status 轮询进度。",
        inputSchema: {
            type: "object",
            properties: {
                prompt: { type: "string" },
                run: { type: "boolean", description: "true 立即生成，false 仅填入参数" },
                model: { type: "string" },
                quality: { type: "string" },
                size: { type: "string" },
                count: { type: "number" },
            },
            required: ["prompt"],
            additionalProperties: true,
        },
    },
    {
        name: "workbench_video_get_config",
        description: "读取视频创作台当前配置（模型、尺寸、时长、分辨率、音频、水印等）。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "workbench_video_generate",
        description:
            "在视频创作台按参数生成视频：写入配置并跳转 /video，派发任务后立即返回（不等待生成完成），产物会自动落到画布。用 generation_get_status 轮询进度。",
        inputSchema: {
            type: "object",
            properties: {
                prompt: { type: "string" },
                run: { type: "boolean", description: "true 立即生成，false 仅填入参数" },
                model: { type: "string" },
                size: { type: "string" },
                seconds: { type: "number" },
                resolution: { type: "string" },
                generateAudio: { type: "boolean" },
                watermark: { type: "boolean" },
            },
            required: ["prompt"],
            additionalProperties: true,
        },
    },
    {
        name: "prompts_search",
        description: "按关键词搜索提示词库。",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    },
    {
        name: "assets_list",
        description: "列出资产库中的素材（文本与图片）。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "assets_add",
        description: "向资产库添加素材：kind=text 时提供 title 与 content 文本；kind=image 时提供 title 与 imageUrl（图片地址或 dataURL），上传后记录 storageKey/宽高/字节数。",
        inputSchema: {
            type: "object",
            properties: {
                kind: { type: "string", enum: ["text", "image"] },
                title: { type: "string" },
                content: { type: "string", description: "kind=text 时必填的文本内容" },
                imageUrl: { type: "string", description: "kind=image 时必填的图片地址或 dataURL" },
            },
            required: ["kind", "title"],
            additionalProperties: false,
        },
    },
];
