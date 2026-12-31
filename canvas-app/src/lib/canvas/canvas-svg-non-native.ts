import { requestEdit, requestImageQuestion } from "@/services/api/image";
import type { AiConfig } from "@/stores/use-config-store";

export type DetectedSvgTextBlock = {
    text: string;
    xPct: number;
    yPct: number;
    fontSizePct: number;
    fontWeight: string;
    fill: string;
    align: "start" | "middle" | "end";
    rotate: number;
};

function clamp(num: number, min: number, max: number, fallback: number): number {
    return Number.isFinite(num) ? Math.max(min, Math.min(max, num)) : fallback;
}

function normalizeHex(raw: unknown): string {
    const s = String(raw || "").trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s;
    if (/^#[0-9a-f]{3}$/i.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
    return "#ffffff";
}

function escapeXml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/** 健壮解析视觉 LLM 返回的文字块 JSON。 */
export function parseDetectedTextBlocks(raw: string): DetectedSvgTextBlock[] {
    const cleaned = String(raw || "")
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```\s*$/i, "")
        .trim();
    if (!cleaned) return [];

    const candidates: string[] = [cleaned];
    const arrMatch = cleaned.match(/\[[\s\S]*\]/);
    if (arrMatch) candidates.push(arrMatch[0]);
    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) candidates.push(objMatch[0]);

    let parsed: unknown = null;
    for (const candidate of candidates) {
        try {
            parsed = JSON.parse(candidate);
            break;
        } catch {
            // 继续尝试下一个候选
        }
    }
    if (!parsed) return [];
    const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { texts?: unknown }).texts)
          ? (parsed as { texts: unknown[] }).texts
          : [];

    const blocks: DetectedSvgTextBlock[] = [];
    for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const text = String(rec.text ?? "").trim();
        if (!text) continue;
        const alignRaw = String(rec.align ?? rec.textAnchor ?? "start").trim().toLowerCase();
        const align: "start" | "middle" | "end" =
            alignRaw === "center" || alignRaw === "middle"
                ? "middle"
                : alignRaw === "right" || alignRaw === "end"
                  ? "end"
                  : "start";
        blocks.push({
            text: text.slice(0, 120),
            xPct: clamp(Number(rec.xPct), 0, 100, 10),
            yPct: clamp(Number(rec.yPct), 0, 100, 20),
            fontSizePct: clamp(Number(rec.fontSizePct), 1, 25, 6),
            fontWeight: String(rec.fontWeight || "700").match(/^(400|500|600|700|800|900|normal|bold)$/)
                ? String(rec.fontWeight)
                : "700",
            fill: normalizeHex(rec.fill || rec.color),
            align,
            rotate: clamp(Number(rec.rotate), -180, 180, 0),
        });
        if (blocks.length >= 24) break;
    }
    return blocks;
}

/** 将干净底图与识别出的文字块拼装为标准可编辑分层 SVG。 */
export function buildNonNativeLayeredSvg(
    bgDataUrl: string,
    width: number,
    height: number,
    blocks: DetectedSvgTextBlock[],
): string {
    const w = Math.max(64, Math.round(width || 1024));
    const h = Math.max(64, Math.round(height || 1024));
    const baseEdge = Math.min(w, h);
    const lines = [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
        `  <image id="layer-bg" x="0" y="0" width="${w}" height="${h}" href="${bgDataUrl}"/>`,
    ];
    blocks.forEach((b, idx) => {
        const x = Math.round((b.xPct / 100) * w * 10) / 10;
        const y = Math.round((b.yPct / 100) * h * 10) / 10;
        const fontSize = Math.max(12, Math.round((b.fontSizePct / 100) * baseEdge));
        const transform = b.rotate !== 0 ? ` transform="rotate(${Math.round(b.rotate * 10) / 10} ${x} ${y})"` : "";
        lines.push(
            `  <text id="layer-text-${idx + 1}" x="${x}" y="${y}" text-anchor="${b.align}" font-size="${fontSize}" font-weight="${b.fontWeight}" font-family="'PingFang SC','Microsoft YaHei',sans-serif" fill="${b.fill}"${transform}>${escapeXml(b.text)}</text>`,
        );
    });
    lines.push(`</svg>`);
    return lines.join("\n");
}

async function prepareImageForVision(src: string): Promise<{ dataUrl: string; width: number; height: number }> {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.crossOrigin = "anonymous";
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("读取原图失败"));
        el.src = src;
    });
    const origW = img.naturalWidth || img.width || 1024;
    const origH = img.naturalHeight || img.height || 1024;
    const maxEdge = 1024;
    const scale = Math.min(1, maxEdge / Math.max(origW, origH));
    const tw = Math.max(1, Math.round(origW * scale));
    const th = Math.max(1, Math.round(origH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { dataUrl: src, width: origW, height: origH };
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(img, 0, 0, tw, th);
    return { dataUrl: canvas.toDataURL("image/jpeg", 0.88), width: origW, height: origH };
}

async function imageUrlToDataUrl(src: string): Promise<{ dataUrl: string; width: number; height: number }> {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.crossOrigin = "anonymous";
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("读取无字底图失败"));
        el.src = src;
    });
    // 保留原始无损尺寸与 PNG 编码，不做降采样或有损压缩。
    const w = img.naturalWidth || img.width || 1024;
    const h = img.naturalHeight || img.height || 1024;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 不可用");
    ctx.drawImage(img, 0, 0, w, h);
    return { dataUrl: canvas.toDataURL("image/png"), width: w, height: h };
}

/**
 * 非原生模型两步管线：
 *   1. 视觉 LLM 识别全部可见文字块（内容、百分比位置、字号、字重、颜色、对齐、旋转）
 *   2. 选中的生图/改图模型擦除全部文字并无缝补全背景
 *   3. 组装为包含干净底图 <image> + 可编辑 <text> 图层的标准 SVG
 */
export async function generateNonNativeLayeredSvg(params: {
    config: AiConfig;
    imageUrl: string;
    imageModel: string;
    visionModel: string;
    resolution?: string;
    userHint?: string;
    signal?: AbortSignal;
    onStage?: (stage: "vision" | "erase" | "assemble") => void;
}): Promise<{ svgText: string; textCount: number }> {
    const { config, imageUrl, imageModel, visionModel, resolution, userHint, signal, onStage } = params;
    onStage?.("vision");
    const prepared = await prepareImageForVision(imageUrl);
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const textConfig: AiConfig = { ...config, model: visionModel, textModel: visionModel };
    const visionPrompt = [
        "Detect ALL visible text/typography blocks in this image for recreating them as editable SVG <text> layers.",
        "Return STRICT JSON ARRAY ONLY (no markdown, no explanation). Each item schema:",
        '{"text":"exact text","xPct":0-100,"yPct":0-100,"fontSizePct":1-25,"fontWeight":"400|500|600|700","fill":"#RRGGBB","align":"start|middle|end","rotate":0}',
        "Notes:",
        "- xPct is anchor X percent (left edge for align=start, center for middle, right edge for end).",
        "- yPct is text baseline Y percent (0=top, 100=bottom).",
        "- fontSizePct is font height as percentage of min(imageWidth, imageHeight).",
        "- If there is NO text in the image, return [].",
        userHint?.trim() ? `Extra instruction: ${userHint.trim()}` : "",
    ]
        .filter(Boolean)
        .join("\n");

    const visionRaw = await requestImageQuestion(
        textConfig,
        [
            {
                role: "user",
                content: [
                    { type: "text", text: visionPrompt },
                    { type: "image_url", image_url: { url: prepared.dataUrl } },
                ],
            },
        ],
        () => {},
        { signal },
    );
    const blocks = parseDetectedTextBlocks(visionRaw);
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    onStage?.("erase");
    let bgDataUrl = "";
    let bgW = prepared.width;
    let bgH = prepared.height;
    if (blocks.length > 0) {
        const editConfig: AiConfig = {
            ...config,
            model: imageModel,
            ...(resolution && resolution !== "auto" ? { resolution } : {}),
            count: "1",
            size: "auto",
        };
        const textListHint = blocks.map((b) => `"${b.text}"`).slice(0, 12).join(", ");
        const erasePrompt = [
            `Remove ALL visible text/typography from this image (${textListHint}) and seamlessly inpaint the background underneath each removed text region.`,
            "Strictly preserve every non-text subject, illustration, object, layout, framing, lighting, texture, and color palette pixel-for-pixel identical to the original image.",
            "Do NOT add any new text, letters, watermarks, or logos.",
            userHint?.trim() ? `Extra note: ${userHint.trim()}` : "",
        ]
            .filter(Boolean)
            .join(" ");
        const ref = { id: "svg-src", name: "source.png", type: "image/png", dataUrl: imageUrl };
        const edited = (await requestEdit(editConfig, erasePrompt, [ref], undefined, { signal }))[0];
        if (!edited) throw new Error("擦除文字未返回背景图");
        const srcUrl = edited.dataUrl || edited.serverPersisted?.serverUrl || "";
        if (!srcUrl) throw new Error("未拿到无字底图地址");
        const converted = await imageUrlToDataUrl(srcUrl);
        bgDataUrl = converted.dataUrl;
        bgW = converted.width;
        bgH = converted.height;
    } else {
        const converted = await imageUrlToDataUrl(imageUrl);
        bgDataUrl = converted.dataUrl;
        bgW = converted.width;
        bgH = converted.height;
    }

    onStage?.("assemble");
    const svgText = buildNonNativeLayeredSvg(bgDataUrl, bgW, bgH, blocks);
    return { svgText, textCount: blocks.length };
}
