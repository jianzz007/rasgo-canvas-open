/**
 * 局部修改（蒙版）的 Toonflow 式引导图方案（参考 HBAI-Ltd/Toonflow imageInpaint.ts，MIT）。
 *
 * 背景：本项目的蒙版链路对云端 OpenAI edits 渠道是通的（2026-09-20 修复 + 2026-10-25 服务端
 * 就地合成兜底），但本地 ComfyUI 引擎没有 mask 载体。本模块把「改哪里」变成任何 i2i 模型都
 * 能理解的形态：**原图 + 红色涂色引导图**两张参考图 + 固定指令前缀；生成后的「区域外像素 =
 * 原图」由服务端蒙版合成保证（server/maskComposite.js），不依赖模型真的理解引导图。
 *
 * buildInpaintGuideDataUrl 依赖浏览器 canvas，只能在页面里跑（不进 node 用例）；
 * 指令前缀是纯函数，用例钉在 canvas-image-inpaint.test.ts。
 */

export const INPAINT_INSTRUCTION =
    "对第一张原图片进行局部重绘。第二张图片是同一原图的标注图，红色涂抹标出了需要修改的区域；红色仅用于指示选区，不要把标注画进结果。只修改标注区域，保留原图的构图、尺寸比例和区域外内容，返回完整图片。";

export function buildInpaintPrompt(prompt: string) {
    const trimmed = prompt.trim();
    // 幂等：重试场景可能对已带前缀的提示词再次进入，startsWith 判断避免指令叠罗汉（Toonflow 同款）。
    if (prompt.startsWith(INPAINT_INSTRUCTION)) return prompt;
    return trimmed ? `${INPAINT_INSTRUCTION}\n\n重绘要求：\n${trimmed}` : INPAINT_INSTRUCTION;
}

async function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    return image;
}

/**
 * 红色标注引导图 = 原图 + 红色 55% 叠加在蒙版区域内。
 * 蒙版按 OpenAI 约定（透明 = 要改的区域），这里取它的 alpha 剪出红色层再叠回原图。
 * 尺寸以原图为准（蒙版由上游 dialog 保证同尺寸，不一致时按原图拉伸）。
 */
export async function buildInpaintGuideDataUrl(originalDataUrl: string, maskDataUrl: string): Promise<string> {
    const [original, mask] = await Promise.all([loadImageElement(originalDataUrl), loadImageElement(maskDataUrl)]);
    const width = original.naturalWidth;
    const height = original.naturalHeight;
    if (!width || !height) throw new Error("原图尺寸无效，无法生成标注引导图");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法创建标注图画布");
    context.drawImage(original, 0, 0, width, height);
    // 红色层：蒙版 alpha → source-in 填红 → 只剩「要改的区域」是半透明红。
    const layer = document.createElement("canvas");
    layer.width = width;
    layer.height = height;
    const layerContext = layer.getContext("2d");
    if (!layerContext) throw new Error("无法创建标注图层画布");
    layerContext.drawImage(mask, 0, 0, width, height);
    layerContext.globalCompositeOperation = "source-in";
    layerContext.fillStyle = "rgba(255, 0, 0, 0.55)";
    layerContext.fillRect(0, 0, width, height);
    context.drawImage(layer, 0, 0);
    return canvas.toDataURL("image/png");
}
