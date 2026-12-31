import { scopedKey } from "@/lib/storage-scope";

import type { WorkflowTemplate, WorkflowTemplateRecord } from "@/types/workflow-template";
import { validateTemplate } from "@/types/workflow-template";

const STORE_KEY = "infinite-canvas:workflow_templates";
const STORE_VERSION = 1;

type TemplateCache = {
    templates: WorkflowTemplate[];
    /** 墓碑：本机删除过的模板 id → 删除时间。删除要传播到服务端与其他设备，不能只从列表里抹掉。 */
    tombstones: Record<string, number>;
    version: number;
    lastModified: number;
};

/**
 * 模板的本地缓存（键经 scopedKey 加账号后缀，同账号不同浏览器互不干扰）。
 *
 * 服务端 `/api/workflow-templates` 才是真身（逐条 + 墓碑，水合与上传见 `user-data-sync.ts`）；
 * 这里只做两件事：给 UI 提供同步读的列表，以及作为离线时的本地副本。
 * 旧版无作用域的同名键不再读：该功能上线当天即重构为本架构，无存量数据。
 */
function loadCache(): TemplateCache {
    try {
        const stored = localStorage.getItem(scopedKey(STORE_KEY));
        if (!stored) return { templates: [], tombstones: {}, version: STORE_VERSION, lastModified: 0 };

        const parsed = JSON.parse(stored) as Partial<TemplateCache>;
        if (parsed.version !== STORE_VERSION) {
            // 版本不匹配仍尝试读取能识别的条目；直接清空会在下次保存时把用户数据覆盖掉
            console.warn("Workflow template store version mismatch:", parsed.version);
        }

        const tombstones =
            typeof parsed.tombstones === "object" && parsed.tombstones !== null ? (parsed.tombstones as Record<string, number>) : {};
        const templates = (Array.isArray(parsed.templates) ? parsed.templates : []).filter(validateTemplate);
        return { templates, tombstones, version: STORE_VERSION, lastModified: Date.now() };
    } catch (error) {
        console.error("Failed to load workflow templates:", error);
        return { templates: [], tombstones: {}, version: STORE_VERSION, lastModified: 0 };
    }
}

function saveCache(cache: TemplateCache): void {
    localStorage.setItem(scopedKey(STORE_KEY), JSON.stringify({ ...cache, version: STORE_VERSION, lastModified: Date.now() }));
}

// —— 变更通知：user-data-sync 订阅它做防抖上传 ——
const listeners = new Set<() => void>();

/** 订阅本地模板变化（增/删/水合合并都会触发）；返回退订函数。 */
export function subscribeTemplateChanges(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function notifyChange(): void {
    for (const listener of listeners) listener();
}

const SYSTEM_TEMPLATES: WorkflowTemplate[] = [
    {
        id: "sys-scene-ecom-white-bg",
        name: "电商白底主图",
        description: "上传商品原图 → 商业棚拍纯白底去杂、保留柔光与地面接触投影，直出 1:1 电商主图。",
        category: "image",
        sceneTag: "电商",
        quality: "high",
        resolution: "2k",
        size: "1:1",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①商品原图", params: { size: "1:1" } },
                {
                    type: "text",
                    title: "②白底提示词",
                    prompt: "严格保留 @图片1 中的商品主体外形、材质与商标标识不变，置于纯净无瑕的 #FFFFFF 商业摄影棚白底中央，柔光箱漫反射布光，保留真实微弱地面接触投影，高清晰电商主图质感。",
                },
                { type: "image", title: "③白底主图", params: { size: "1:1", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 2 },
                { from: 1, to: 2 },
            ],
        },
    },
    {
        id: "sys-scene-ecom-scene-blend",
        name: "电商场景融图",
        description: "商品原图 + 参考场景双路接入，自动统一光影色温与台面接触投影，输出生活方式棚拍大片。",
        category: "image",
        sceneTag: "电商",
        quality: "high",
        resolution: "2k",
        size: "3:4",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①商品原图", params: { size: "3:4" } },
                { type: "image", title: "②参考场景", params: { size: "3:4" } },
                {
                    type: "text",
                    title: "③融图提示词",
                    prompt: "保留 @图片1 商品几何轮廓与包装文字完全不变，自然摆放在参考环境与温润石材台面上，午后柔和窗光与克制植物光影，补全真实接触阴影，低饱和高端商业棚拍大片。",
                },
                { type: "image", title: "④场景主图", params: { size: "3:4", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 3 },
                { from: 1, to: 3 },
                { from: 2, to: 3 },
            ],
        },
    },
    {
        id: "sys-scene-model-tryon",
        name: "模特上身换装",
        description: "模特人像 + 服装平铺图双输入，锁定五官姿态并自然贴合面料版型与褶皱光影。",
        category: "image",
        sceneTag: "时尚",
        quality: "high",
        resolution: "2k",
        size: "3:4",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①模特人像", params: { size: "3:4" } },
                { type: "image", title: "②服装平铺", params: { size: "3:4" } },
                {
                    type: "text",
                    title: "③换装提示词",
                    prompt: "严格保留 @图片1 模特面部五官、发型与姿态特征，将服装替换为 @图片2 的款式版型、面料肌理与配色，保持衣褶贴合与自然影棚服装摄影光影一致。",
                },
                { type: "image", title: "④上身成片", params: { size: "3:4", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 3 },
                { from: 1, to: 3 },
                { from: 2, to: 3 },
            ],
        },
    },
    {
        id: "sys-character-three-view",
        name: "IP 角色三视图",
        description: "角色基准图 + 设定约束词 → 同步输出正面、90°侧面与背面高一致全身立绘设定页。",
        category: "image",
        sceneTag: "角色",
        quality: "high",
        resolution: "2k",
        size: "16:9",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①角色基准图", params: { size: "3:4" } },
                {
                    type: "text",
                    title: "②三视图提示词",
                    prompt: "严格遵循 @图片1 的角色面部特征、头身比例、发色服饰与画风，在纯净浅灰棚拍背景上横向并列输出标准正视图、90度正侧视图与背视图全身立绘，双臂自然下垂，造型细节高度一致。",
                },
                { type: "image", title: "③角色三视图", params: { size: "16:9", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 2 },
                { from: 1, to: 2 },
            ],
        },
    },
    {
        id: "sys-scene-studio-polish",
        name: "实拍棚拍精修",
        description: "普通产品实拍图去杂重塑双侧轮廓光与材质高光过渡，保留原始比例直出商业精修片。",
        category: "image",
        sceneTag: "电商",
        quality: "high",
        resolution: "2k",
        size: "3:4",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①产品实拍", params: { size: "3:4" } },
                {
                    type: "text",
                    title: "②棚拍精修词",
                    prompt: "以 @图片1 为主体构图，去除杂乱环境背景与瑕疵反光，重塑高级双侧轮廓光与细腻材质高光过渡，保留原始形态比例与品牌识别，商业级影棚精修成片。",
                },
                { type: "image", title: "③棚拍精修图", params: { size: "3:4", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 2 },
                { from: 1, to: 2 },
            ],
        },
    },
    {
        id: "sys-scene-multi-angle",
        name: "多角度机位延展",
        description: "锁定主体与世界观，切换低角度四分之三侧面近景机位并自然延展空间纵深。",
        category: "image",
        sceneTag: "空间",
        quality: "high",
        resolution: "2k",
        size: "4:3",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①主体参考图", params: { size: "4:3" } },
                {
                    type: "text",
                    title: "②机位延展词",
                    prompt: "保持 @图片1 中的核心人物/产品与环境世界观一致，将摄影机位切换为低角度四分之三侧面近景构图，扩展画面纵深空间与真实景深过渡。",
                },
                { type: "image", title: "③新机位成片", params: { size: "4:3", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 2 },
                { from: 1, to: 2 },
            ],
        },
    },
    {
        id: "sys-scene-arch-render",
        name: "建筑空间渲染",
        description: "建筑线稿 / 体块透视一键转译为清水混凝土、橡木与黄金时刻自然光的写实建筑摄影。",
        category: "image",
        sceneTag: "空间",
        quality: "high",
        resolution: "2k",
        size: "16:9",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①线稿 / 体块", params: { size: "16:9" } },
                {
                    type: "text",
                    title: "②空间材质词",
                    prompt: "将 @图片1 的空间体块透视转译为写实建筑摄影表现，采用温润清水混凝土、橡木与通透玻璃幕墙材质，黄金时刻低角度自然阳光穿透室内，徕卡建筑摄影构图。",
                },
                { type: "image", title: "③建筑摄影图", params: { size: "16:9", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 2 },
                { from: 1, to: 2 },
            ],
        },
    },
    {
        id: "sys-scene-poster-keyvisual",
        name: "海报主视觉重绘",
        description: "参考构图 / 品牌物料接入，提炼顶部留白与高对比视觉焦点，输出展览级印刷海报。",
        category: "image",
        sceneTag: "设计",
        quality: "high",
        resolution: "2k",
        size: "3:4",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①参考构图", params: { size: "3:4" } },
                {
                    type: "text",
                    title: "②版式主视觉词",
                    prompt: "提炼极简主义展览海报结构，顶部三分之一保留纯净留白空间，中下部布置高对比单一核心视觉焦点与精细纸面印刷肌理，克制配色与清晰版式层级。",
                },
                { type: "image", title: "③海报主视觉", params: { size: "3:4", quality: "high", resolution: "2k", count: 1 } },
            ],
            edges: [
                { from: 0, to: 2 },
                { from: 1, to: 2 },
            ],
        },
    },
    {
        id: "sys-brand-photo",
        name: "品牌宣传图",
        description: "文案节点改产品与场景 → 右侧生图节点连出三张 16:9 商业摄影感宣传图。",
        category: "image",
        sceneTag: "设计",
        quality: "high",
        resolution: "2k",
        size: "16:9",
        count: 3,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                {
                    type: "text",
                    title: "宣传图文案",
                    prompt: "【品牌宣传图提示词】\n产品：{{产品名称与外观}}\n场景：{{使用场景，如深色木质桌面、大理石台面}}\n构图：产品居中特写，顶部留出文案空间\n光线：柔和侧光，突出材质质感\n氛围：高级、克制、商业摄影感",
                },
                { type: "image", title: "宣传图", params: { size: "16:9", quality: "high", resolution: "2k", count: 3 } },
            ],
            edges: [{ from: 0, to: 1 }],
        },
    },
    {
        id: "sys-social-media-kit",
        name: "社交媒体套装",
        description: "改一次文案，同时出横版 16:9、竖版 9:16、方版 1:1 三张多端尺寸主图。",
        category: "image",
        sceneTag: "设计",
        quality: "high",
        resolution: "1k",
        size: "auto",
        count: 1,
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                {
                    type: "text",
                    title: "主图文案",
                    prompt: "【社交媒体主图文案】\n主题：{{活动/产品主题}}\n卖点：一句话核心卖点\n风格：明亮、抓眼球、适合信息流",
                },
                { type: "image", title: "横版 16:9", params: { size: "16:9", quality: "high", resolution: "1k" } },
                { type: "image", title: "竖版 9:16", params: { size: "9:16", quality: "high", resolution: "1k" } },
                { type: "image", title: "方版 1:1", params: { size: "1:1", quality: "high", resolution: "1k" } },
            ],
            edges: [
                { from: 0, to: 1 },
                { from: 0, to: 2 },
                { from: 0, to: 3 },
            ],
        },
    },
    {
        id: "sys-video-product-showcase",
        name: "产品展示视频",
        description: "左边图片节点放产品图 → 右边视频节点一键生成 720p·6s 展示短片。",
        category: "video",
        sceneTag: "电商",
        vquality: "720",
        size: "16:9",
        videoSeconds: "6",
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①产品图", params: { size: "16:9" } },
                { type: "video", title: "②展示视频", params: { size: "16:9", vquality: "720", videoSeconds: "6" } },
            ],
            edges: [{ from: 0, to: 1 }],
        },
    },
    {
        id: "sys-video-character-demo",
        name: "角色演示视频",
        description: "角色图 → 第一段视频 → 尾帧自动续拍第二段（首尾帧链），保持动作连贯。",
        category: "video",
        sceneTag: "角色",
        vquality: "720",
        size: "16:9",
        videoSeconds: "6",
        videoVeda: "true",
        videoRefMode: "fl",
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                { type: "image", title: "①角色图", params: { size: "16:9" } },
                { type: "video", title: "②第一段", params: { size: "16:9", vquality: "720", videoSeconds: "6", videoRefMode: "fl", videoVeda: "true" }, prompt: "角色起手动作，镜头缓慢推近，光线柔和。" },
                { type: "video", title: "③续拍段", params: { size: "16:9", vquality: "720", videoSeconds: "6", videoRefMode: "fl", videoVeda: "true" }, prompt: "延续上一段结尾的动作与画面风格，角色外观保持一致，镜头继续运动。" },
            ],
            edges: [
                { from: 0, to: 1 },
                { from: 1, to: 2 },
            ],
        },
    },
    {
        id: "sys-audio-narration",
        name: "旁白配音",
        description: "左边改旁白稿 → 右边音频节点一键生成自然人声配音。",
        category: "audio",
        sceneTag: "配音",
        audioVoice: "alloy",
        audioFormat: "mp3",
        audioSpeed: "1",
        createdAt: 1726900800000,
        updatedAt: 1726900800000,
        isSystem: true,
        chain: {
            steps: [
                {
                    type: "text",
                    title: "旁白稿",
                    prompt: "【旁白稿】\n开场：{{一句话钩子}}\n主体：两三句讲清重点，语速平缓\n结尾：总结或引导关注",
                },
                { type: "audio", title: "旁白配音", params: { audioVoice: "alloy", audioFormat: "mp3", audioSpeed: "1" } },
            ],
            edges: [{ from: 0, to: 1 }],
        },
    },
];

/** 加载所有模板 (系统 + 本机缓存的用户模板)，按 id 去重（系统模板优先）。 */
export async function loadAllTemplates(): Promise<WorkflowTemplate[]> {
    const cache = loadCache();

    const combined = [...SYSTEM_TEMPLATES, ...cache.templates];
    const seen = new Set<string>();
    return combined.filter((t) => {
        if (seen.has(t.id)) return false;
        seen.add(t.id);
        return true;
    });
}

/** 添加用户自定义模板；同 id 已存在时按更新处理（updatedAt 刷成现在）。 */
export async function addUserTemplate(template: WorkflowTemplate): Promise<void> {
    const cache = loadCache();
    const next: WorkflowTemplate = { ...template, updatedAt: Date.now() };
    const index = cache.templates.findIndex((item) => item.id === next.id);
    if (index >= 0) cache.templates[index] = next;
    else cache.templates.push(next);
    delete cache.tombstones[next.id]; // 防御：同 id 复活时清掉旧墓碑
    saveCache(cache);
    notifyChange();
}

/** 删除用户自定义模板：本机移除 + 记墓碑（删除要传播到服务端与其他设备）。 */
export async function deleteUserTemplate(id: string): Promise<void> {
    const cache = loadCache();
    cache.templates = cache.templates.filter((t) => t.id !== id);
    cache.tombstones[id] = Date.now();
    saveCache(cache);
    notifyChange();
}

/**
 * 服务端记录 → 本机合并（登录水合用）。
 *
 * 合并规则同资产库：改按 updatedAt 取新（LWW）；**墓碑无条件优先**（删除传播）——
 * 本机已删的 id 不因服务端还存着而复活。合并后如发生变化则落缓存并通知上传层。
 */
export function applyTemplateRecords(records: WorkflowTemplateRecord[]): void {
    const cache = loadCache();
    let changed = false;

    for (const record of Array.isArray(records) ? records : []) {
        const id = String(record?.id || "");
        if (!id) continue;

        if (record.deletedAt) {
            const at = Number(record.deletedAt) || Date.now();
            if (!cache.tombstones[id] || at > cache.tombstones[id]) {
                cache.tombstones[id] = at;
                changed = true;
            }
            const index = cache.templates.findIndex((t) => t.id === id);
            if (index >= 0) {
                cache.templates.splice(index, 1);
                changed = true;
            }
            continue;
        }

        if (cache.tombstones[id]) continue; // 本机已删 → 不复活
        if (!record.template || !validateTemplate(record.template)) continue;
        const incoming: WorkflowTemplate = { ...record.template, id };

        const existing = cache.templates.find((t) => t.id === id);
        if (!existing) {
            cache.templates.push(incoming);
            changed = true;
        } else if ((Number(record.updatedAt) || 0) > existing.updatedAt) {
            cache.templates[cache.templates.indexOf(existing)] = incoming;
            changed = true;
        }
    }

    if (changed) {
        saveCache(cache);
        notifyChange();
    }
}

/** 本机全部记录 → 待上传（新增/更新带 template，删除带 deletedAt 墓碑）。 */
export function localTemplateRecords(): WorkflowTemplateRecord[] {
    const cache = loadCache();
    const records: WorkflowTemplateRecord[] = cache.templates.map((template) => ({
        id: template.id,
        template,
        createdAt: template.createdAt,
        updatedAt: template.updatedAt,
    }));
    for (const [id, at] of Object.entries(cache.tombstones)) {
        records.push({ id, template: null, updatedAt: at, deletedAt: at });
    }
    return records;
}
