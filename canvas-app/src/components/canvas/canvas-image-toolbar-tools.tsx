import type { ReactNode } from "react";
import { Brush, Camera, Copy, FileCode2, FileText, Gem, Globe2, Grid2x2, Layers, Lock, LockOpen, Maximize2, Orbit, Paintbrush, Scissors, Sparkles, SunMedium, Upload, Wand2, ZoomIn } from "lucide-react";

import type { CanvasNodeData } from "@/types/canvas";
import i18n from "@/i18n";
import { ANONYMOUS_SCOPE, currentStorageScope, scopedKey } from "@/lib/storage-scope";

export type ImageNodeActionToolId = "copyPrompt" | "reversePrompt" | "replace" | "resize" | "maskEdit" | "imageEdit" | "crop" | "split" | "upscale" | "superResolve" | "matting" | "layerSplit" | "svgLayering" | "outpaint" | "angle" | "lighting" | "material" | "panorama" | "panoramaView" | "view";
export type ImageQuickToolId = "info" | "mark" | "delete" | "saveAsset" | "download" | ImageNodeActionToolId;

export type ImageToolHandlers = {
    onUpload: (node: CanvasNodeData) => void;
    onToggleFreeResize: (node: CanvasNodeData) => void;
    onMaskEdit: (node: CanvasNodeData) => void;
    onImageEdit: (node: CanvasNodeData) => void;
    onCrop: (node: CanvasNodeData) => void;
    onSplit: (node: CanvasNodeData) => void;
    onUpscale: (node: CanvasNodeData) => void;
    onSuperResolve: (node: CanvasNodeData) => void;
    onMatting: (node: CanvasNodeData) => void;
    onLayerSplit: (node: CanvasNodeData) => void;
    onSvgLayering: (node: CanvasNodeData) => void;
    onOutpaint: (node: CanvasNodeData) => void;
    onAngle: (node: CanvasNodeData) => void;
    onLighting: (node: CanvasNodeData) => void;
    onMaterial: (node: CanvasNodeData) => void;
    onPanorama: (node: CanvasNodeData) => void;
    onPanoramaView: (node: CanvasNodeData) => void;
    onViewImage: (node: CanvasNodeData) => void;
    onCopyPrompt: (node: CanvasNodeData) => void;
    onReversePrompt: (node: CanvasNodeData) => void;
};

export type ImageToolDefinition = {
    id: ImageNodeActionToolId;
    defaultVisible: boolean;
    label: string | ((node: CanvasNodeData) => string);
    title: string | ((node: CanvasNodeData) => string);
    icon: (node: CanvasNodeData) => ReactNode;
    active?: (node: CanvasNodeData) => boolean;
    run: (node: CanvasNodeData, handlers: ImageToolHandlers) => void;
};

// v9：「放大」默认隐藏（与超分功能重复，且放大只是 Canvas 插值不重建细节）。
// v10：新增「抠图」（去背景）。版本号变更会让浏览器里旧的工具栏配置失效并回到默认，
// 否则老用户的 localStorage 里没有 matting 这一项，新工具不会出现在工具栏上。
// v11：**默认集合收敛**为用户拍板的 9 项 —— 查看节点信息 / 移除节点 / 加入资产 / 下载图片 /
//      复制生成该图片提示词 / 创建反推提示词 / 裁剪并生成新节点 / AI 超分 / 去背景。
//      「替换图片、局部编辑、切图、查看大图」退出默认（仍可在「自定义快捷工具」里打开）。
//      ⚠️ **必须升版本号** —— 否则老用户 localStorage 里的旧 ids 会把新默认顶掉，改动对他们不生效。
// ⚠️ 「标记」（mark）只进 allIds、不进 defaultIds：它是**用户可以自己勾选**的可选工具，
//    默认不出现在工具栏上。**不要为它升版本号** —— 升版本会把老用户已有的自定义显隐整份打回默认
//    （2026-11-15 已踩过一次：自定义工具全丢）。只有「新工具要进默认集合」时才该升版本。
export const IMAGE_QUICK_TOOLS_STORAGE_KEY = "canvas-image-quick-tools-v14";

const defaultBaseToolIds: ImageQuickToolId[] = ["info", "mark", "saveAsset", "download"];

export const imageToolDefinitions: ImageToolDefinition[] = [
    {
        id: "copyPrompt",
        defaultVisible: true,
        label: () => i18n.t("canvas.imageTools.copyPrompt"),
        title: () => i18n.t("canvas.imageTools.copyPromptTitle"),
        icon: () => <Copy className="size-4" />,
        run: (node, handlers) => handlers.onCopyPrompt(node),
    },
    {
        id: "reversePrompt",
        defaultVisible: true,
        label: () => i18n.t("canvas.imageTools.reversePrompt"),
        title: () => i18n.t("canvas.imageTools.reversePromptTitle"),
        icon: () => <FileText className="size-4" />,
        run: (node, handlers) => handlers.onReversePrompt(node),
    },
    {
        id: "replace",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.replace"),
        title: () => i18n.t("canvas.imageTools.replace"),
        icon: () => <Upload className="size-4" />,
        run: (node, handlers) => handlers.onUpload(node),
    },
    {
        id: "resize",
        defaultVisible: false,
        label: (node) => i18n.t(node.metadata?.freeResize ? "canvas.imageTools.free" : "canvas.imageTools.locked"),
        title: (node) => i18n.t(node.metadata?.freeResize ? "canvas.imageTools.lockTitle" : "canvas.imageTools.freeTitle"),
        icon: (node) => (node.metadata?.freeResize ? <LockOpen className="size-4" /> : <Lock className="size-4" />),
        active: (node) => Boolean(node.metadata?.freeResize),
        run: (node, handlers) => handlers.onToggleFreeResize(node),
    },
    {
        id: "maskEdit",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.mask"),
        title: () => i18n.t("canvas.imageTools.maskTitle"),
        icon: () => <Brush className="size-4" />,
        run: (node, handlers) => handlers.onMaskEdit(node),
    },
    {
        id: "crop",
        defaultVisible: true,
        label: () => i18n.t("canvas.imageTools.crop"),
        title: () => i18n.t("canvas.imageTools.cropTitle"),
        icon: () => <Scissors className="size-4" />,
        run: (node, handlers) => handlers.onCrop(node),
    },
    {
        // 「编辑图片」= 内嵌 Filerobot 编辑器（裁剪/旋转/滤镜/标注/马赛克/水印/缩放）。
        // 与 mark 同规矩：**只进 allIds、不进默认集合、不升 storageKey 版本** ——
        // 它是可选项，由用户在「自定义快捷工具」里自己勾，升版本会把老用户的自定义整份打回默认。
        id: "imageEdit",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.imageEdit"),
        title: () => i18n.t("canvas.imageTools.imageEditTitle"),
        icon: () => <Paintbrush className="size-4" />,
        run: (node, handlers) => handlers.onImageEdit(node),
    },
    {
        id: "split",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.split"),
        title: () => i18n.t("canvas.imageTools.splitTitle"),
        icon: () => <Grid2x2 className="size-4" />,
        run: (node, handlers) => handlers.onSplit(node),
    },
    {
        id: "upscale",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.upscale"),
        title: () => i18n.t("canvas.imageTools.upscaleTitle"),
        icon: () => <ZoomIn className="size-4" />,
        run: (node, handlers) => handlers.onUpscale(node),
    },
    {
        id: "superResolve",
        defaultVisible: true,
        label: () => i18n.t("canvas.imageTools.superResolve"),
        title: () => i18n.t("canvas.imageTools.superResolveTitle"),
        icon: () => <Sparkles className="size-4" />,
        run: (node, handlers) => handlers.onSuperResolve(node),
    },
    {
        id: "matting",
        defaultVisible: true,
        label: () => i18n.t("canvas.imageTools.matting"),
        title: () => i18n.t("canvas.imageTools.mattingTitle"),
        icon: () => <Wand2 className="size-4" />,
        run: (node, handlers) => handlers.onMatting(node),
    },
    {
        // 分层 PNG（2026-12-14）：按需在「自定义快捷工具」中勾选，不升 v12 保留老用户自定义；
        // 「更多」按钮挂新工具小红点引导发现，点开设置后消失。
        id: "layerSplit",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.layerSplit"),
        title: () => i18n.t("canvas.imageTools.layerSplitTitle"),
        icon: () => <Layers className="size-4" />,
        run: (node, handlers) => handlers.onLayerSplit(node),
    },
    {
        // 可编辑 SVG（可选工具）：不升 v12 版本号，保留老用户自定义工具栏布局；
        // 「更多」按钮小红点提示新工具。
        id: "svgLayering",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.svgLayering"),
        title: () => i18n.t("canvas.imageTools.svgLayeringTitle"),
        icon: () => <FileCode2 className="size-4" />,
        run: (node, handlers) => handlers.onSvgLayering(node),
    },
    {
        // 扩图（2026-11-19）：向画面外扩展。默认上图；老用户靠 storageKey 升 v12 追加式迁移拿到。
        id: "outpaint",
        defaultVisible: true,
        label: () => i18n.t("canvas.editors.outpaintTitle"),
        title: () => i18n.t("canvas.editors.outpaintTitle"),
        icon: () => <Maximize2 className="size-4" />,
        run: (node, handlers) => handlers.onOutpaint(node),
    },
    {
        id: "angle",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.angle"),
        title: () => i18n.t("canvas.imageTools.angleTitle"),
        icon: () => <Camera className="size-4" />,
        run: (node, handlers) => handlers.onAngle(node),
    },
    {
        // 「AI 打光」「全景图」与 angle 同批加入。defaultVisible 保持 false：
        // 默认 9 项集合是用户拍板的收敛结果，新工具一律进「自定义快捷工具」让用户自己挑，
        // 因此 IMAGE_QUICK_TOOLS_STORAGE_KEY 不升版本（升版本会把老用户自定义的显隐整个打回默认）。
        id: "lighting",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.lighting"),
        title: () => i18n.t("canvas.imageTools.lightingTitle"),
        icon: () => <SunMedium className="size-4" />,
        run: (node, handlers) => handlers.onLighting(node),
    },
    {
        id: "material",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.material"),
        title: () => i18n.t("canvas.imageTools.materialTitle"),
        icon: () => <Gem className="size-4" />,
        run: (node, handlers) => handlers.onMaterial(node),
    },
    {
        id: "panorama",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.panorama"),
        title: () => i18n.t("canvas.imageTools.panoramaTitle"),
        icon: () => <Globe2 className="size-4" />,
        run: (node, handlers) => handlers.onPanorama(node),
    },
    {
        // 全景查看器：对任意图片节点可用（球面/柱面贴图查看 + 16:9 截图落节点）。
        // 对非全景图会变形，是否好用由用户自己判断，故默认不进快捷工具栏。
        id: "panoramaView",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.panoramaView"),
        title: () => i18n.t("canvas.imageTools.panoramaViewTitle"),
        icon: () => <Orbit className="size-4" />,
        run: (node, handlers) => handlers.onPanoramaView(node),
    },
    {
        id: "view",
        defaultVisible: false,
        label: () => i18n.t("canvas.imageTools.view"),
        title: () => i18n.t("canvas.imageTools.viewTitle"),
        icon: () => <Maximize2 className="size-4" />,
        run: (node, handlers) => handlers.onViewImage(node),
    },
];

export const defaultImageQuickToolIds: ImageQuickToolId[] = [...defaultBaseToolIds, ...imageToolDefinitions.filter((tool) => tool.defaultVisible).map((tool) => tool.id)];

export function buildImageToolbarTools(node: CanvasNodeData, handlers: ImageToolHandlers) {
    return imageToolDefinitions.map((tool) => ({
        id: tool.id,
        label: resolveToolText(tool.label, node),
        title: resolveToolText(tool.title, node),
        icon: tool.icon(node),
        active: tool.active?.(node),
        onClick: () => tool.run(node, handlers),
    }));
}

// —— 节点快捷工具通用配置（2026-10-25）——
// 文本/视频/音频节点与图片节点共用同一套「自定义快捷工具」机制（同一个设置弹窗、同样的 ids+showLabels）。
// 各类型的工具 id 集不同，**各自独立存储**（图片沿用上面的 v11 存量键，老用户自定义保留）。
// 文本/视频/音频的默认集合 = 该类型全部工具（保持既有可见性，不藏功能），只把「显示按钮文字」默认关掉 —— 对齐图片节点。
// 「标记」（mark）只列进 allIds：出现在「自定义快捷工具」弹窗里，由用户自己勾选后才上工具栏。
export type NodeQuickToolsConfig = {
    ids: string[];
    showLabels: boolean;
};

export type NodeQuickToolsScope = {
    storageKey: string;
    /** 该类型工具栏上可配置的全部工具 id（不含 retry/uploadImage 这类状态型工具）。 */
    allIds: string[];
    defaultIds: string[];
    /** 升版本迁移时，向已存 ids 追加这些新默认工具（不删任何已有项；用户手动移除后不再补回）。 */
    migrateAppendIds?: string[];
    /** 兼容回退的最低历史版本号（高于旧键版本号时不继承旧键，用于重置默认集合）。 */
    minLegacyVersion?: number;
};

export const IMAGE_QUICK_TOOLS_SCOPE: NodeQuickToolsScope = {
    storageKey: IMAGE_QUICK_TOOLS_STORAGE_KEY,
    minLegacyVersion: 14,
    allIds: ["info", "mark", "delete", "saveAsset", "download", ...imageToolDefinitions.map((tool) => tool.id)],
    defaultIds: defaultImageQuickToolIds,
};

/** 图片悬停工具栏「更多」按钮的新增工具小红点版本号；每次新增非默认可选工具时更新此版本号即可再次提醒。 */
export const IMAGE_TOOLBAR_NEW_TOOLS_SEEN_KEY = "canvas-image-toolbar-new-tools-seen";
export const IMAGE_TOOLBAR_NEW_TOOLS_VERSION = "2026-12-19-svg-layering";
export const IMAGE_TOOLBAR_NEW_TOOL_IDS: readonly string[] = ["svgLayering"];

export function hasUnseenImageToolbarTools(): boolean {
    if (typeof window === "undefined") return false;
    try {
        return window.localStorage.getItem(IMAGE_TOOLBAR_NEW_TOOLS_SEEN_KEY) !== IMAGE_TOOLBAR_NEW_TOOLS_VERSION;
    } catch {
        return false;
    }
}

export function markImageToolbarToolsSeen(): void {
    if (typeof window === "undefined") return;
    try {
        window.localStorage.setItem(IMAGE_TOOLBAR_NEW_TOOLS_SEEN_KEY, IMAGE_TOOLBAR_NEW_TOOLS_VERSION);
    } catch {
        // 隐私模式或存储受限时静默忽略
    }
}

// 与 canvas-node-hover-toolbar 里各类型 nodeToolbarTools 实际产出的 id 一一对应，两边改一边要同步。
export const TEXT_QUICK_TOOLS_SCOPE: NodeQuickToolsScope = {
    storageKey: "canvas-text-quick-tools-v1",
    allIds: ["info", "mark", "delete", "saveAsset", "generateImage", "decreaseFont", "increaseFont"],
    defaultIds: ["info", "delete", "saveAsset", "generateImage", "decreaseFont", "increaseFont"],
};

export const VIDEO_QUICK_TOOLS_SCOPE: NodeQuickToolsScope = {
    storageKey: "canvas-video-quick-tools-v2",
    minLegacyVersion: 2,
    allIds: ["info", "mark", "delete", "saveAsset", "download", "edit", "uploadVideo", "captureFrame", "trimVideo", "extractAudio", "analyzeShots"],
    defaultIds: ["info", "mark", "saveAsset", "download", "captureFrame", "trimVideo", "extractAudio", "analyzeShots"],
};

export const AUDIO_QUICK_TOOLS_SCOPE: NodeQuickToolsScope = {
    storageKey: "canvas-audio-quick-tools-v1",
    allIds: ["info", "mark", "delete", "saveAsset", "download", "trimAudio", "uploadAudio"],
    defaultIds: ["info", "delete", "saveAsset", "download", "trimAudio", "uploadAudio"],
};

// 组 / 生成配置节点此前没有快捷工具配置；为了让「标记」在这两类节点上同样是「可在更多里勾选」，
// 这里给它们各开一个 scope。defaultIds = 现有工具，mark 只进 allIds（默认不上工具栏）。
export const GROUP_QUICK_TOOLS_SCOPE: NodeQuickToolsScope = {
    storageKey: "canvas-group-quick-tools-v1",
    allIds: ["info", "mark", "ungroup", "delete"],
    defaultIds: ["info", "ungroup", "delete"],
};

export const CONFIG_QUICK_TOOLS_SCOPE: NodeQuickToolsScope = {
    storageKey: "canvas-config-quick-tools-v1",
    allIds: ["info", "mark", "config", "delete"],
    defaultIds: ["info", "config", "delete"],
};

export const ALL_NODE_QUICK_TOOL_SCOPES: NodeQuickToolsScope[] = [
    IMAGE_QUICK_TOOLS_SCOPE,
    TEXT_QUICK_TOOLS_SCOPE,
    VIDEO_QUICK_TOOLS_SCOPE,
    AUDIO_QUICK_TOOLS_SCOPE,
    GROUP_QUICK_TOOLS_SCOPE,
    CONFIG_QUICK_TOOLS_SCOPE,
];

export type QuickToolsChangeSource = "local" | "sync";
type QuickToolsChangeListener = (source: QuickToolsChangeSource) => void;
const quickToolsListeners = new Set<QuickToolsChangeListener>();

/** 订阅节点快捷工具配置变化（local=用户主动保存需上传，sync=账号切换/拉取/登出仅刷新 UI）。 */
export function subscribeQuickToolsChange(listener: QuickToolsChangeListener): () => void {
    quickToolsListeners.add(listener);
    return () => {
        quickToolsListeners.delete(listener);
    };
}

export function notifyQuickToolsChange(source: QuickToolsChangeSource = "local"): void {
    quickToolsListeners.forEach((listener) => listener(source));
}

export function readNodeQuickToolsConfig(scope: NodeQuickToolsScope, value: unknown): NodeQuickToolsConfig {
    if (Array.isArray(value)) return { ids: scope.allIds.filter((id) => value.includes(id)), showLabels: false };
    if (!value || typeof value !== "object") return { ids: scope.defaultIds, showLabels: false };
    const data = value as Partial<NodeQuickToolsConfig>;
    return {
        ids: Array.isArray(data.ids) ? scope.allIds.filter((id) => (data.ids as string[]).includes(id)) : scope.defaultIds,
        showLabels: data.showLabels === true,
    };
}

/**
 * 读取某类节点的快捷工具配置（按当前登录账号作用域隔离）。
 *
 * 升版本（storageKey 里的 `-vN`）的本意是让新默认集合生效，代价是老用户的自定义被整份弃用 ——
 * 2026-11-15 用户反馈「自定义工具不见了」，起因就是给新工具升了版本号。所以这里加一层**只读兜底**：
 * 当前版本的键不存在时，扫描**同一账号作用域下同系列的所有版本**，取版本号最大的那份沿用
 * （若 scope 设置了 `minLegacyVersion`，低于该版本的旧键不继承）。
 * 不回写 —— 用户下次在弹窗里保存时才落到当前键上。
 * ⚠️ 当前账号作用域下若无记录，不会回退读取未加后缀的浏览器级旧键，避免换号串号。
 */
export function readStoredQuickToolsConfig(scope: NodeQuickToolsScope): NodeQuickToolsConfig {
    if (typeof window === "undefined") return { ids: scope.defaultIds, showLabels: false };
    const key = scopedKey(scope.storageKey);
    const direct = window.localStorage.getItem(key);
    if (direct) {
        try {
            return readNodeQuickToolsConfig(scope, JSON.parse(direct) as unknown);
        } catch {
            // 坏数据（解析失败）直接清掉回默认，别让一个坏键永久卡住该类型的工具栏。
            window.localStorage.removeItem(key);
        }
    }
    const legacy = findNewestQuickToolsValue(scope.storageKey, scope.minLegacyVersion);
    if (legacy === undefined) return { ids: scope.defaultIds, showLabels: false };
    const migrated = readNodeQuickToolsConfig(scope, legacy);
    // 升版本迁移：向已存 ids 追加新默认工具，不删任何已有项（用户手动移除后保存到新键，就不再补回）。
    if (scope.migrateAppendIds?.length) {
        const seen = new Set(migrated.ids);
        const ids = [...migrated.ids];
        for (const id of scope.migrateAppendIds) {
            if (!seen.has(id) && scope.allIds.includes(id)) {
                ids.push(id);
                seen.add(id);
            }
        }
        return { ids, showLabels: migrated.showLabels };
    }
    return migrated;
}

/** 写入当前账号作用域下的快捷工具配置并触发 UI 刷新与同步上传。 */
export function writeStoredQuickToolsConfig(scope: NodeQuickToolsScope, config: NodeQuickToolsConfig): void {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(scopedKey(scope.storageKey), JSON.stringify(config));
    notifyQuickToolsChange("local");
}

export type StoredQuickToolsMap = Record<string, NodeQuickToolsConfig>;

/** 导出当前账号已显式自定义过的快捷工具配置（未保存过的类型不写入，保留随系统默认演进的能力）。 */
export function exportQuickToolsMap(scopes: readonly NodeQuickToolsScope[] = ALL_NODE_QUICK_TOOL_SCOPES): StoredQuickToolsMap {
    const result: StoredQuickToolsMap = {};
    if (typeof window === "undefined") return result;
    for (const scope of scopes) {
        const raw = window.localStorage.getItem(scopedKey(scope.storageKey));
        if (!raw) continue;
        try {
            result[scope.storageKey] = readNodeQuickToolsConfig(scope, JSON.parse(raw) as unknown);
        } catch {
            /* 忽略损坏项 */
        }
    }
    return result;
}

/** 用服务端拉回的账号快捷工具快照覆盖当前账号本地缓存（不触发回传）。 */
export function applySyncedQuickToolsMap(
    data: unknown,
    scopes: readonly NodeQuickToolsScope[] = ALL_NODE_QUICK_TOOL_SCOPES,
): void {
    if (typeof window === "undefined" || currentStorageScope() === ANONYMOUS_SCOPE) return;
    const record = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
    if (!record) return;
    for (const scope of scopes) {
        const key = scopedKey(scope.storageKey);
        if (Object.prototype.hasOwnProperty.call(record, scope.storageKey) && record[scope.storageKey] != null) {
            const normalized = readNodeQuickToolsConfig(scope, record[scope.storageKey]);
            window.localStorage.setItem(key, JSON.stringify(normalized));
        } else {
            window.localStorage.removeItem(key);
        }
    }
    notifyQuickToolsChange("sync");
}

/** 找同一账号作用域下、同系列（`前缀-vN`）里版本号最大的一份存量配置（排除当前 key 本身）。 */
function findNewestQuickToolsValue(storageKey: string, minLegacyVersion = 0): unknown {
    const match = /^(.*)-v(\d+)$/.exec(storageKey);
    if (!match) return undefined;
    const base = match[1];
    const scope = currentStorageScope();
    const suffix = scope === ANONYMOUS_SCOPE ? "" : `::${scope}`;
    const currentKey = scopedKey(storageKey, scope);
    let bestVersion = minLegacyVersion - 1;
    let bestValue: string | null = null;
    for (let index = 0; index < window.localStorage.length; index += 1) {
        const key = window.localStorage.key(index);
        if (!key || key === currentKey) continue;
        let rawBaseKey = key;
        if (suffix) {
            if (!key.endsWith(suffix)) continue;
            rawBaseKey = key.slice(0, -suffix.length);
        } else if (key.includes("::")) {
            continue;
        }
        const found = /^(.*)-v(\d+)$/.exec(rawBaseKey);
        if (!found || found[1] !== base) continue;
        const version = Number(found[2]);
        if (version <= bestVersion) continue;
        const value = window.localStorage.getItem(key);
        if (!value) continue;
        bestVersion = version;
        bestValue = value;
    }
    if (!bestValue) return undefined;
    try {
        return JSON.parse(bestValue) as unknown;
    } catch {
        return undefined;
    }
}

function resolveToolText(value: string | ((node: CanvasNodeData) => string), node: CanvasNodeData) {
    return typeof value === "function" ? value(node) : value;
}
