import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";
import type { Prompt } from "@/services/api/prompts";
import type { Asset, ImageAsset, VideoAsset } from "@/stores/use-asset-store";
import { useImageWorkbenchStore } from "@/stores/use-image-workbench-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";

import type { SmartToolId } from "@/lib/tools/smart-tools-registry";
import type { SmartToolImageRef } from "@/lib/tools/smart-tools-runner";

export const DASHBOARD_SWITCH_VIEW_EVENT = "rasgo:dashboard-switch-view";
export const SMART_TOOLS_HANDOFF_EVENT = "rasgo:smart-tools-handoff";

export type DashboardTargetView = "image" | "video" | "tools" | "prompts" | "skills" | "assets" | "create";

export type SmartToolsHandoffDetail = {
    toolId?: SmartToolId;
    image: SmartToolImageRef;
};

const IMAGE_KEY_PREFIX = "image:";
const MEDIA_KEY_PREFIXES = ["file:", "video:", "audio:", "asset-video:"];

function stripMediaKeyPrefix(storageKey: string): string {
    for (const prefix of MEDIA_KEY_PREFIXES) {
        if (storageKey.startsWith(prefix)) return storageKey.slice(prefix.length);
    }
    return storageKey;
}

/**
 * 同步推导资产用于列表展示的地址（应对多端同步后 `dataUrl`/`url` 为空串、仅存 `storageKey` 的情况）。
 */
export function resolveAssetDisplayImageUrl(asset: Asset): string {
    if (asset.coverUrl) return asset.coverUrl;
    if (asset.kind === "image") {
        if (asset.data.dataUrl) return asset.data.dataUrl;
        if (asset.data.storageKey?.startsWith(IMAGE_KEY_PREFIX)) {
            const id = asset.data.storageKey.slice(IMAGE_KEY_PREFIX.length).trim();
            if (id) return `/api/fs/raw/${id}`;
        }
    }
    return "";
}

export function resolveAssetDisplayVideoUrl(asset: VideoAsset): string {
    if (asset.data.url) return asset.data.url;
    if (asset.data.storageKey) {
        const id = stripMediaKeyPrefix(asset.data.storageKey).trim();
        if (id) return `/api/fs/raw/${id}`;
    }
    return "";
}

/**
 * 异步解析资产的完整原文件地址（供高清预览、下载及送入生图工作台参考图）。
 */
export async function resolveAssetOriginalUrl(asset: ImageAsset | VideoAsset): Promise<string> {
    if (asset.kind === "video") {
        return (
            asset.data.url ||
            (asset.data.storageKey ? await resolveMediaUrl(asset.data.storageKey, resolveAssetDisplayVideoUrl(asset)) : "")
        );
    }
    return (
        asset.data.dataUrl ||
        (asset.data.storageKey ? await resolveImageUrl(asset.data.storageKey, resolveAssetDisplayImageUrl(asset)) : "") ||
        asset.coverUrl ||
        ""
    );
}

/**
 * 在首页内嵌同上下文时通过自定义事件切到生图工作台；独立路由访问时跳转到 `/image`。
 */
export function switchToImageWorkbench(navigate: (to: string) => void) {
    if (typeof window !== "undefined" && window.location.pathname === "/") {
        window.dispatchEvent(new CustomEvent<DashboardTargetView>(DASHBOARD_SWITCH_VIEW_EVENT, { detail: "image" }));
        return;
    }
    navigate("/image");
}

export function switchToSkillCenter(navigate: (to: string) => void) {
    if (typeof window !== "undefined" && window.location.pathname === "/") {
        window.dispatchEvent(new CustomEvent<DashboardTargetView>(DASHBOARD_SWITCH_VIEW_EVENT, { detail: "skills" }));
        return;
    }
    navigate("/skills");
}

export function switchToSmartTools(navigate: (to: string) => void, handoff?: SmartToolsHandoffDetail) {
    if (typeof window !== "undefined") {
        if (window.location.pathname === "/") {
            window.dispatchEvent(new CustomEvent<DashboardTargetView>(DASHBOARD_SWITCH_VIEW_EVENT, { detail: "tools" }));
        } else {
            navigate("/tools");
        }
        if (handoff) {
            window.setTimeout(() => {
                window.dispatchEvent(new CustomEvent<SmartToolsHandoffDetail>(SMART_TOOLS_HANDOFF_EVENT, { detail: handoff }));
            }, 60);
        }
    } else {
        navigate("/tools");
    }
}

/**
 * 将提示词填入生图工作台并跳转过去。
 */
export function sendPromptToImageWorkbench(promptText: string, navigate: (to: string) => void) {
    const text = promptText.trim();
    if (!text) return false;
    useImageWorkbenchStore.getState().setPrompt(text);
    switchToImageWorkbench(navigate);
    return true;
}

/** 是否为视频类提示词（PromptCard / PromptDetailDialog / 灵感区 / 提示词库共用同一判定）。 */
export function isVideoPrompt(prompt: Pick<Prompt, "videoUrl" | "imageMode">): boolean {
    return Boolean(prompt.videoUrl || prompt.imageMode === "video");
}

/**
 * 在首页内嵌同上下文时通过自定义事件切到视频工作台；独立路由访问时跳转到 `/video`。
 */
export function switchToVideoWorkbench(navigate: (to: string) => void) {
    if (typeof window !== "undefined" && window.location.pathname === "/") {
        window.dispatchEvent(new CustomEvent<DashboardTargetView>(DASHBOARD_SWITCH_VIEW_EVENT, { detail: "video" }));
        return;
    }
    navigate("/video");
}

/**
 * 将提示词填入视频工作台并跳转过去：走视频页既有的 videoCommand 通道（run=false 只填不生成，
 * 视频页挂载/已挂载时按 nonce 消费一次并 clear）。
 */
export function sendPromptToVideoWorkbench(promptText: string, navigate: (to: string) => void) {
    const text = promptText.trim();
    if (!text) return false;
    useWorkbenchAgentStore.getState().dispatchVideo({ prompt: text, run: false });
    switchToVideoWorkbench(navigate);
    return true;
}

/**
 * 将图片资产作为参考图送入生图工作台并立即切换视图（上传走 store 后台队列）。
 */
export async function sendImageAssetToWorkbench(asset: ImageAsset, navigate: (to: string) => void): Promise<boolean> {
    const url = await resolveAssetOriginalUrl(asset);
    if (!url) return false;
    void useImageWorkbenchStore.getState().addReferenceFromAsset({ title: asset.title, dataUrl: url });
    switchToImageWorkbench(navigate);
    return true;
}

/**
 * 构建已收藏提示词索引：同时按 `metadata.promptId` 与正文内容建立映射，便于 O(1) 判定是否已入库。
 */
export function buildSavedPromptMap(assets: Asset[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const asset of assets) {
        if (asset.kind !== "text") continue;
        const promptId = typeof asset.metadata?.promptId === "string" ? asset.metadata.promptId : "";
        if (promptId && !map.has(`id:${promptId}`)) {
            map.set(`id:${promptId}`, asset.id);
        }
        const trimmed = asset.data.content.trim();
        if (trimmed && !map.has(`content:${trimmed}`)) {
            map.set(`content:${trimmed}`, asset.id);
        }
    }
    return map;
}

export function findSavedPromptAssetId(savedMap: Map<string, string>, prompt: Pick<Prompt, "id" | "prompt">): string | undefined {
    return savedMap.get(`id:${prompt.id}`) || savedMap.get(`content:${prompt.prompt.trim()}`);
}
