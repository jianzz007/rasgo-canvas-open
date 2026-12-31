import type { ReferenceImage } from "@/types/image";

import i18n from "@/i18n";
import { buildGlobalImageLabelMap } from "@/lib/canvas/canvas-resource-references";
import { useAgentStore } from "@/stores/use-agent-store";

export function imageReferenceLabel(index: number) {
    return i18n.t("imageReferences.label", { index: index + 1 });
}

/**
 * 兜底重写（2026-10-29）：把提示词里误写的「画布全局 @图N」重写成该节点参考序的 @图K。
 *
 * 背景：两套「图N」编号体系同形不同义——全局编号（composer @ 菜单 / agent 引用清单）按全画布
 * 资源排 1..M；节点自身编号（本函数注入的「参考图片编号」前缀）按该节点连线参考排 1..K。
 * 模型偶尔把全局编号写进节点提示词（实测 @图24空地/@图47女主），上游按前缀对号时指向空无一物。
 *
 * 只动「越界」的 @图N（N > 参考图总数 K）且全局第 N 张图恰在本节点参考列表里——
 * 1..K 范围内的编号假定模型写的是节点自身编号，一律不碰，避免把写对的提示词改错；
 * 全局编号解析不到参考列表里的图时同样原样保留。纯函数，globalImageNumberByNodeId 由调用方给
 * （生产路径用 currentGlobalImageNumbers() 从画布快照取），便于单测。
 */
export function remapGlobalImageMentions(prompt: string, references: ReferenceImage[], globalImageNumberByNodeId: Map<string, number>) {
    if (!prompt.includes("@图") || !references.length) return prompt;
    const ownIndexByGlobal = new Map<number, number>();
    references.forEach((reference, index) => {
        const global = globalImageNumberByNodeId.get(reference.id);
        if (global) ownIndexByGlobal.set(global, index + 1);
    });
    if (!ownIndexByGlobal.size) return prompt;
    return prompt.replace(/@图(?:片)?\s*(\d{1,4})/g, (match, num: string) => {
        const n = Number(num);
        if (n <= references.length) return match;
        const own = ownIndexByGlobal.get(n);
        return own ? `@图${own}` : match;
    });
}

function currentGlobalImageNumbers() {
    return buildGlobalImageLabelMap(useAgentStore.getState().canvasContext?.snapshot.nodes || []);
}

/** 用当前画布快照做全局 @图N 兜底重写（供生成流程在拼参考图后、请求与落库前调用）。 */
export function remapPromptWithCurrentCanvas(prompt: string, references: ReferenceImage[]) {
    if (!prompt.includes("@图") || !references.length) return prompt;
    return remapGlobalImageMentions(prompt, references, currentGlobalImageNumbers());
}

export function buildImageReferencePromptText(prompt: string, references: ReferenceImage[]) {
    const text = remapPromptWithCurrentCanvas(prompt, references).trim();
    if (!references.length) return text;
    const labels = references.map((_, index) => imageReferenceLabel(index));
    return i18n.t("imageReferences.promptPrefix", { labels: labels.join(i18n.t("imageReferences.separator")), prompt: text });
}

// 「参考图片编号：图1、图2…」前缀（不带 prompt 部分）。requestEdit 内置同样前缀；
// 视频/文本等自行组装请求的链路用它在生成前注入，让模型理解提示词中的「图N」引用。
export function buildImageReferenceLabelsPrefix(references: ReferenceImage[]) {
    if (!references.length) return "";
    const labels = references.map((_, index) => imageReferenceLabel(index));
    return i18n.t("imageReferences.promptPrefix", { labels: labels.join(i18n.t("imageReferences.separator")), prompt: "" }).trimEnd();
}

// 幂等注入：已有编号前缀（含 buildImageReferencePromptText 产物）时不重复添加。
// 重写先于幂等判断：存量带前缀的提示词（重试链路）里的全局 @图N 也要被纠正。
export function withImageReferenceLabels(prompt: string, references: ReferenceImage[]) {
    const remapped = remapPromptWithCurrentCanvas(prompt, references);
    const prefix = buildImageReferenceLabelsPrefix(references);
    if (!prefix) return prompt;
    const text = remapped.trim();
    if (!text || text.includes("参考图片编号：") || text.includes("Reference image labels:")) return remapped;
    return `${prefix}\n\n${text}`;
}
