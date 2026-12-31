import { nanoid } from "nanoid";

import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { CanvasLayerSplitParams } from "@/components/canvas/canvas-node-layer-split-dialog";
import type { CanvasImageLightingParams } from "@/components/canvas/canvas-node-lighting-dialog";
import type { CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import type { CanvasImageMaterialParams } from "@/components/canvas/canvas-node-material-dialog";
import type { CanvasImageMattingParams } from "@/components/canvas/canvas-node-matting-dialog";
import type { CanvasImageSuperResolveParams } from "@/components/canvas/canvas-node-super-resolve-dialog";
import type { CanvasOutpaintParams } from "@/components/canvas/canvas-outpaint-dialog";
import { buildAngleLabel } from "@/lib/canvas/canvas-generation-helpers";
import {
    buildAiAnglePrompt,
    buildAiLightingPrompt,
    buildAiMaterialPrompt,
    materialPresets,
    type AiLightingParams,
} from "@/lib/canvas/canvas-image-edit-prompts";
import {
    aspectRatioFromImageSize,
    buildLayerSplitPrompt,
    clampLayerCount,
    isSerialFlowNanoModel,
    layerSplitMultiResolution,
    planImageLayersWithVision,
    supportsNativeMultiLayerSplit,
    type LayerSplitItem,
} from "@/lib/canvas/canvas-layer-split";
import { prefetchOriginalImage } from "@/lib/canvas/prefetch-original-image";
import { requestEdit, type GeneratedImagePayload } from "@/services/api/image";
import { requestMultiLayerSplit } from "@/services/api/svg-tools";
import { requestMatting } from "@/services/api/matting";
import { requestUpscale } from "@/services/api/upscale";
import { storeServerImage, uploadImage, type UploadedImage } from "@/services/image-storage";
import { modelOptionName, type AiConfig } from "@/stores/use-config-store";
import i18n from "@/i18n";

export type SmartToolImageRef = {
    url: string;
    storageKey?: string;
    width?: number;
    height?: number;
    mimeType?: string;
    name?: string;
    svgUrl?: string;
    svgStorageKey?: string;
};

export type SmartToolOutputImage = {
    id: string;
    url: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes?: number;
    mimeType: string;
    label?: string;
    isBackground?: boolean;
    isTransparent?: boolean;
    svgUrl?: string;
    svgStorageKey?: string;
};

export type SmartToolFailedLayer = {
    index: number;
    name: string;
    error: string;
};

export type SmartToolRunResult = {
    outputs: SmartToolOutputImage[];
    /** 落盘后的源图引用（含 storageKey），供历史记录跨设备同步复用 */
    source?: SmartToolImageRef;
    model?: string;
    summary?: string;
    /** 智能分层：失败层清单（层号/层名/原因），全部成功时不带该字段 */
    failedLayers?: SmartToolFailedLayer[];
    /** 智能分层：用户中途取消、但已出部分层时带该标记（未出层在 failedLayers 里，error=已取消） */
    cancelled?: boolean;
};

function serverUrlOf(image: SmartToolImageRef): string | undefined {
    const key = image.storageKey;
    if (key && key.startsWith("image:")) {
        return `/api/fs/raw/${encodeURIComponent(key.slice("image:".length))}`;
    }
    if (image.url && image.url.startsWith("/api/fs/raw/")) {
        return image.url;
    }
    return undefined;
}

async function persistResultPayload(payload: GeneratedImagePayload, signal?: AbortSignal): Promise<UploadedImage> {
    const uploaded = payload.serverPersisted
        ? await storeServerImage(payload.serverPersisted)
        : await uploadImage(payload.dataUrl, { compress: false, signal });
    prefetchOriginalImage(uploaded.url);
    return uploaded;
}

function toReference(source: SmartToolImageRef) {
    return {
        id: source.storageKey || nanoid(),
        name: source.name || "source.png",
        type: source.mimeType || "image/png",
        dataUrl: serverUrlOf(source) || source.url,
        storageKey: source.storageKey,
    };
}

/**
 * 若输入图片尚无服务端 storageKey（如本地示例图 / data URL / blob），先落库一次避免大 base64 经隧道超限。
 */
export async function ensureToolSourceStored(source: SmartToolImageRef, signal?: AbortSignal): Promise<SmartToolImageRef> {
    if (source.storageKey || source.url.startsWith("/api/fs/raw/")) {
        return source;
    }
    const uploaded = await uploadImage(source.url, { compress: true, signal });
    return {
        url: uploaded.url,
        storageKey: uploaded.storageKey,
        width: uploaded.width || source.width,
        height: uploaded.height || source.height,
        mimeType: uploaded.mimeType || source.mimeType,
        name: source.name,
    };
}

export async function runMaskEditTool(
    source: SmartToolImageRef,
    payload: CanvasImageMaskEditPayload,
    config: AiConfig,
    signal?: AbortSignal,
): Promise<SmartToolRunResult> {
    const stored = await ensureToolSourceStored(source, signal);
    const generationConfig: AiConfig = {
        ...config,
        ...(payload.model ? { model: payload.model } : {}),
        ...(payload.resolution ? { resolution: payload.resolution } : {}),
        count: "1",
        size: "auto",
    };
    const isBoxMode = payload.editKind === "box" && Boolean(payload.annotatedDataUrl);
    const userPrompt = payload.prompt.trim();
    const prompt = isBoxMode
        ? `按图中彩色编号框选区域进行修改，去掉辅助框与编号数字，保持其余区域光影和构图自然一致：${userPrompt}`
        : i18n.t("canvas.projectPage.maskPrompt", {
              prompt: userPrompt,
              defaultValue: `请只修改蒙版标记区域，其余区域保持与原图一致：${userPrompt}`,
          });
    const ref = isBoxMode ? { ...toReference(stored), dataUrl: payload.annotatedDataUrl! } : toReference(stored);
    const maskRef = isBoxMode ? undefined : { id: nanoid(), name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl || "" };
    const result = (await requestEdit(generationConfig, prompt, [ref], maskRef, { signal }))[0];
    if (!result) throw new Error(i18n.t("canvas.projectPage.maskFailed", { defaultValue: "局部修改未返回图片" }));
    const uploaded = await persistResultPayload(result, signal);
    return {
        source: stored,
        outputs: [
            {
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || stored.width || 1024,
                height: uploaded.height || stored.height || 1024,
                mimeType: uploaded.mimeType || "image/png",
                label: userPrompt.slice(0, 24) || "局部修改",
            },
        ],
        model: generationConfig.model,
        summary: userPrompt.slice(0, 40) || undefined,
    };
}

export async function runSuperResolveTool(
    source: SmartToolImageRef,
    params: CanvasImageSuperResolveParams,
    signal?: AbortSignal,
): Promise<SmartToolRunResult> {
    const stored = await ensureToolSourceStored(source, signal);
    const inputRef = serverUrlOf(stored) || stored.url;
    const upscaled = await requestUpscale(inputRef, params, { signal });
    const uploaded = upscaled.serverPersisted
        ? await storeServerImage(upscaled.serverPersisted)
        : await uploadImage(upscaled.dataUrl || "", { compress: false, signal });
    prefetchOriginalImage(uploaded.url);
    return {
        source: stored,
        outputs: [
            {
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || stored.width || 2048,
                height: uploaded.height || stored.height || 2048,
                mimeType: uploaded.mimeType || "image/png",
                label: `${params.targetLongEdge >= 3840 ? "4K" : "2K"} 超清放大`,
            },
        ],
        model: params.model,
        summary: `${params.targetLongEdge >= 3840 ? "4K" : "2K"} · ${params.model}`,
    };
}

export async function runMattingTool(
    source: SmartToolImageRef,
    params: CanvasImageMattingParams,
    signal?: AbortSignal,
): Promise<SmartToolRunResult> {
    const stored = await ensureToolSourceStored(source, signal);
    const inputRef = serverUrlOf(stored) || stored.url;
    const cutoutDataUrl = await requestMatting(inputRef, params, { signal });
    const uploaded = await uploadImage(cutoutDataUrl, { compress: false, signal });
    prefetchOriginalImage(uploaded.url);
    return {
        source: stored,
        outputs: [
            {
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || stored.width || 1024,
                height: uploaded.height || stored.height || 1024,
                mimeType: uploaded.mimeType || "image/png",
                label: "去除背景",
            },
        ],
        model: params.model,
        summary: params.model,
    };
}

export async function runOutpaintTool(
    source: SmartToolImageRef,
    params: CanvasOutpaintParams,
    config: AiConfig,
    signal?: AbortSignal,
): Promise<SmartToolRunResult> {
    const stored = await ensureToolSourceStored(source, signal).catch(() => source);
    const size =
        params.outputWidth > 0 && params.outputHeight > 0
            ? `${params.outputWidth}x${params.outputHeight}`
            : config.size || "auto";
    const generationConfig: AiConfig = {
        ...config,
        ...(params.model ? { model: params.model } : {}),
        ...(params.quality ? { quality: params.quality } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        count: "1",
        size,
    };
    const editPrompt = params.prompt.trim() || "向画面外围自然延续背景与内容，保持原有风格、光线与透视一致。";
    const ref = { id: nanoid(), name: "outpaint.jpg", type: "image/jpeg", dataUrl: params.referenceDataUrl };
    const result = (await requestEdit(generationConfig, editPrompt, [ref], undefined, { signal }))[0];
    if (!result) throw new Error(i18n.t("imageWorkbench.missingResult", { defaultValue: "扩图未返回图片" }));
    const uploaded = await persistResultPayload(result, signal);
    return {
        source: stored,
        outputs: [
            {
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || params.outputWidth || 1024,
                height: uploaded.height || params.outputHeight || 1024,
                mimeType: uploaded.mimeType || "image/png",
                label: "自由扩图",
            },
        ],
        model: generationConfig.model,
        summary: `${params.outputWidth}×${params.outputHeight}`,
    };
}

export async function runAngleTool(
    source: SmartToolImageRef,
    params: CanvasImageAngleParams,
    config: AiConfig,
    signal?: AbortSignal,
): Promise<SmartToolRunResult> {
    const stored = await ensureToolSourceStored(source, signal);
    const generationConfig: AiConfig = {
        ...config,
        ...(params.model ? { model: params.model } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        count: "1",
        size: "auto",
    };
    const prompt = buildAiAnglePrompt(params);
    const label = buildAngleLabel(params);
    const ref = toReference(stored);
    const result = (await requestEdit(generationConfig, prompt, [ref], undefined, { signal }))[0];
    if (!result) throw new Error("多维视角未返回图片");
    const uploaded = await persistResultPayload(result, signal);
    return {
        source: stored,
        outputs: [
            {
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || stored.width || 1024,
                height: uploaded.height || stored.height || 1024,
                mimeType: uploaded.mimeType || "image/png",
                label,
            },
        ],
        model: generationConfig.model,
        summary: label,
    };
}

export async function runLightingTool(
    source: SmartToolImageRef,
    params: CanvasImageLightingParams,
    config: AiConfig,
    signal?: AbortSignal,
): Promise<SmartToolRunResult> {
    const stored = await ensureToolSourceStored(source, signal);
    const generationConfig: AiConfig = {
        ...config,
        ...(params.model ? { model: params.model } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        count: "1",
        size: "auto",
    };
    const prompt = buildAiLightingPrompt(params);
    const ref = toReference(stored);
    const result = (await requestEdit(generationConfig, prompt, [ref], undefined, { signal }))[0];
    if (!result) throw new Error("自由打光未返回图片");
    const uploaded = await persistResultPayload(result, signal);
    return {
        source: stored,
        outputs: [
            {
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || stored.width || 1024,
                height: uploaded.height || stored.height || 1024,
                mimeType: uploaded.mimeType || "image/png",
                label: i18n.t("canvas.editors.lightingTitle", { defaultValue: "自由打光" }),
            },
        ],
        model: generationConfig.model,
        summary: params.preset || undefined,
    };
}

export async function runMaterialTool(
    source: SmartToolImageRef,
    params: CanvasImageMaterialParams,
    config: AiConfig,
    signal?: AbortSignal,
): Promise<SmartToolRunResult> {
    const stored = await ensureToolSourceStored(source, signal);
    const wantTransparent = params.scope === "subject" && params.background === "transparent";
    const generationConfig: AiConfig = {
        ...config,
        ...(params.model ? { model: params.model } : {}),
        ...(params.resolution ? { resolution: params.resolution } : {}),
        ...(wantTransparent ? { background: "transparent" } : { background: "" }),
        count: "1",
        size: "auto",
    };
    const isSerialFlow = isSerialFlowNanoModel(config, generationConfig.model);
    const references = [toReference(stored)];
    if (params.referenceImage?.url) {
        const storedExtra = await ensureToolSourceStored(
            {
                url: params.referenceImage.url,
                storageKey: params.referenceImage.storageKey,
                name: params.referenceImage.name,
                mimeType: params.referenceImage.mimeType,
            },
            signal,
        );
        references.push(toReference(storedExtra));
    }
    const prompt = buildAiMaterialPrompt(
        {
            ...params,
            hasReferenceImage: references.length > 1,
        },
        { preferSolidBackdropForMatting: wantTransparent && isSerialFlow },
    );
    const maskRef =
        params.scope === "mask" && params.maskDataUrl
            ? { id: nanoid(), name: "mask.png", type: "image/png", dataUrl: params.maskDataUrl }
            : undefined;
    const result = (await requestEdit(generationConfig, prompt, references, maskRef, { signal }))[0];
    if (!result) throw new Error(i18n.t("canvas.editors.materialTitle", { defaultValue: "材质替换" }) + "未返回图片");
    const uploaded = await persistResultPayload(result, signal);
    const presetMeta = materialPresets.find((item) => item.id === params.preset);
    const isEn = i18n.language === "en-US";
    const presetLabel = presetMeta ? (isEn ? presetMeta.label.en : presetMeta.label.zh) : "";
    const fallbackLabel = i18n.t("canvas.editors.materialTitle", { defaultValue: "材质替换" });
    const displayLabel =
        presetLabel ||
        (params.referenceImage
            ? params.refMode === "kv"
                ? isEn
                    ? "KV mood"
                    : "KV 氛围"
                : isEn
                  ? "Reference material"
                  : "参考图材质"
            : params.customPrompt?.trim().slice(0, 14) || fallbackLabel);
    return {
        source: stored,
        outputs: [
            {
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || stored.width || 1024,
                height: uploaded.height || stored.height || 1024,
                mimeType: uploaded.mimeType || "image/png",
                label: displayLabel,
                ...(wantTransparent ? { isTransparent: true } : {}),
            },
        ],
        model: generationConfig.model,
        summary: [displayLabel, params.referenceImage && presetLabel ? (params.refMode === "kv" ? "KV" : "Ref") : ""]
            .filter(Boolean)
            .join(" · "),
    };
}

export async function runLayerSplitTool(
    source: SmartToolImageRef,
    params: CanvasLayerSplitParams,
    config: AiConfig,
    options?: {
        signal?: AbortSignal;
        onProgress?: (completed: number, total: number, currentLayer?: SmartToolOutputImage) => void;
    },
): Promise<SmartToolRunResult> {
    const signal = options?.signal;
    const stored = await ensureToolSourceStored(source, signal);
    const count = clampLayerCount(params.count);
    const origW = Math.round(Number(stored.width) || 0);
    const origH = Math.round(Number(stored.height) || 0);
    const aspect = aspectRatioFromImageSize(origW, origH);
    const model = params.model || config.model;
    const resolution = params.resolution || "auto";
    const useOriginalPixels =
        resolution === "auto" &&
        origW > 0 &&
        origH > 0 &&
        origW * origH >= 262144 &&
        Math.max(origW, origH) / Math.min(origW, origH) <= 3;
    const requestSize = useOriginalPixels ? `${origW}x${origH}` : aspect;
    const baseConfig: AiConfig = {
        ...config,
        ...(model ? { model } : {}),
        resolution,
        count: "1",
        size: requestSize,
    };
    const isSerialFlow = isSerialFlowNanoModel(config, baseConfig.model);
    const ref = toReference(stored);

    let resolvedLayers = params.layers.slice(0, count);
    if (params.autoPlan) {
        try {
            const planned = await planImageLayersWithVision(config, stored.url, count, {
                visionModel: params.visionModel,
                signal,
            });
            resolvedLayers = planned.layers;
        } catch {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            resolvedLayers = params.layers.slice(0, count);
        }
    }

    const outputsByIdx: Array<SmartToolOutputImage | null> = Array.from({ length: resolvedLayers.length }, () => null);
    const pendingIndexes: number[] = resolvedLayers.map((_, idx) => idx);
    let completed = 0;

    // 代码自动分流：原生 Gemini 协议 nano-banana-3 渠道（ikun / 官方）走单次多图快路径，
    // 一次请求整批返回全部图层；其他渠道/模型继续走下面的逐层并发 worker。
    // 取消、超时、失败不静默回落逐层：服务端已全额退款，这里直接抛出，缺失层记入 failedLayers。
    if (supportsNativeMultiLayerSplit(config, baseConfig.model || "")) {
        const modelForMulti = modelOptionName(baseConfig.model || "");
        const multiResolution = layerSplitMultiResolution(resolution, requestSize);
        let multiRes;
        try {
            multiRes = await requestMultiLayerSplit(
                {
                    image: serverUrlOf(stored) || stored.url,
                    count,
                    layers: resolvedLayers,
                    model: modelForMulti,
                    size: requestSize,
                    resolution: multiResolution,
                    persist: true,
                },
                signal,
            );
        } catch (err) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            throw err instanceof Error ? err : new Error(String(err || "单次多图拆层失败"));
        }
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (!multiRes.ok || !Array.isArray(multiRes.data) || !multiRes.data.length) {
            throw new Error(multiRes.error || "单次多图拆层失败");
        }
        const failedLayers: SmartToolFailedLayer[] = [];
        for (let i = 0; i < resolvedLayers.length; i += 1) {
            const layer = resolvedLayers[i];
            const item = multiRes.data[i];
            if (!item) {
                failedLayers.push({ index: layer.index, name: layer.name, error: "单次多图未返回该层" });
                continue;
            }
            try {
                const uploaded = item.serverPersisted
                    ? await storeServerImage(item.serverPersisted)
                    : item.b64_json
                      ? await uploadImage(`data:${item.mime || "image/png"};base64,${item.b64_json}`, { compress: false, signal })
                      : null;
                if (!uploaded) throw new Error("未返回图片数据");
                const output: SmartToolOutputImage = {
                    id: nanoid(),
                    url: uploaded.url,
                    storageKey: uploaded.storageKey,
                    width: uploaded.width || origW || 1024,
                    height: uploaded.height || origH || 1024,
                    mimeType: uploaded.mimeType || "image/png",
                    label: `L${layer.index} · ${layer.name}`,
                    isBackground: Boolean(layer.isBackground),
                };
                outputsByIdx[i] = output;
                completed += 1;
                options?.onProgress?.(completed, resolvedLayers.length, output);
            } catch (err) {
                if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
                failedLayers.push({ index: layer.index, name: layer.name, error: err instanceof Error ? err.message : "保存失败" });
            }
        }
        const outputs = outputsByIdx.filter((item): item is SmartToolOutputImage => Boolean(item));
        if (!outputs.length) {
            throw new Error(failedLayers[0]?.error || "单次多图拆层失败");
        }
        const planned = resolvedLayers.length;
        return {
            source: stored,
            outputs,
            model: baseConfig.model,
            summary:
                failedLayers.length > 0
                    ? "计划 " + planned + " 层，成功 " + outputs.length + " 层，失败 " + failedLayers.length + " 层"
                    : outputs.length + " 层",
            ...(failedLayers.length > 0 ? { failedLayers } : {}),
        };
    }

    // 逐层并发路径（非原生 Gemini 渠道 / 非 nano-banana-3 / Flow 串行线路）：
    // 每完成一层立即 onProgress 一层；取消保留已出层，未出层标「已取消」。
    const concurrency = isSerialFlow ? 1 : 3;
    let cursor = 0;
    let firstError: unknown = null;
    const failedLayers: SmartToolFailedLayer[] = [];

    const worker = async () => {
        while (cursor < pendingIndexes.length) {
            const idx = pendingIndexes[cursor++];
            if (signal?.aborted) return;
            const layer = resolvedLayers[idx];
            const layerPrompt = buildLayerSplitPrompt(layer, resolvedLayers, { preferSolidBackdropForMatting: isSerialFlow });
            const layerConfig: AiConfig = {
                ...baseConfig,
                background: layer.isBackground ? "" : "transparent",
            };
            try {
                const payload = (await requestEdit(layerConfig, layerPrompt, [ref], undefined, { signal }))[0];
                if (!payload) throw new Error(`第 ${layer.index} 层未返回图片`);
                const uploaded = await persistResultPayload(payload, signal);
                const output: SmartToolOutputImage = {
                    id: nanoid(),
                    url: uploaded.url,
                    storageKey: uploaded.storageKey,
                    width: uploaded.width || origW || 1024,
                    height: uploaded.height || origH || 1024,
                    mimeType: uploaded.mimeType || "image/png",
                    label: `L${layer.index} · ${layer.name}`,
                    isBackground: Boolean(layer.isBackground),
                };
                outputsByIdx[idx] = output;
                completed++;
                options?.onProgress?.(completed, resolvedLayers.length, output);
            } catch (err) {
                if (signal?.aborted) return;
                if (!firstError) firstError = err;
                const failMessage = err instanceof Error ? err.message : String(err || "生成失败");
                failedLayers.push({ index: layer.index, name: layer.name, error: failMessage });
            }
        }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, pendingIndexes.length) }, () => worker()));
    const outputs = outputsByIdx.filter((item): item is SmartToolOutputImage => Boolean(item));
    const planned = resolvedLayers.length;
    if (signal?.aborted) {
        // 取消：已出的层照样交回（已成功结算，不退款）；未出层放进 failedLayers（error=已取消），可单独重试。
        if (!outputs.length) throw new DOMException("Aborted", "AbortError");
        const cancelledLayers: SmartToolFailedLayer[] = resolvedLayers
            .filter((_, idx) => !outputsByIdx[idx])
            .map((layer) => ({ index: layer.index, name: layer.name, error: "已取消" }));
        return {
            source: stored,
            outputs,
            model: baseConfig.model,
            summary: `计划 ${planned} 层，已出 ${outputs.length} 层，已取消 ${cancelledLayers.length} 层`,
            cancelled: true,
            ...(cancelledLayers.length ? { failedLayers: cancelledLayers } : {}),
        };
    }
    if (!outputs.length) {
        throw firstError instanceof Error ? firstError : new Error("智能分层生成失败");
    }
    const summary =
        failedLayers.length > 0
            ? "计划 " + planned + " 层，成功 " + outputs.length + " 层，失败 " + failedLayers.length + " 层"
            : outputs.length + " 层";
    return {
        source: stored,
        outputs,
        model: baseConfig.model,
        summary,
        ...(failedLayers.length > 0 ? { failedLayers } : {}),
    };
}

export async function retryLayerSplitLayers(
    source: SmartToolImageRef,
    layers: Array<{ index: number; name: string }>,
    config: AiConfig,
    options?: { signal?: AbortSignal; model?: string; resolution?: string },
): Promise<{ outputs: SmartToolOutputImage[]; failedLayers: SmartToolFailedLayer[] }> {
    const signal = options?.signal;
    const stored = await ensureToolSourceStored(source, signal);
    const origW = Math.round(Number(stored.width) || 0);
    const origH = Math.round(Number(stored.height) || 0);
    const aspect = aspectRatioFromImageSize(origW, origH);
    const model = options?.model || config.model;
    const resolution = options?.resolution || "auto";
    const useOriginalPixels =
        resolution === "auto" &&
        origW > 0 &&
        origH > 0 &&
        origW * origH >= 262144 &&
        Math.max(origW, origH) / Math.min(origW, origH) <= 3;
    const requestSize = useOriginalPixels ? origW + "x" + origH : aspect;
    const baseConfig: AiConfig = {
        ...config,
        ...(model ? { model } : {}),
        resolution,
        count: "1",
        size: requestSize,
    };
    const ref = toReference(stored);
    const planLayers: LayerSplitItem[] = layers.map((l) => ({
        index: l.index,
        name: l.name,
        elements: [l.name],
        description: "",
        isBackground: false,
    }));

    const outputs: SmartToolOutputImage[] = [];
    const failedLayers: SmartToolFailedLayer[] = [];
    for (const layer of planLayers) {
        if (signal?.aborted) break;
        const layerPrompt = buildLayerSplitPrompt(layer, planLayers);
        const layerConfig: AiConfig = { ...baseConfig, background: "transparent" };
        try {
            const payload = (await requestEdit(layerConfig, layerPrompt, [ref], undefined, { signal }))[0];
            if (!payload) throw new Error("第 " + layer.index + " 层未返回图片");
            const uploaded = await persistResultPayload(payload, signal);
            outputs.push({
                id: nanoid(),
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || origW || 1024,
                height: uploaded.height || origH || 1024,
                mimeType: uploaded.mimeType || "image/png",
                label: "L" + layer.index + " · " + layer.name,
                isBackground: false,
            });
        } catch (err) {
            if (signal?.aborted) break;
            const failMessage = err instanceof Error ? err.message : String(err || "生成失败");
            failedLayers.push({ index: layer.index, name: layer.name, error: failMessage });
        }
    }
    return { outputs, failedLayers };
}
