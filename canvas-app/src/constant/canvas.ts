import i18n from "@/i18n";
import { CanvasNodeType } from "@/types/canvas";
import type { CanvasNodeMetadata } from "@/types/canvas";
import { getNodeSpec as getRegistryNodeSpec } from "@/lib/canvas/node-registry";

type CanvasNodeSpec = {
    width: number;
    height: number;
    title: string;
    metadata?: CanvasNodeMetadata;
};

export const NODE_DEFAULT_SIZE = {
    [CanvasNodeType.Image]: { width: 340, height: 240, get title() { return i18n.t("canvas.nodeTypes.image"); } },
    [CanvasNodeType.Text]: { width: 340, height: 240, get title() { return i18n.t("canvas.nodeTypes.text"); } },
    [CanvasNodeType.Config]: { width: 340, height: 240, get title() { return i18n.t("canvas.nodeTypes.config"); } },
    [CanvasNodeType.Video]: { width: 420, height: 236, get title() { return i18n.t("canvas.nodeTypes.video"); } },
    [CanvasNodeType.Audio]: { width: 340, height: 120, get title() { return i18n.t("canvas.nodeTypes.audio"); } },
    [CanvasNodeType.Group]: { width: 760, height: 480, get title() { return i18n.t("canvas.nodeTypes.group"); } },
    [CanvasNodeType.BatchTable]: { width: 780, height: 468, title: "批量创作表" },
    [CanvasNodeType.CharacterCard]: { width: 340, height: 448, title: "主体角色卡" },
    [CanvasNodeType.Storyboard]: { width: 860, height: 520, title: "分镜脚本表" },
} satisfies Record<CanvasNodeType, { width: number; height: number; title: string }>;

export const NODE_SPECS = {
    [CanvasNodeType.Image]: {
        width: 340, height: 240, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Image].title; },
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Text]: {
        width: 340, height: 240, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Text].title; },
        metadata: { content: "", status: "idle", fontSize: 14 },
    },
    [CanvasNodeType.Config]: {
        width: 340, height: 240, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Config].title; },
        metadata: { content: "", status: "idle", generationMode: "image" },
    },
    [CanvasNodeType.Video]: {
        width: 420, height: 236, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Video].title; },
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Audio]: {
        width: 340, height: 120, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Audio].title; },
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Group]: {
        width: 760, height: 480, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Group].title; },
        metadata: { status: "idle" },
    },
    [CanvasNodeType.BatchTable]: {
        width: 840,
        height: 520,
        title: "批量创作表",
        metadata: {
            status: "idle",
            size: "3:4",
            batchTemplate: "基于参考主体保持细节不变，呈现{{变量}}场景下的商业棚拍主图",
            batchRows: [
                { id: "row-1", variable: "清晨阳光石材台面", status: "idle" },
                { id: "row-2", variable: "极简浅灰棚拍光影", status: "idle" },
            ],
        },
    },
    [CanvasNodeType.CharacterCard]: {
        width: 340,
        height: 448,
        title: "主体角色卡",
        metadata: {
            status: "idle",
            characterProfile: {
                roleType: "character",
                name: "主角设定",
                appearance: "",
                voiceNote: "",
                images: [],
            },
        },
    },
    [CanvasNodeType.Storyboard]: {
        width: 900,
        height: 560,
        title: "分镜脚本表",
        metadata: {
            status: "idle",
            size: "16:9",
            storyboardScene: "未命名场次",
            storyboardRows: [
                { id: "shot-1", shotNumber: "S01", shotSize: "全景", durationSec: 5, prompt: "", dialogue: "", characterNodeIds: [], frameStatus: "idle" },
                { id: "shot-2", shotNumber: "S02", shotSize: "中景", durationSec: 5, prompt: "", dialogue: "", characterNodeIds: [], frameStatus: "idle" },
                { id: "shot-3", shotNumber: "S03", shotSize: "特写", durationSec: 5, prompt: "", dialogue: "", characterNodeIds: [], frameStatus: "idle" },
            ],
        },
    },
} satisfies Record<CanvasNodeType, CanvasNodeSpec>;

// Return built-in specs directly and resolve plugin types from the registry.
export function getNodeSpec(type: string) {
    if ((Object.values(CanvasNodeType) as string[]).includes(type)) return NODE_SPECS[type as CanvasNodeType];
    const spec = getRegistryNodeSpec(type);
    return { width: spec.width, height: spec.height, title: spec.title, metadata: spec.metadata };
}
