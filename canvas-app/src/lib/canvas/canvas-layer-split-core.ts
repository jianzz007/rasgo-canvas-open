export type LayerSplitItem = {
    index: number;
    name: string;
    /** 短词画面元素胶囊（如 ["橘猫", "棕白小狗"]）。 */
    elements: string[];
    /** 可选的一句补充说明。 */
    description: string;
    isBackground: boolean;
};

export type CanvasLayerSplitParams = {
    count: number;
    layers: LayerSplitItem[];
    /** true = 弹窗内未手动识别或修改，走模式 A（后台自动识别后逐层开跑）；false = 按当前编辑好的图层执行。 */
    autoPlan: boolean;
    model?: string;
    resolution?: string;
    /** 用户在「AI 识别元素」分裂按钮里指定的识图模型（空则回落画布默认 textModel）。 */
    visionModel?: string;
};

export const LAYER_SPLIT_MIN = 2;
export const LAYER_SPLIT_MAX = 6;
export const LAYER_SPLIT_DEFAULT_COUNT = 3;
export const LAYER_SPLIT_COUNT_OPTIONS = [2, 3, 4, 5, 6] as const;

export function clampLayerCount(value: number | null | undefined): number {
    const num = Math.round(Number(value));
    if (!Number.isFinite(num)) return LAYER_SPLIT_DEFAULT_COUNT;
    return Math.max(LAYER_SPLIT_MIN, Math.min(LAYER_SPLIT_MAX, num));
}

type PresetLayerDef = { name: string; elements: string[]; description: string; isBackground: boolean };

const FALLBACK_PRESETS: Record<number, PresetLayerDef[]> = {
    2: [
        { name: "背景", elements: ["完整背景", "自动补全遮挡"], description: "", isBackground: true },
        { name: "主体", elements: ["主要人物或物体"], description: "", isBackground: false },
    ],
    3: [
        { name: "背景", elements: ["完整背景", "自动补全遮挡"], description: "", isBackground: true },
        { name: "中景", elements: ["道具", "配景装饰"], description: "", isBackground: false },
        { name: "前景主体", elements: ["主要人物或物体"], description: "", isBackground: false },
    ],
    4: [
        { name: "背景", elements: ["完整背景", "自动补全遮挡"], description: "", isBackground: true },
        { name: "中景环境", elements: ["建筑与台面", "环境陈设"], description: "", isBackground: false },
        { name: "主要物体", elements: ["中心人物或产品"], description: "", isBackground: false },
        { name: "前景与文字", elements: ["前景装饰", "光效与文字"], description: "", isBackground: false },
    ],
    5: [
        { name: "远景背景", elements: ["底层远景", "自动补全遮挡"], description: "", isBackground: true },
        { name: "中景环境", elements: ["建筑与地面", "大件背景物"], description: "", isBackground: false },
        { name: "周围配景", elements: ["配角物品", "点缀装饰"], description: "", isBackground: false },
        { name: "主要物体", elements: ["核心人物或产品"], description: "", isBackground: false },
        { name: "前景装饰", elements: ["前景遮挡", "光效与文字"], description: "", isBackground: false },
    ],
    6: [
        { name: "远景背景", elements: ["底层远景", "自动补全遮挡"], description: "", isBackground: true },
        { name: "中景场景", elements: ["建筑与地面", "场景陈设"], description: "", isBackground: false },
        { name: "周围道具", elements: ["配角物品", "植物道具"], description: "", isBackground: false },
        { name: "主要物体", elements: ["核心人物或产品"], description: "", isBackground: false },
        { name: "前景物品", elements: ["前景物件", "边框元素"], description: "", isBackground: false },
        { name: "文字与光效", elements: ["文字标牌", "光效粒子"], description: "", isBackground: false },
    ],
};

export function buildFallbackLayerPlan(count: number): LayerSplitItem[] {
    const safeCount = clampLayerCount(count);
    const preset = FALLBACK_PRESETS[safeCount] || FALLBACK_PRESETS[LAYER_SPLIT_DEFAULT_COUNT];
    return preset.map((item, idx) => ({
        index: idx + 1,
        name: item.name,
        elements: [...item.elements],
        description: item.description,
        isBackground: item.isBackground,
    }));
}

export function buildPlaceholderLayerPlan(count: number): LayerSplitItem[] {
    const safeCount = clampLayerCount(count);
    return Array.from({ length: safeCount }, (_, idx) => ({
        index: idx + 1,
        name: idx === 0 ? "背景" : `图层 ${idx + 1}`,
        elements: [],
        description: "",
        isBackground: idx === 0,
    }));
}

function normalizeElementsList(raw: unknown, fallback: string[]): string[] {
    let list: string[] = [];
    if (Array.isArray(raw)) {
        list = raw.map((item) => String(item ?? "").trim()).filter(Boolean);
    } else if (typeof raw === "string" && raw.trim()) {
        list = raw
            .split(/[、,，;；\n]+/)
            .map((s) => s.trim())
            .filter(Boolean);
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        const text = item.slice(0, 18);
        if (!text || seen.has(text)) continue;
        seen.add(text);
        deduped.push(text);
        if (deduped.length >= 8) break;
    }
    return deduped.length > 0 ? deduped : [...fallback];
}

/**
 * 健壮解析视觉模型返回的图层清单 JSON。
 * 支持裸 JSON 数组、markdown ```json 代码块、以及 `{ layers: [...] }` 包裹形态。
 * 层数不足时用默认模板补齐，超出时截断；确保编号连续、短词元素胶囊完整。
 */
export function parseLayerPlanJson(raw: string, count: number): LayerSplitItem[] | null {
    const safeCount = clampLayerCount(count);
    const cleaned = String(raw || "")
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```\s*$/i, "")
        .trim();
    if (!cleaned) return null;

    const candidates: string[] = [cleaned];
    const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
    if (arrayMatch) candidates.push(arrayMatch[0]);
    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) candidates.push(objMatch[0]);

    let parsed: unknown = null;
    for (const candidate of candidates) {
        try {
            parsed = JSON.parse(candidate);
            break;
        } catch {
            // 尝试下一个候选片段
        }
    }
    if (!parsed) return null;

    const rawList = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { layers?: unknown }).layers)
          ? (parsed as { layers: unknown[] }).layers
          : null;
    if (!rawList || rawList.length === 0) return null;

    const fallback = buildFallbackLayerPlan(safeCount);
    const normalized: LayerSplitItem[] = [];
    for (let i = 0; i < safeCount; i++) {
        const entry = rawList[i] as Record<string, unknown> | undefined;
        const fb = fallback[i];
        if (!entry || typeof entry !== "object") {
            normalized.push({ ...fb, index: i + 1, elements: [...fb.elements] });
            continue;
        }
        const name = String(entry.name ?? entry.title ?? entry.label ?? "").trim().slice(0, 20) || fb.name;
        const rawNote = String(entry.note ?? entry.description ?? entry.content ?? entry.prompt ?? "").trim().slice(0, 200);
        const rawElements = entry.elements ?? entry.items ?? entry.tags;
        const elements = rawElements !== undefined
            ? normalizeElementsList(rawElements, fb.elements)
            : rawNote
              ? normalizeElementsList(rawNote, fb.elements)
              : [...fb.elements];
        // 如果原始字段已经拆成短词元素，就不把同一句话重复塞进可选补充栏。
        const description = rawElements !== undefined ? rawNote : "";
        const isBackground = typeof entry.isBackground === "boolean" ? entry.isBackground : i === 0;
        normalized.push({
            index: i + 1,
            name,
            elements,
            description,
            isBackground,
        });
    }
    return normalized;
}

function summarizeLayerContent(layer: LayerSplitItem): string {
    const parts: string[] = [];
    const tags = (layer.elements || []).map((s) => s.trim()).filter(Boolean);
    if (tags.length > 0) parts.push(tags.join("、"));
    const note = (layer.description || "").trim();
    if (note) parts.push(note);
    return parts.join("；");
}

/**
 * 为单个图层生成高像素对齐度 Prompt（与 SR gemini-nano-banana-3 实测探针口径对齐）。
 * 当 preferSolidBackdropForMatting 为 true（本机 Flow 线路）时，前景层要求纯净无纹理的高对比纯色隔离底，
 * 避免网页版模型画出假棋盘格，交由服务端自动接驳本机 GPU 抠图出真透明 PNG。
 */
export function buildLayerSplitPrompt(
    layer: LayerSplitItem,
    allLayers: LayerSplitItem[],
    options?: { preferSolidBackdropForMatting?: boolean },
): string {
    const selfSummary = summarizeLayerContent(layer);
    const others = allLayers
        .filter((item) => item.index !== layer.index)
        .map((item) => {
            const summary = summarizeLayerContent(item);
            return summary ? `${item.name}（${summary}）` : item.name;
        })
        .join("、");

    if (layer.isBackground) {
        return [
            `Generate ONLY the clean background plate (Layer ${layer.index}: ${layer.name}) from the reference image.`,
            selfSummary ? `Keep and reconstruct: ${selfSummary}.` : "Keep only the background environment.",
            others ? `Completely remove all foreground/midground elements belonging to other layers: ${others}.` : "Completely remove all foreground subjects, objects, and overlaid text.",
            "Seamlessly inpaint and reconstruct every occluded background area where foreground elements were removed.",
            "Strictly preserve the exact original canvas framing, camera perspective, aspect ratio, scale, lighting, and color tone pixel-for-pixel. Do not shift, zoom, crop, or restyle the scene.",
        ].join(" ");
    }

    if (options?.preferSolidBackdropForMatting) {
        return [
            `Extract ONLY Layer ${layer.index} (${layer.name}) from the reference image isolated on a completely flat, uniform, high-contrast solid backdrop (pure white #FFFFFF, or pure dark charcoal #111111 if the subject itself is white/light).`,
            selfSummary ? `Elements to keep in this layer: ${selfSummary}.` : `Keep only the elements belonging to "${layer.name}".`,
            others ? `Completely remove the original background and all elements belonging to other layers (${others}).` : "Completely remove the entire original background and all other unrelated elements.",
            "CRITICAL ALIGNMENT: Preserve the extracted elements' exact pixel position, scale, pose, proportions, lighting, and full-canvas framing 1:1 identical to the reference image so this layer composites back perfectly onto the original canvas. Do NOT recenter, rescale, or crop.",
            "The backdrop must be 100% uniform flat solid color with zero texture, zero gradient, zero cast shadow on the backdrop, and NEVER draw a checkerboard grid.",
        ].join(" ");
    }

    return [
        `Extract ONLY Layer ${layer.index} (${layer.name}) from the reference image onto a fully transparent background (4-channel RGBA PNG, alpha=0).`,
        selfSummary ? `Elements to keep in this layer: ${selfSummary}.` : `Keep only the elements belonging to "${layer.name}".`,
        others ? `Completely remove the background and all elements belonging to other layers (${others}), leaving those areas 100% transparent.` : "Completely remove the entire background and all other unrelated elements so they are 100% transparent.",
        "CRITICAL ALIGNMENT: Preserve the extracted elements' exact pixel position, scale, pose, proportions, lighting, and full-canvas framing 1:1 identical to the reference image so this layer composites back perfectly onto the original canvas. Do NOT recenter, rescale, or crop.",
        "Output clean anti-aliased and semi-transparent alpha edges (preserving fine hair, glass, mist, or translucent fabric). No solid white/black/colored backdrop, no drop shadow added onto the backdrop, and no fake checkerboard pattern.",
    ].join(" ");
}

/**
 * 剥离渠道前缀（如 `gateway::`、`user-xxx::`）和末尾括号渠道后缀（如 `（nano）`、`(SR)`），得到裸模型名。
 */
export function normalizeBareModelName(value: string | undefined): string {
    const raw = String(value || "").trim();
    if (!raw) return "";
    const withoutPrefix = raw.includes("::") ? raw.slice(raw.lastIndexOf("::") + 2) : raw;
    return withoutPrefix.replace(/\s*[（(][^）)]*[）)]\s*$/, "").trim().toLowerCase();
}

const SERIAL_FLOW_BARE_MODELS = new Set(["nano3", "nano2", "nano2-lite", "nano-pro", "image4"]);

/**
 * 纯函数判定：模型值或展示名是否属于本机 Flow（gflow）单并发串行线路。
 * 覆盖 `gateway::nano3（nano）`、`user-127.0.0.18010::nano3`、`nano3`、`label="banana-3"` 等全部写法。
 */
export function isSerialFlowModelValue(modelValue: string | undefined, optionLabel?: string): boolean {
    const raw = String(modelValue || "").trim().toLowerCase();
    if (!raw) return false;
    if (raw.includes("user-127.0.0.18010") || raw.includes("127.0.0.1:8010")) return true;
    const bare = normalizeBareModelName(modelValue);
    if (SERIAL_FLOW_BARE_MODELS.has(bare)) return true;
    const labelBare = normalizeBareModelName(optionLabel);
    return labelBare === "banana-3" || SERIAL_FLOW_BARE_MODELS.has(labelBare);
}

/**
 * 根据原图自然宽高推导出安全的比例串（夹在 1:3 ~ 3:1 内，避免触发 imageRatioLimit）。
 */
export function aspectRatioFromImageSize(width?: number, height?: number): string {
    const w = Math.round(Number(width) || 0);
    const h = Math.round(Number(height) || 0);
    if (!(w > 0 && h > 0)) return "auto";
    if (Math.max(w, h) / Math.min(w, h) > 3) return "auto";
    const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
    const g = gcd(w, h) || 1;
    return `${Math.round(w / g)}:${Math.round(h / g)}`;
}
