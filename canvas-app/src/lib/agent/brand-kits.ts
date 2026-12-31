import localforage from "localforage";

import { scopedKey } from "@/lib/storage-scope";

/**
 * 轻量化品牌套件（Design System Kit，借鉴 OpenDesign manifest.json + DESIGN.md + tokens 结构）。
 * 按用户隔离保存在 localforage，支持当前画布一键激活、导入/导出 JSON 包，并在 Agent 对话中自动注入。
 */
export const BRAND_KITS_STORAGE_KEY = "infinite-canvas:brand-kits-v1";
export const BRAND_ACTIVE_MAP_KEY = "infinite-canvas:brand-active-by-project-v1";

export type BrandKit = {
    id: string;
    name: string;
    category: string;
    colors: {
        primary: string;
        secondary: string;
        accent: string;
        background: string;
        text: string;
    };
    typography: {
        display: string;
        body: string;
    };
    tone: string[];
    rules: string;
    avoid: string[];
    builtin?: boolean;
    updatedAt: number;
};

export const BUILTIN_BRAND_KITS: BrandKit[] = [
    {
        id: "builtin-oriental-tea",
        name: "东方茶饮美学",
        category: "文化 / 饮品",
        colors: {
            primary: "#2F4838",
            secondary: "#C8B89E",
            accent: "#A64B3A",
            background: "#F5F1E8",
            text: "#1F241E",
        },
        typography: {
            display: "衬线宋体 / 书法气息",
            body: "克制无衬线",
        },
        tone: ["温润", "克制", "留白", "东方当代"],
        rules: "材质优先宣纸、青瓷、原木与自然漫射光；避免堆砌古风花纹，靠比例与留白立住气韵。",
        avoid: ["霓虹紫蓝", "廉价烫金堆砌", "高饱和荧光绿"],
        builtin: true,
        updatedAt: 0,
    },
    {
        id: "builtin-minimal-tech",
        name: "极简科技产品",
        category: "SaaS / 数码",
        colors: {
            primary: "#111827",
            secondary: "#64748B",
            accent: "#0EA5E9",
            background: "#F8FAFC",
            text: "#0F172A",
        },
        typography: {
            display: "几何无衬线",
            body: "清晰等高无衬线",
        },
        tone: ["冷静", "精密", "当代", "呼吸感"],
        rules: "硬朗微圆角、柔和大面积环境光与克制金属高光；核心卖点单帧不超过 1 组数字或标语。",
        avoid: ["紫蓝AI默认渐变", "悬浮光球堆砌", "五彩霓虹线"],
        builtin: true,
        updatedAt: 0,
    },
    {
        id: "builtin-editorial-poster",
        name: "复古杂志海报",
        category: "展览 / 文创",
        colors: {
            primary: "#1E1C1A",
            secondary: "#D9C9AE",
            accent: "#C94A29",
            background: "#EFE7D8",
            text: "#1E1C1A",
        },
        typography: {
            display: "高对比粗衬线",
            body: "紧凑编辑体",
        },
        tone: ["胶片感", "戏剧张力", "印刷肌理"],
        rules: "有限专色套印思维，保留细微纸纹与丝网颗粒感；强调尺度反差与正负形。",
        avoid: ["数码塑料磨皮", "过度HDR", "渐变玻璃拟态"],
        builtin: true,
        updatedAt: 0,
    },
    {
        id: "builtin-ecom-clean",
        name: "电商高转化棚拍",
        category: "电商 / 潮玩",
        colors: {
            primary: "#18181B",
            secondary: "#F4F4F5",
            accent: "#F97316",
            background: "#FFFFFF",
            text: "#18181B",
        },
        typography: {
            display: "醒目粗黑体",
            body: "高可读无衬线",
        },
        tone: ["干净", "锐利", "可信", "直给卖点"],
        rules: "主图保证主体占比 65%–75% 与纯色/洁净背景；清晰展现哑光/磨砂/织物真实细节。",
        avoid: ["杂乱背景", "刺眼满屏贴纸", "遮挡主体的花字"],
        builtin: true,
        updatedAt: 0,
    },
];

function kitsKey() {
    return scopedKey(BRAND_KITS_STORAGE_KEY);
}

function activeMapKey() {
    return scopedKey(BRAND_ACTIVE_MAP_KEY);
}

type BrandListener = () => void;
const listeners = new Set<BrandListener>();

export function subscribeBrandKits(listener: BrandListener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function notifyBrandChange() {
    for (const listener of [...listeners]) {
        try {
            listener();
        } catch {
            /* ignore */
        }
    }
}

export async function loadCustomBrandKits(): Promise<BrandKit[]> {
    const raw = await localforage.getItem<unknown>(kitsKey());
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is BrandKit => Boolean(item && typeof item === "object" && (item as BrandKit).id && (item as BrandKit).name));
}

export async function listAllBrandKits(): Promise<BrandKit[]> {
    const custom = await loadCustomBrandKits();
    const customIds = new Set(custom.map((k) => k.id));
    return [...custom, ...BUILTIN_BRAND_KITS.filter((k) => !customIds.has(k.id))];
}

export async function saveCustomBrandKit(kit: BrandKit): Promise<BrandKit[]> {
    const custom = await loadCustomBrandKits();
    const clean: BrandKit = {
        ...kit,
        id: kit.id || `brand_${crypto.randomUUID().slice(0, 8)}`,
        name: kit.name.trim() || "未命名品牌",
        category: kit.category.trim() || "自定义",
        tone: (kit.tone || []).map((s) => s.trim()).filter(Boolean),
        avoid: (kit.avoid || []).map((s) => s.trim()).filter(Boolean),
        rules: String(kit.rules || "").trim(),
        builtin: false,
        updatedAt: Date.now(),
    };
    const next = [clean, ...custom.filter((item) => item.id !== clean.id)];
    await localforage.setItem(kitsKey(), next);
    notifyBrandChange();
    return next;
}

export async function deleteCustomBrandKit(id: string): Promise<void> {
    const custom = await loadCustomBrandKits();
    const next = custom.filter((item) => item.id !== id);
    await localforage.setItem(kitsKey(), next);
    const activeMap = await loadActiveBrandMap();
    let changed = false;
    for (const [pid, kid] of Object.entries(activeMap)) {
        if (kid === id) {
            delete activeMap[pid];
            changed = true;
        }
    }
    if (changed) await localforage.setItem(activeMapKey(), activeMap);
    notifyBrandChange();
}

async function loadActiveBrandMap(): Promise<Record<string, string>> {
    const raw = await localforage.getItem<unknown>(activeMapKey());
    return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, string>) } : {};
}

export async function getActiveBrandKitId(projectId?: string): Promise<string | null> {
    if (!projectId) return null;
    const map = await loadActiveBrandMap();
    return map[projectId] || null;
}

export async function setActiveBrandKit(projectId: string, kitId: string | null): Promise<void> {
    if (!projectId) return;
    const map = await loadActiveBrandMap();
    if (kitId) map[projectId] = kitId;
    else delete map[projectId];
    await localforage.setItem(activeMapKey(), map);
    notifyBrandChange();
}

export async function getActiveBrandKit(projectId?: string): Promise<BrandKit | null> {
    const kitId = await getActiveBrandKitId(projectId);
    if (!kitId) return null;
    const all = await listAllBrandKits();
    return all.find((k) => k.id === kitId) || null;
}

/** 编译为紧凑的 Agent 系统提示段；无激活品牌返回空串。 */
export function buildBrandPromptSection(kit: BrandKit | null): string {
    if (!kit) return "";
    const lines = [
        `## 当前生效品牌套件：${kit.name}`,
        `- 色板：主色 ${kit.colors.primary} / 辅色 ${kit.colors.secondary} / 点缀 ${kit.colors.accent} / 背景 ${kit.colors.background} / 文字 ${kit.colors.text}`,
        `- 字体气质：标题「${kit.typography.display}」，正文「${kit.typography.body}」`,
    ];
    if (kit.tone.length) lines.push(`- 视觉气质：${kit.tone.join("、")}`);
    if (kit.rules) lines.push(`- 规范：${kit.rules}`);
    if (kit.avoid.length) lines.push(`- 严格禁用：${kit.avoid.join("、")}`);
    lines.push("生成图片、海报、视频或文案时，须优先遵循以上色板、气质与禁用项。");
    return `\n\n${lines.join("\n")}`;
}

/** 序列化为可移植的品牌包 JSON（对齐 OpenDesign manifest/tokens 语义）。 */
export function exportBrandKitPackage(kit: BrandKit): string {
    return JSON.stringify(
        {
            schemaVersion: "rasgo-brand-kit/v1",
            id: kit.id,
            name: kit.name,
            category: kit.category,
            colors: kit.colors,
            typography: kit.typography,
            tone: kit.tone,
            rules: kit.rules,
            avoid: kit.avoid,
        },
        null,
        2,
    );
}

/** 解析并归一化导入的品牌包 JSON，非法返回 null。 */
export function parseBrandKitPackage(rawText: string): BrandKit | null {
    try {
        const parsed = JSON.parse(rawText) as Partial<BrandKit>;
        if (!parsed || typeof parsed !== "object" || !parsed.name || !parsed.colors) return null;
        return {
            id: `brand_${crypto.randomUUID().slice(0, 8)}`,
            name: String(parsed.name).trim(),
            category: String(parsed.category || "导入").trim(),
            colors: {
                primary: String(parsed.colors.primary || "#18181B"),
                secondary: String(parsed.colors.secondary || "#71717A"),
                accent: String(parsed.colors.accent || "#0EA5E9"),
                background: String(parsed.colors.background || "#FFFFFF"),
                text: String(parsed.colors.text || "#18181B"),
            },
            typography: {
                display: String(parsed.typography?.display || "现代无衬线"),
                body: String(parsed.typography?.body || "清晰无衬线"),
            },
            tone: Array.isArray(parsed.tone) ? parsed.tone.map(String) : [],
            rules: String(parsed.rules || ""),
            avoid: Array.isArray(parsed.avoid) ? parsed.avoid.map(String) : [],
            builtin: false,
            updatedAt: Date.now(),
        };
    } catch {
        return null;
    }
}
