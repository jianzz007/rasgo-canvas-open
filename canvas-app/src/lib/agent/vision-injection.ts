/**
 * 单轮视觉输入配额管理、同节点去重、节点标注与如实结果重写（纯模块，无 DOM/store/i18n 依赖）。
 *
 * 解决 2026-12-15 正式版「图已出完但继续思考 12 分钟」事故：
 * 1. 旧版 TURN_IMAGE_LIMIT=8 容易在「多张参考图 + 多张生成图自查」时撞顶；
 * 2. 撞顶 / visionDisabled / 压缩超限时静默跳过注入，却把 read_canvas_image 写死的
 *    `ok: true, note: "图片已作为多模态输入附在下一条消息中"` 返回给模型，诱使模型误以为
 *    注入延迟/丢包而反复重试 read_canvas_image 十余轮；
 * 3. 对同一节点同一内容的重复读取不做去重，白占有限配额，且工具注入图缺少 nodeId/标题标注。
 */

/** 单轮视觉输入上限（用户附件/引用 + read_canvas_image 工具读图合计）。 */
export const TURN_IMAGE_LIMIT = 16;

/** 注入视觉模型前单图 dataUrl 字符上限：压缩后仍超则跳过该图。 */
export const IMAGE_DATAURL_MAX_CHARS = 7_000_000;

export type VisionImageItem = {
    dataUrl: string;
    label?: string;
};

export type VisionInputImage = {
    dataUrl: string;
    label?: string;
    nodeId?: string;
};

export type WebToolImageMeta = {
    nodeId?: string;
    title?: string;
    label?: string;
};

export type VisionToolResultMessages = {
    limitBlockedError: string;
    limitHint: string;
    alreadyInContextNote: string;
    visionDisabledError: string;
    imageSkippedError: string;
};

/** 构造注入视觉上下文的图片标注，避免多图并行 read_canvas_image 时模型张冠李戴。 */
export function formatCanvasImageInjectionLabel(nodeId: string, title?: string): string {
    const normalized = (title || "").replace(/\s+/g, " ").trim();
    const compactTitle = normalized.length > 40 ? `${normalized.slice(0, 40)}…` : normalized;
    return compactTitle
        ? `【画布图片节点 nodeId=${JSON.stringify(nodeId)} · 标题=${JSON.stringify(compactTitle)}】`
        : `【画布图片节点 nodeId=${JSON.stringify(nodeId)}】`;
}

/** 轻量内容指纹（长度 + 头尾切片），用于判定同一节点图片是否已在当前回合上下文中。 */
export function imageContentSignature(dataUrl: string): string {
    return `${dataUrl.length}:${dataUrl.slice(0, 96)}:${dataUrl.slice(-96)}`;
}

function stripInjectedNote(rawResult: unknown): Record<string, unknown> {
    if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) return {};
    const {
        note: _note,
        ok: _ok,
        error: _error,
        hint: _hint,
        reason: _reason,
        imageInjected: _imageInjected,
        alreadyInContext: _alreadyInContext,
        limit: _limit,
        ...rest
    } = rawResult as Record<string, unknown>;
    return rest;
}

export class TurnVisionPool {
    private readonly items: VisionImageItem[] = [];
    private readonly seenNodeSignatures = new Set<string>();
    private readonly compress: (dataUrl: string) => Promise<string>;
    readonly limit: number;
    readonly maxChars: number;

    constructor(
        compress: (dataUrl: string) => Promise<string>,
        limit = TURN_IMAGE_LIMIT,
        maxChars = IMAGE_DATAURL_MAX_CHARS,
    ) {
        this.compress = compress;
        this.limit = limit;
        this.maxChars = maxChars;
    }

    get count(): number {
        return this.items.length;
    }

    get remaining(): number {
        return Math.max(0, this.limit - this.items.length);
    }

    async addInitialImages(images: readonly VisionInputImage[]): Promise<{ accepted: VisionImageItem[]; skippedCount: number }> {
        const accepted: VisionImageItem[] = [];
        let skippedCount = 0;

        for (const image of images) {
            if (!image?.dataUrl?.startsWith("data:image/")) continue;
            if (this.items.length >= this.limit) break;

            const sig = image.nodeId ? `${image.nodeId}:${imageContentSignature(image.dataUrl)}` : undefined;
            if (sig && this.seenNodeSignatures.has(sig)) continue;

            const prepared = await this.compress(image.dataUrl);
            if (!prepared.startsWith("data:image/") || prepared.length > this.maxChars) {
                skippedCount += 1;
                continue;
            }

            if (sig) this.seenNodeSignatures.add(sig);
            const item: VisionImageItem = { dataUrl: prepared, ...(image.label ? { label: image.label } : {}) };
            this.items.push(item);
            accepted.push(item);
        }

        return { accepted, skippedCount };
    }

    async ingestToolImages(params: {
        images: readonly string[];
        imageMeta?: readonly WebToolImageMeta[];
        jsonProtocol: boolean;
        visionDisabled: boolean;
        rawResult: unknown;
        messages: VisionToolResultMessages;
    }): Promise<{ injected: VisionImageItem[]; result: unknown }> {
        const { images, imageMeta, jsonProtocol, visionDisabled, rawResult, messages } = params;
        const base = stripInjectedNote(rawResult);

        if (jsonProtocol) {
            return {
                injected: [],
                result: {
                    ...base,
                    ok: false,
                    imageInjected: false,
                    reason: "json_protocol_no_vision",
                    error: messages.visionDisabledError,
                    hint: messages.limitHint,
                },
            };
        }

        if (visionDisabled) {
            return {
                injected: [],
                result: {
                    ...base,
                    ok: false,
                    imageInjected: false,
                    reason: "vision_disabled",
                    error: messages.visionDisabledError,
                    hint: messages.limitHint,
                },
            };
        }

        const injected: VisionImageItem[] = [];
        let duplicateCount = 0;
        let limitHit = false;
        let invalidCount = 0;

        for (let index = 0; index < images.length; index += 1) {
            const rawUrl = images[index];
            const meta = imageMeta?.[index];
            const nodeId = meta?.nodeId;
            const sig = nodeId && rawUrl ? `${nodeId}:${imageContentSignature(rawUrl)}` : undefined;

            if (sig && this.seenNodeSignatures.has(sig)) {
                duplicateCount += 1;
                continue;
            }

            if (this.items.length >= this.limit) {
                limitHit = true;
                break;
            }

            const prepared = await this.compress(rawUrl);
            if (!prepared.startsWith("data:image/") || prepared.length > this.maxChars) {
                invalidCount += 1;
                continue;
            }

            if (sig) this.seenNodeSignatures.add(sig);
            const label = meta?.label || (nodeId ? formatCanvasImageInjectionLabel(nodeId, meta?.title) : undefined);
            const item: VisionImageItem = { dataUrl: prepared, ...(label ? { label } : {}) };
            this.items.push(item);
            injected.push(item);
        }

        if (injected.length > 0) {
            const result =
                rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
                    ? { ...(rawResult as Record<string, unknown>), imageInjected: true }
                    : rawResult;
            return { injected, result };
        }

        if (duplicateCount > 0 && !limitHit && invalidCount === 0) {
            return {
                injected: [],
                result: {
                    ...base,
                    ok: true,
                    imageInjected: false,
                    alreadyInContext: true,
                    note: messages.alreadyInContextNote,
                },
            };
        }

        if (limitHit) {
            return {
                injected: [],
                result: {
                    ...base,
                    ok: false,
                    imageInjected: false,
                    reason: "turn_image_limit_reached",
                    limit: this.limit,
                    error: messages.limitBlockedError,
                    hint: messages.limitHint,
                },
            };
        }

        return {
            injected: [],
            result: {
                ...base,
                ok: false,
                imageInjected: false,
                reason: "image_too_large_or_invalid",
                error: messages.imageSkippedError,
                hint: messages.limitHint,
            },
        };
    }
}
