import { nanoid } from "nanoid";

import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { mapWithConcurrency } from "@/lib/async-pool";
import { batchCellSize } from "@/lib/canvas/canvas-batch-flatten";
import { findNonOverlappingTopLeft } from "@/lib/canvas/canvas-layout";
import {
    buildImageGenerationMetadata,
    imageMetadata,
    videoMetadata,
} from "@/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { prefetchOriginalImage } from "@/lib/canvas/prefetch-original-image";
import { buildStoryboardVideoPrompt, resolveEffectiveStoryboardVideoMode } from "@/lib/canvas/storyboard-video-mode";
import { findCustomVideoModelSpec } from "@/lib/video/video-model-spec";
import {
    buildNodeGenerationContext,
    hydrateNodeGenerationContext,
} from "@/components/canvas/canvas-node-generation";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { requestVideoGeneration, storeGeneratedVideo } from "@/services/api/video";
import { storeServerImage, uploadImage } from "@/services/image-storage";
import type { AiConfig } from "@/stores/use-config-store";
import {
    CanvasNodeType,
    type CanvasBatchRow,
    type CanvasConnection,
    type CanvasNodeData,
    type CanvasStoryboardRow,
} from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";

type SetNodesFn = (updater: (prev: CanvasNodeData[]) => CanvasNodeData[]) => void;
type SetConnectionsFn = (updater: (prev: CanvasConnection[]) => CanvasConnection[]) => void;

function resolveBatchRowPrompt(template: string, variable: string): string {
    const trimmedTpl = template.trim();
    const trimmedVar = variable.trim();
    if (!trimmedTpl) return trimmedVar;
    if (!trimmedVar) return trimmedTpl;
    if (/\{\{\s*(?:变量|var|scene)\s*\}\}/i.test(trimmedTpl)) {
        return trimmedTpl.replace(/\{\{\s*(?:变量|var|scene)\s*\}\}/gi, trimmedVar);
    }
    return `${trimmedTpl}，${trimmedVar}`;
}

export async function runBatchTableGeneration({
    batchNodeId,
    rowIds,
    nodesSnapshot,
    connectionsSnapshot,
    generationConfig,
    signal,
    setNodes,
    setConnections,
}: {
    batchNodeId: string;
    rowIds?: string[];
    nodesSnapshot: CanvasNodeData[];
    connectionsSnapshot: CanvasConnection[];
    generationConfig: AiConfig;
    signal?: AbortSignal;
    setNodes: SetNodesFn;
    setConnections: SetConnectionsFn;
}) {
    const batchNode = nodesSnapshot.find((n) => n.id === batchNodeId);
    if (!batchNode) return;
    const allRows = batchNode.metadata?.batchRows || [];
    const filterSet = rowIds?.length ? new Set(rowIds) : null;
    const template = batchNode.metadata?.batchTemplate || "";
    const targetRows = allRows.filter(
        (r) =>
            (!filterSet || filterSet.has(r.id)) &&
            r.status !== "loading" &&
            Boolean(r.variable.trim() || r.referenceImageUrl || template.trim()),
    );
    if (!targetRows.length) return;

    const size = generationConfig.size || batchNode.metadata?.size || "3:4";
    const effConfig: AiConfig = { ...generationConfig, size, count: "1" };
    const cell = batchCellSize(size);
    const baseContext = await hydrateNodeGenerationContext(
        buildNodeGenerationContext(batchNodeId, nodesSnapshot, connectionsSnapshot, ""),
    );

    // 为每一行分配或复用产物节点并避让摆放
    const plannedNodes: CanvasNodeData[] = [];
    const newConnections: CanvasConnection[] = [];
    const nodeIdByRowId = new Map<string, string>();
    const placedSoFar = [...nodesSnapshot];

    targetRows.forEach((row, idx) => {
        const prompt = resolveBatchRowPrompt(template, row.variable);
        const existing = row.resultNodeId ? nodesSnapshot.find((n) => n.id === row.resultNodeId) : undefined;
        const col = idx % 3;
        const r = Math.floor(idx / 3);
        const desiredPos = {
            x: batchNode.position.x + batchNode.width + 96 + col * (cell.width + 28),
            y: batchNode.position.y + r * (cell.height + 28),
        };
        const targetId = existing ? existing.id : `batch-img-${nanoid(8)}`;
        nodeIdByRowId.set(row.id, targetId);
        if (!existing) {
            const pos = findNonOverlappingTopLeft(desiredPos, cell, placedSoFar);
            const node: CanvasNodeData = {
                id: targetId,
                type: CanvasNodeType.Image,
                title: row.variable.slice(0, 28) || prompt.slice(0, 28) || "批量生成",
                position: pos,
                width: cell.width,
                height: cell.height,
                metadata: {
                    prompt,
                    size,
                    model: effConfig.model,
                    status: "loading",
                    generationStartedAt: Date.now(),
                    ...buildImageGenerationMetadata(
                        row.referenceImageUrl || baseContext.referenceImages.length ? "edit" : "generation",
                        effConfig,
                        1,
                        baseContext.referenceImages,
                    ),
                },
            };
            plannedNodes.push(node);
            placedSoFar.push(node);
            newConnections.push({ id: `conn-${nanoid(8)}`, fromNodeId: batchNodeId, toNodeId: targetId });
        }
    });

    const patchRow = (rowId: string, patch: Partial<CanvasBatchRow>) => {
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== batchNodeId) return n;
                const rows = (n.metadata?.batchRows || []).map((r) => (r.id === rowId ? { ...r, ...patch } : r));
                return { ...n, metadata: { ...n.metadata, batchRows: rows } };
            }),
        );
    };

    // 先批量写入新子节点及 loading 状态
    setNodes((prev) => [
        ...prev.map((n) => {
            if (n.id === batchNodeId) {
                const rows = (n.metadata?.batchRows || []).map((r) => {
                    const resId = nodeIdByRowId.get(r.id);
                    return resId ? { ...r, status: "loading" as const, resultNodeId: resId, errorMessage: undefined } : r;
                });
                return { ...n, metadata: { ...n.metadata, batchRows: rows } };
            }
            const matchedRow = targetRows.find((r) => nodeIdByRowId.get(r.id) === n.id);
            if (matchedRow) {
                return {
                    ...n,
                    metadata: {
                        ...n.metadata,
                        prompt: resolveBatchRowPrompt(template, matchedRow.variable),
                        status: "loading" as const,
                        generationStartedAt: Date.now(),
                        errorDetails: undefined,
                    },
                };
            }
            return n;
        }),
        ...plannedNodes,
    ]);
    if (newConnections.length) {
        setConnections((prev) => [...prev, ...newConnections]);
    }

    await mapWithConcurrency(targetRows, 3, async (row) => {
        const targetNodeId = nodeIdByRowId.get(row.id)!;
        const revertCancelled = () => {
            setNodes((prev) =>
                prev.map((n) => {
                    if (n.id === batchNodeId) {
                        const rows = (n.metadata?.batchRows || []).map((r) =>
                            r.id === row.id ? { ...r, status: r.resultUrl ? ("success" as const) : ("idle" as const), errorMessage: undefined } : r,
                        );
                        return { ...n, metadata: { ...n.metadata, batchRows: rows } };
                    }
                    if (n.id === targetNodeId) {
                        return {
                            ...n,
                            metadata: {
                                ...n.metadata,
                                status: n.metadata?.content ? ("success" as const) : ("idle" as const),
                                errorDetails: undefined,
                            },
                        };
                    }
                    return n;
                }),
            );
        };
        if (signal?.aborted) {
            revertCancelled();
            return;
        }
        const basePrompt = resolveBatchRowPrompt(template, row.variable);
        const fullPrompt = baseContext.prompt.trim() ? `${basePrompt}\n\n${baseContext.prompt.trim()}` : basePrompt;
        try {
            let rowRefs: ReferenceImage[] = [...baseContext.referenceImages];
            if (row.referenceImageUrl) {
                const hydratedRowRef = await hydrateNodeGenerationContext({
                    prompt: "",
                    referenceImages: [
                        {
                            id: `row:${row.id}`,
                            name: "row-ref.png",
                            type: "image/png",
                            dataUrl: row.referenceImageUrl,
                            storageKey: row.referenceStorageKey,
                        },
                    ],
                    referenceVideos: [],
                    referenceAudios: [],
                    textCount: 0,
                    imageCount: 1,
                    videoCount: 0,
                    audioCount: 0,
                });
                rowRefs = [...hydratedRowRef.referenceImages, ...rowRefs];
            }
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            const image = rowRefs.length
                ? await requestEdit(effConfig, fullPrompt, rowRefs, undefined, signal ? { signal } : undefined).then((items) => items[0])
                : await requestGeneration(effConfig, fullPrompt, signal ? { signal } : undefined).then((items) => items[0]);
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            const uploaded = await (image.serverPersisted
                ? storeServerImage(image.serverPersisted)
                : uploadImage(image.dataUrl, { compress: false }));
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            prefetchOriginalImage(uploaded.url);
            setNodes((prev) =>
                prev.map((n) => {
                    if (n.id === targetNodeId) {
                        const fitted = fitNodeSize(uploaded.width || cell.width, uploaded.height || cell.height, cell.width, cell.height);
                        return {
                            ...n,
                            width: fitted.width,
                            height: fitted.height,
                            metadata: {
                                ...n.metadata,
                                ...imageMetadata(uploaded),
                                prompt: fullPrompt,
                                model: effConfig.model,
                                size,
                                status: "success",
                                errorDetails: undefined,
                                generationDurationMs: Date.now() - (n.metadata?.generationStartedAt || Date.now()),
                            },
                        };
                    }
                    return n;
                }),
            );
            patchRow(row.id, { status: "success", resultNodeId: targetNodeId, resultUrl: uploaded.url, errorMessage: undefined });
        } catch (err) {
            if (signal?.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) {
                revertCancelled();
                return;
            }
            const msg = err instanceof Error ? err.message : "生成失败";
            setNodes((prev) =>
                prev.map((n) =>
                    n.id === targetNodeId ? { ...n, metadata: { ...n.metadata, status: "error", errorDetails: msg } } : n,
                ),
            );
            patchRow(row.id, { status: "error", errorMessage: msg });
        }
    });
}

export async function runStoryboardFrameGeneration({
    storyboardNodeId,
    rowIds,
    nodesSnapshot,
    connectionsSnapshot,
    generationConfig,
    signal,
    setNodes,
    setConnections,
}: {
    storyboardNodeId: string;
    rowIds?: string[];
    nodesSnapshot: CanvasNodeData[];
    connectionsSnapshot: CanvasConnection[];
    generationConfig: AiConfig;
    signal?: AbortSignal;
    setNodes: SetNodesFn;
    setConnections: SetConnectionsFn;
}) {
    const sbNode = nodesSnapshot.find((n) => n.id === storyboardNodeId);
    if (!sbNode) return;
    const allRows = sbNode.metadata?.storyboardRows || [];
    const filterSet = rowIds?.length ? new Set(rowIds) : null;
    const targetRows = allRows.filter(
        (r) => (!filterSet || filterSet.has(r.id)) && r.frameStatus !== "loading" && r.prompt.trim(),
    );
    if (!targetRows.length) return;

    const size = generationConfig.size || sbNode.metadata?.size || "16:9";
    const effConfig: AiConfig = { ...generationConfig, size, count: "1" };
    const cell = batchCellSize(size);
    const upstreamBase = await hydrateNodeGenerationContext(
        buildNodeGenerationContext(storyboardNodeId, nodesSnapshot, connectionsSnapshot, ""),
    );

    const placedSoFar = [...nodesSnapshot];
    const plannedNodes: CanvasNodeData[] = [];
    const newConnections: CanvasConnection[] = [];
    const frameIdByRowId = new Map<string, string>();

    targetRows.forEach((row, idx) => {
        const existing = row.frameNodeId ? nodesSnapshot.find((n) => n.id === row.frameNodeId) : undefined;
        const col = idx % 3;
        const r = Math.floor(idx / 3);
        const desiredPos = {
            x: sbNode.position.x + col * (cell.width + 28),
            y: sbNode.position.y + sbNode.height + 64 + r * (cell.height + 28),
        };
        const targetId = existing ? existing.id : `sb-frame-${nanoid(8)}`;
        frameIdByRowId.set(row.id, targetId);
        if (!existing) {
            const pos = findNonOverlappingTopLeft(desiredPos, cell, placedSoFar);
            const node: CanvasNodeData = {
                id: targetId,
                type: CanvasNodeType.Image,
                title: `${row.shotNumber} · ${row.shotSize}`,
                position: pos,
                width: cell.width,
                height: cell.height,
                metadata: {
                    prompt: `${row.shotSize}镜头，${row.prompt}`,
                    size,
                    model: effConfig.model,
                    status: "loading",
                    generationStartedAt: Date.now(),
                    createdAt: new Date().toISOString(),
                },
            };
            plannedNodes.push(node);
            placedSoFar.push(node);
            newConnections.push({ id: `conn-${nanoid(8)}`, fromNodeId: storyboardNodeId, toNodeId: targetId });
            (row.characterNodeIds || []).forEach((charId) => {
                newConnections.push({ id: `conn-${nanoid(8)}`, fromNodeId: charId, toNodeId: targetId });
            });
        }
    });

    const patchShot = (rowId: string, patch: Partial<CanvasStoryboardRow>) => {
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== storyboardNodeId) return n;
                const rows = (n.metadata?.storyboardRows || []).map((r) => (r.id === rowId ? { ...r, ...patch } : r));
                return { ...n, metadata: { ...n.metadata, storyboardRows: rows } };
            }),
        );
    };

    setNodes((prev) => [
        ...prev.map((n) => {
            if (n.id === storyboardNodeId) {
                const rows = (n.metadata?.storyboardRows || []).map((r) => {
                    const frameId = frameIdByRowId.get(r.id);
                    return frameId ? { ...r, frameStatus: "loading" as const, frameNodeId: frameId } : r;
                });
                return { ...n, metadata: { ...n.metadata, storyboardRows: rows } };
            }
            const matched = targetRows.find((r) => frameIdByRowId.get(r.id) === n.id);
            if (matched) {
                return {
                    ...n,
                    metadata: { ...n.metadata, status: "loading" as const, generationStartedAt: Date.now(), errorDetails: undefined },
                };
            }
            return n;
        }),
        ...plannedNodes,
    ]);
    if (newConnections.length) setConnections((prev) => [...prev, ...newConnections]);

    await mapWithConcurrency(targetRows, 3, async (row) => {
        const targetNodeId = frameIdByRowId.get(row.id)!;
        const revertCancelled = () => {
            setNodes((prev) =>
                prev.map((n) => {
                    if (n.id === storyboardNodeId) {
                        const rows = (n.metadata?.storyboardRows || []).map((r) =>
                            r.id === row.id ? { ...r, frameStatus: r.frameUrl ? ("success" as const) : ("idle" as const) } : r,
                        );
                        return { ...n, metadata: { ...n.metadata, storyboardRows: rows } };
                    }
                    if (n.id === targetNodeId) {
                        return {
                            ...n,
                            metadata: {
                                ...n.metadata,
                                status: n.metadata?.content ? ("success" as const) : ("idle" as const),
                                errorDetails: undefined,
                            },
                        };
                    }
                    return n;
                }),
            );
        };
        if (signal?.aborted) {
            revertCancelled();
            return;
        }
        try {
            const charNotes: string[] = [];
            const rawCharRefs: ReferenceImage[] = [];
            for (const cid of row.characterNodeIds || []) {
                const cNode = nodesSnapshot.find((n) => n.id === cid);
                const profile = cNode?.metadata?.characterProfile;
                if (!profile) continue;
                if (profile.appearance.trim()) charNotes.push(`[角色 ${profile.name}]: ${profile.appearance.trim()}`);
                if (profile.avoidTags?.length) charNotes.push(`[${profile.name} 严格避免]: ${profile.avoidTags.join("、")}`);
                for (const img of profile.images || []) {
                    if (!img.url) continue;
                    rawCharRefs.push({
                        id: `${cid}:${img.id}`,
                        name: `${profile.name}.png`,
                        type: "image/png",
                        dataUrl: img.url,
                        storageKey: img.storageKey,
                    });
                }
            }
            const hydratedChars = await hydrateNodeGenerationContext({
                prompt: "",
                referenceImages: rawCharRefs,
                referenceVideos: [],
                referenceAudios: [],
                textCount: 0,
                imageCount: rawCharRefs.length,
                videoCount: 0,
                audioCount: 0,
            });
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            const combinedRefs = [...hydratedChars.referenceImages, ...upstreamBase.referenceImages];
            const moveHint = row.cameraMove && row.cameraMove !== "固定" ? `，${row.cameraMove}镜头视角` : "";
            const promptParts = [
                `${row.shotSize}景别构图${moveHint}，${row.prompt.trim()}`,
                ...charNotes,
                upstreamBase.prompt.trim(),
            ].filter(Boolean);
            const fullPrompt = promptParts.join("\n");

            const image = combinedRefs.length
                ? await requestEdit(effConfig, fullPrompt, combinedRefs, undefined, signal ? { signal } : undefined).then((items) => items[0])
                : await requestGeneration(effConfig, fullPrompt, signal ? { signal } : undefined).then((items) => items[0]);
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            const uploaded = await (image.serverPersisted
                ? storeServerImage(image.serverPersisted)
                : uploadImage(image.dataUrl, { compress: false }));
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            prefetchOriginalImage(uploaded.url);
            setNodes((prev) =>
                prev.map((n) => {
                    if (n.id !== targetNodeId) return n;
                    const fitted = fitNodeSize(uploaded.width || cell.width, uploaded.height || cell.height, cell.width, cell.height);
                    return {
                        ...n,
                        width: fitted.width,
                        height: fitted.height,
                        metadata: {
                            ...n.metadata,
                            ...imageMetadata(uploaded),
                            prompt: fullPrompt,
                            model: effConfig.model,
                            size,
                            status: "success",
                            errorDetails: undefined,
                            generationDurationMs: Date.now() - (n.metadata?.generationStartedAt || Date.now()),
                        },
                    };
                }),
            );
            patchShot(row.id, { frameStatus: "success", frameNodeId: targetNodeId, frameUrl: uploaded.url });
        } catch (err) {
            if (signal?.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) {
                revertCancelled();
                return;
            }
            const msg = err instanceof Error ? err.message : "首帧生成失败";
            setNodes((prev) =>
                prev.map((n) => (n.id === targetNodeId ? { ...n, metadata: { ...n.metadata, status: "error", errorDetails: msg } } : n)),
            );
            patchShot(row.id, { frameStatus: "error" });
        }
    });
}

export async function runStoryboardVideoGeneration({
    storyboardNodeId,
    rowIds,
    nodesSnapshot,
    generationConfig,
    signal,
    setNodes,
    setConnections,
}: {
    storyboardNodeId: string;
    rowIds?: string[];
    nodesSnapshot: CanvasNodeData[];
    generationConfig: AiConfig;
    signal?: AbortSignal;
    setNodes: SetNodesFn;
    setConnections: SetConnectionsFn;
}) {
    const sbNode = nodesSnapshot.find((n) => n.id === storyboardNodeId);
    if (!sbNode) return;
    const allRows = sbNode.metadata?.storyboardRows || [];
    const filterSet = rowIds?.length ? new Set(rowIds) : null;
    const targetRows = allRows.filter(
        (r) => (!filterSet || filterSet.has(r.id)) && r.videoStatus !== "loading" && r.frameNodeId && r.frameUrl,
    );
    if (!targetRows.length) return;

    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
    const placedSoFar = [...nodesSnapshot];
    const plannedNodes: CanvasNodeData[] = [];
    const newConnections: CanvasConnection[] = [];
    const videoIdByRowId = new Map<string, string>();

    targetRows.forEach((row) => {
        const frameNode = nodesSnapshot.find((n) => n.id === row.frameNodeId);
        if (!frameNode) return;
        const vidId = row.videoNodeId && nodesSnapshot.some((n) => n.id === row.videoNodeId) ? row.videoNodeId : `sb-vid-${nanoid(8)}`;
        videoIdByRowId.set(row.id, vidId);
        if (!row.videoNodeId || vidId !== row.videoNodeId) {
            const pos = findNonOverlappingTopLeft(
                { x: frameNode.position.x, y: frameNode.position.y + frameNode.height + 40 },
                spec,
                placedSoFar,
            );
            const vidNode: CanvasNodeData = {
                id: vidId,
                type: CanvasNodeType.Video,
                title: `${row.shotNumber} 视频`,
                position: pos,
                width: spec.width,
                height: spec.height,
                metadata: {
                    prompt: row.prompt,
                    seconds: String(row.durationSec || 5),
                    model: generationConfig.videoModel || generationConfig.model,
                    status: "loading",
                    generationStartedAt: Date.now(),
                    createdAt: new Date().toISOString(),
                },
            };
            plannedNodes.push(vidNode);
            placedSoFar.push(vidNode);
            newConnections.push({ id: `conn-${nanoid(8)}`, fromNodeId: frameNode.id, toNodeId: vidId });
        }
    });

    const patchShot = (rowId: string, patch: Partial<CanvasStoryboardRow>) => {
        setNodes((prev) =>
            prev.map((n) => {
                if (n.id !== storyboardNodeId) return n;
                const rows = (n.metadata?.storyboardRows || []).map((r) => (r.id === rowId ? { ...r, ...patch } : r));
                return { ...n, metadata: { ...n.metadata, storyboardRows: rows } };
            }),
        );
    };

    setNodes((prev) => [
        ...prev.map((n) => {
            if (n.id === storyboardNodeId) {
                const rows = (n.metadata?.storyboardRows || []).map((r) => {
                    const vid = videoIdByRowId.get(r.id);
                    return vid ? { ...r, videoStatus: "loading" as const, videoNodeId: vid } : r;
                });
                return { ...n, metadata: { ...n.metadata, storyboardRows: rows } };
            }
            return n;
        }),
        ...plannedNodes,
    ]);
    if (newConnections.length) setConnections((prev) => [...prev, ...newConnections]);

    await mapWithConcurrency(targetRows, 2, async (row) => {
        const vidId = videoIdByRowId.get(row.id)!;
        const frameNode = nodesSnapshot.find((n) => n.id === row.frameNodeId);
        const revertCancelled = () => {
            setNodes((prev) =>
                prev.map((n) => {
                    if (n.id === storyboardNodeId) {
                        const rows = (n.metadata?.storyboardRows || []).map((r) =>
                            r.id === row.id ? { ...r, videoStatus: r.videoUrl ? ("success" as const) : ("idle" as const) } : r,
                        );
                        return { ...n, metadata: { ...n.metadata, storyboardRows: rows } };
                    }
                    if (n.id === vidId) {
                        return {
                            ...n,
                            metadata: {
                                ...n.metadata,
                                status: n.metadata?.content ? ("success" as const) : ("idle" as const),
                                errorDetails: undefined,
                            },
                        };
                    }
                    return n;
                }),
            );
        };
        if (signal?.aborted) {
            revertCancelled();
            return;
        }
        try {
            // 绑定角色：提取姓名、音色备注与参考音频
            const boundChars = (row.characterNodeIds || [])
                .map((cid) => nodesSnapshot.find((n) => n.id === cid)?.metadata?.characterProfile)
                .filter((profile): profile is NonNullable<typeof profile> => Boolean(profile));
            const refAudios = boundChars
                .filter((c) => Boolean(c.voiceUrl))
                .slice(0, 1)
                .map((c, idx) => ({
                    id: `sb-voice-${row.id}-${idx}`,
                    name: c.voiceName || `${c.name || "角色"}音色.mp3`,
                    type: "audio/mpeg",
                    url: c.voiceUrl!,
                }));

            const hydrated = await hydrateNodeGenerationContext({
                prompt: "",
                referenceImages: [
                    {
                        id: row.frameNodeId!,
                        name: `${row.shotNumber}.png`,
                        type: "image/png",
                        dataUrl: row.frameUrl!,
                        storageKey: frameNode?.metadata?.storageKey,
                    },
                ],
                referenceVideos: [],
                referenceAudios: refAudios,
                textCount: 0,
                imageCount: 1,
                videoCount: 0,
                audioCount: refAudios.length,
            });
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            const dialogueText = (row.dialogue || "").trim();
            const activeVidModel = generationConfig.videoModel || generationConfig.model;
            const vidSpec = findCustomVideoModelSpec(generationConfig.channels, activeVidModel);
            const { mode: effectiveRefMode, sendRefAudio } = resolveEffectiveStoryboardVideoMode({
                preferredMode: generationConfig.videoRefMode === "ref" ? "ref" : "fl",
                hasRefAudio: hydrated.referenceAudios.length > 0,
                spec: vidSpec,
                rowModeOverride: row.videoRefMode,
            });
            const cfg: AiConfig = {
                ...generationConfig,
                model: activeVidModel,
                videoSeconds: String(row.durationSec || 5),
                videoRefMode: effectiveRefMode,
                ...(dialogueText ? { videoGenerateAudio: "true" } : {}),
            };
            const videoPrompt = buildStoryboardVideoPrompt({
                shotSize: row.shotSize,
                cameraMove: row.cameraMove,
                prompt: row.prompt,
                dialogue: row.dialogue,
                boundProfiles: boundChars,
                lockFirstFrame: effectiveRefMode === "fl",
            });
            const res = await requestVideoGeneration(
                cfg,
                videoPrompt,
                hydrated.referenceImages,
                [],
                sendRefAudio ? hydrated.referenceAudios : [],
                signal ? { signal } : undefined,
            );
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            const stored = await storeGeneratedVideo(res);
            if (signal?.aborted) {
                revertCancelled();
                return;
            }
            setNodes((prev) =>
                prev.map((n) =>
                    n.id === vidId
                        ? {
                              ...n,
                              metadata: {
                                  ...n.metadata,
                                  ...videoMetadata(stored),
                                  prompt: videoPrompt,
                                  model: cfg.model,
                                  seconds: cfg.videoSeconds,
                                  status: "success",
                                  generationDurationMs: Date.now() - (n.metadata?.generationStartedAt || Date.now()),
                              },
                          }
                        : n,
                ),
            );
            patchShot(row.id, {
                videoStatus: "success",
                videoNodeId: vidId,
                videoUrl: stored.url,
                videoStorageKey: stored.storageKey,
            });
        } catch (err) {
            if (signal?.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) {
                revertCancelled();
                return;
            }
            const msg = err instanceof Error ? err.message : "视频生成失败";
            setNodes((prev) =>
                prev.map((n) => (n.id === vidId ? { ...n, metadata: { ...n.metadata, status: "error", errorDetails: msg } } : n)),
            );
            patchShot(row.id, { videoStatus: "error" });
        }
    });
}
