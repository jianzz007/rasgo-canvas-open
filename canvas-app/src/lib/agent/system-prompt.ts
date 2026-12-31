import type { CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import i18n from "@/i18n";

/**
 * 画布模型（Web Agent）系统提示词：角色 + 工具使用规范。
 * 不含任何私有知识；画布概要由 snapshotSummary 动态注入。
 */
export function buildCanvasSystemPrompt(): string {
    return [
        i18n.t("agent.web.systemPrompt.role"),
        "",
        i18n.t("agent.web.systemPrompt.rules"),
    ].join("\n");
}

/** 生图相关语境检测：命中时附加条件式设计规范（仅当模型确认需生图时生效，不强制生图）。 */
export function isImageRequest(text: string): boolean {
    // 中文显式生图 / 设计语境
    if (/海报|封面|头像|壁纸|插图|插画|主图|产品图|背景图|横幅|banner|图标|logo|生图|画一|画个|画只|绘制|设计一|设计个|生成.{0,12}(图|logo|海报|封面)/i.test(text)) return true;
    // 英文生图 / 改图语境
    if (/\b(generate|create|draw|design|paint|render|illustrate|restyle|inpaint|make)\b.{0,24}\b(image|photo|poster|cover|avatar|wallpaper|illustration|logo|icon|banner|picture|artwork)\b/i.test(text)) return true;
    // 改图指令（对已有图迭代，同样需要「只改差异项」原则）
    if (/换成|改(背景|配色|颜色|风格|构图|一下)|重画|重绘|换风格|加上|去掉|把.{1,12}(改|换|去|加)/i.test(text)) return true;
    if (/\b(change|replace|remove|add|turn|make)\b.{0,24}\b(background|color|style|lighting|composition)\b/i.test(text)) return true;
    // 短确认语（「直接生成」「好的」「继续」等）：延续上一轮的生图任务
    if (text.length <= 16 && /^(直接生成|生成吧|开始生成|好的?|可以|行|继续|嗯+|就这样|开始吧|go|go ahead|yes|ok|okay|do it|generate it)[吧!！。,，.\s]*$/i.test(text.trim())) return true;
    return false;
}

/** 从用户消息硬解析生成参数（工具层兜底优先级：模型显式 > 用户消息硬解析 > 继承上次 > 全局默认）。 */
export function parseGenerationHints(text: string): { size?: string; resolution?: string; quality?: string } {
    const hints: { size?: string; resolution?: string; quality?: string } = {};
    const ratio = /(16[:：]9|9[:：]16|3[:：]4|4[:：]3|2[:：]3|3[:：]2|1[:：]1)/.exec(text.replace(/\s/g, ""));
    if (ratio) hints.size = ratio[1].replace("：", ":");
    const res = /(\d\s*k)/i.exec(text);
    if (res) hints.resolution = res[1].replace(/\s/g, "").toUpperCase();
    if (/高清|高质量|高画质|超清|画质最好|质量(高|好)一点|画质(高|好)一点|high\s*quality/i.test(text)) hints.quality = "high";
    else if (/低质量|低画质|质量(低|差)|画质(低|差)|省额度/i.test(text)) hints.quality = "low";
    return hints;
}

/** 设计规则段：仅生图轮注入（借鉴 Lovart 风格锚定优先 + 只改差异项迭代的方法论）。 */
export function buildDesignRules(): string {
    return `\n\n${i18n.t("agent.web.systemPrompt.designRules")}`;
}

/** 画布概要注入：让模型在调用工具前就知道当前是否有画布及其规模。 */
export function snapshotSummary(snapshot: CanvasAgentSnapshot | null): string {
    if (!snapshot) return i18n.t("agent.web.systemPrompt.noCanvas");
    const imageCount = snapshot.nodes.filter((node) => node.type === "image").length;
    return i18n.t("agent.web.systemPrompt.canvasSummary", {
        title: snapshot.title,
        nodes: snapshot.nodes.length,
        images: imageCount,
        connections: snapshot.connections.length,
    });
}
