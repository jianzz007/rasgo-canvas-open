import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Modal, Select, Spin, Tag, Tooltip } from "antd";
import { Film, Scissors, Sparkles, Square, Trash2, Users, Wand2, X } from "lucide-react";

import { ModelPicker } from "@/components/model-picker";
import { SettingsSection, useSettingsPalette } from "@/components/settings-panel-primitives";
import { findCustomVideoModelSpec } from "@/lib/video/video-model-spec";
import { apiPost } from "@/services/api/request";
import { randomId } from "@/lib/utils";
import { buildApiUrl, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";
import { CanvasNodeType } from "@/types/canvas";

type ShotSeg = { id: string; startSec: number; endSec: number; label: string };
type BoxMark = { id: string; label: string; x: number; y: number; w: number; h: number; timeSec: number; targetRoleId?: string };

export type CharacterWorkshopSubmitPayload = {
    sourceVideoNode: CanvasNodeData;
    startSec: number;
    endSec: number;
    minModelSec: number;
    maxModelSec: number;
    prompt: string;
    videoModel: string;
    roleNodes: CanvasNodeData[];
    needsSlowdown: boolean;
    slowFactor: number;
    targetModelDuration: number;
};

type AlignmentInfo = {
    sourceDuration: number;
    targetModelDuration: number;
    slowFactor: number;
    needsSlowdown: boolean;
    needsTrim: boolean;
};

function readVideoUrl(node: CanvasNodeData | null): string {
    if (!node) return "";
    return typeof node.metadata?.content === "string" ? node.metadata.content : "";
}

function readNodeThumb(node: CanvasNodeData): string {
    const meta = node.metadata as Record<string, unknown> | undefined;
    if (typeof meta?.content === "string" && meta.content) return meta.content;
    if (typeof meta?.avatar === "string" && meta.avatar) return meta.avatar;
    const imgs = meta?.images;
    if (Array.isArray(imgs) && imgs[0] && typeof (imgs[0] as Record<string, unknown>).content === "string") {
        return String((imgs[0] as Record<string, unknown>).content);
    }
    return "";
}

function calcPreviewAlignment(duration: number, minModelSec = 4, maxModelSec = 15): AlignmentInfo {
    const src = Math.max(0.1, duration);
    if (src < minModelSec) {
        const slowFactor = Math.min(8, Number((minModelSec / src).toFixed(2)));
        return {
            sourceDuration: Number(src.toFixed(2)),
            targetModelDuration: Number((src * slowFactor).toFixed(2)),
            slowFactor,
            needsSlowdown: true,
            needsTrim: false,
        };
    }
    return {
        sourceDuration: Number(src.toFixed(2)),
        targetModelDuration: Math.min(maxModelSec, Number(src.toFixed(2))),
        slowFactor: 1,
        needsSlowdown: false,
        needsTrim: src > maxModelSec,
    };
}

export function CanvasCharacterWorkshopDialog({
    open,
    videoNode,
    nodes,
    config,
    onMissingConfig,
    onClose,
    onSubmit,
}: {
    open: boolean;
    videoNode: CanvasNodeData | null;
    nodes: CanvasNodeData[];
    config: AiConfig;
    onMissingConfig?: () => void;
    onClose: () => void;
    onSubmit: (payload: CharacterWorkshopSubmitPayload) => void;
}) {
    const p = useSettingsPalette();
    const { message } = App.useApp();
    const videoRef = useRef<HTMLVideoElement>(null);
    const overlayRef = useRef<HTMLDivElement>(null);

    const [duration, setDuration] = useState(0);
    const [shots, setShots] = useState<ShotSeg[]>([]);
    const [activeShotId, setActiveShotId] = useState<string>("");
    const [analyzing, setAnalyzing] = useState(false);

    const [drawMode, setDrawMode] = useState(false);
    const [boxes, setBoxes] = useState<BoxMark[]>([]);
    const [draftBox, setDraftBox] = useState<BoxMark | null>(null);

    const [videoModel, setVideoModel] = useState<string>(config.videoModel || "");
    const [chatModel, setChatModel] = useState<string>(config.model || "");
    const [adjustText, setAdjustText] = useState("");
    const [polishing, setPolishing] = useState(false);

    const videoUrl = readVideoUrl(videoNode);
    const sourceFsNodeId = useMemo(() => String(videoNode?.metadata?.storageKey || "").replace(/^video:/i, ""), [videoNode]);

    const roleCandidates = useMemo(
        () =>
            nodes
                .filter((n) => n.id !== videoNode?.id && (n.type === CanvasNodeType.CharacterCard || (n.type === CanvasNodeType.Image && Boolean(readNodeThumb(n)))))
                .sort((a, b) => (a.type === CanvasNodeType.CharacterCard ? -1 : 1) - (b.type === CanvasNodeType.CharacterCard ? -1 : 1)),
        [nodes, videoNode?.id],
    );

    useEffect(() => {
        if (!open) return;
        setShots([]);
        setActiveShotId("");
        setBoxes([]);
        setDraftBox(null);
        setDrawMode(false);
        setAdjustText("");
        setVideoModel(config.videoModel || "");
        setChatModel(config.model || "");
    }, [open, videoNode?.id, config.videoModel, config.model]);

    const activeSpec = useMemo(() => (videoModel ? findCustomVideoModelSpec(config.channels, videoModel) : null), [config.channels, videoModel]);
    const supportsVideoRef = useMemo(() => {
        if (!videoModel) return null;
        if (activeSpec?.refs?.maxVideos && activeSpec.refs.maxVideos > 0) return true;
        if (/h3|seedance|happywan|kling/i.test(videoModel)) return true;
        return false;
    }, [videoModel, activeSpec]);

    const minModelSec = useMemo(() => {
        const d = activeSpec?.duration;
        if (d?.mode === "range") return Math.max(1, d.min);
        if (d?.mode === "enum") {
            const nums = d.options.filter((v): v is number => typeof v === "number");
            return nums.length ? Math.min(...nums) : 4;
        }
        return 4;
    }, [activeSpec]);

    const maxModelSec = useMemo(() => {
        const d = activeSpec?.duration;
        if (d?.mode === "range") return Math.max(minModelSec, d.max);
        if (d?.mode === "enum") {
            const nums = d.options.filter((v): v is number => typeof v === "number");
            return nums.length ? Math.max(...nums) : 15;
        }
        return 15;
    }, [activeSpec, minModelSec]);

    const activeShot = useMemo<ShotSeg | null>(() => {
        if (!shots.length) {
            return duration > 0 ? { id: "full", startSec: 0, endSec: duration, label: "完整片段" } : null;
        }
        return shots.find((s) => s.id === activeShotId) || shots[0];
    }, [shots, activeShotId, duration]);

    const alignment = useMemo(
        () => (activeShot ? calcPreviewAlignment(activeShot.endSec - activeShot.startSec, minModelSec, maxModelSec) : null),
        [activeShot, minModelSec, maxModelSec],
    );

    const pollJob = async (taskId: string): Promise<Record<string, unknown>> => {
        for (let i = 0; i < 60; i += 1) {
            await new Promise((r) => setTimeout(r, 1500));
            const res = await apiPost<Record<string, unknown>>("/api/canvas/query-generation", { taskId });
            const st = String(res?.status || "");
            if (st === "done" || st === "succeeded") return res;
            if (st === "error" || st === "failed" || st === "canceled") {
                throw new Error(String((res as { error?: { message?: string } })?.error?.message || "分析失败"));
            }
        }
        throw new Error("分析超时");
    };

    const handleAnalyzeShots = async () => {
        if (!sourceFsNodeId) {
            message.warning("请先使用已入库的视频节点");
            return;
        }
        setAnalyzing(true);
        try {
            const sub = await apiPost<{ taskId?: string }>("/api/canvas/media/analyze-shots", { nodeId: sourceFsNodeId });
            if (!sub?.taskId) throw new Error("未返回任务 ID");
            const done = await pollJob(sub.taskId);
            const rawShots = (done?.result as { shots?: Array<{ start?: number; end?: number; startSec?: number; endSec?: number }> })?.shots || [];
            if (!rawShots.length) {
                setShots([{ id: "s1", startSec: 0, endSec: duration || 4, label: "镜头 1" }]);
                setActiveShotId("s1");
                message.info("未检测到明显切镜，已保留为单镜头");
                return;
            }
            const parsed: ShotSeg[] = rawShots.map((s, idx) => ({
                id: `s${idx + 1}`,
                startSec: Number((s.startSec ?? s.start ?? 0).toFixed(2)),
                endSec: Number((s.endSec ?? s.end ?? duration).toFixed(2)),
                label: `镜头 ${idx + 1}`,
            }));
            setShots(parsed);
            setActiveShotId(parsed[0].id);
        } catch (err) {
            message.error(err instanceof Error ? err.message : "自动分镜失败");
        } finally {
            setAnalyzing(false);
        }
    };

    const selectShot = (shot: ShotSeg) => {
        setActiveShotId(shot.id);
        if (videoRef.current) {
            videoRef.current.currentTime = shot.startSec;
            videoRef.current.pause();
        }
    };

    const toNormPt = (clientX: number, clientY: number) => {
        const rect = overlayRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
        return {
            x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
            y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
        };
    };

    const onOverlayDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!drawMode) return;
        videoRef.current?.pause();
        e.currentTarget.setPointerCapture(e.pointerId);
        const pt = toNormPt(e.clientX, e.clientY);
        const letter = String.fromCharCode(65 + (boxes.length % 26));
        setDraftBox({
            id: randomId(),
            label: `原角色 ${letter}`,
            x: pt.x,
            y: pt.y,
            w: 0,
            h: 0,
            timeSec: Number((videoRef.current?.currentTime || activeShot?.startSec || 0).toFixed(2)),
            targetRoleId: roleCandidates[0]?.id,
        });
    };

    const onOverlayMove = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!draftBox) return;
        const pt = toNormPt(e.clientX, e.clientY);
        setDraftBox({ ...draftBox, w: pt.x - draftBox.x, h: pt.y - draftBox.y });
    };

    const onOverlayUp = () => {
        if (!draftBox) return;
        if (Math.abs(draftBox.w) > 0.03 && Math.abs(draftBox.h) > 0.03) {
            setBoxes((cur) => [
                ...cur,
                {
                    ...draftBox,
                    x: draftBox.w >= 0 ? draftBox.x : draftBox.x + draftBox.w,
                    y: draftBox.h >= 0 ? draftBox.y : draftBox.y + draftBox.h,
                    w: Math.abs(draftBox.w),
                    h: Math.abs(draftBox.h),
                },
            ]);
            setDrawMode(false);
        }
        setDraftBox(null);
    };

    const buildBasePrompt = () => {
        const parts: string[] = ["保持原视频的镜头运动、动作节奏、光影氛围与背景不变，仅替换以下人物："];
        if (boxes.length) {
            boxes.forEach((b) => {
                const role = roleCandidates.find((r) => r.id === b.targetRoleId);
                parts.push(`- ${b.label}（${b.timeSec.toFixed(1)}s 处框选）替换为参考图中的「${role?.title || "目标角色"}」`);
            });
        }
        if (adjustText.trim()) parts.push(`补充要求：${adjustText.trim()}`);
        return parts.join("\n");
    };

    const handlePolishPrompt = async () => {
        if (!chatModel) {
            message.warning("请先选择对话模型");
            return;
        }
        setPolishing(true);
        try {
            const reqCfg = resolveModelRequestConfig(config, chatModel);
            const raw = buildBasePrompt();
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (reqCfg.apiKey) headers.Authorization = `Bearer ${reqCfg.apiKey}`;
            const resp = await fetch(buildApiUrl(reqCfg.baseUrl, "/chat/completions"), {
                method: "POST",
                headers,
                credentials: "include",
                body: JSON.stringify({
                    model: reqCfg.model,
                    stream: false,
                    messages: [
                        {
                            role: "system",
                            content: "你是视频换角提示词专家。根据用户的替换需求，输出一段精炼、可直接交给视频模型的中文替换提示词（不超过 120 字），不要解释、不要加引号。",
                        },
                        { role: "user", content: raw },
                    ],
                }),
                signal: AbortSignal.timeout(30_000),
            });
            const data = (await resp.json().catch(() => null)) as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } } | null;
            if (!resp.ok) throw new Error(data?.error?.message || `HTTP ${resp.status}`);
            const cleaned = String(data?.choices?.[0]?.message?.content || "").trim();
            if (cleaned) {
                setAdjustText(cleaned);
                message.success("已润色");
            }
        } catch (err) {
            message.error(err instanceof Error ? err.message : "润色失败");
        } finally {
            setPolishing(false);
        }
    };

    const handleGenerate = () => {
        if (!videoNode || !activeShot || !alignment) return;
        if (!videoModel) {
            message.warning("请先选择视频模型");
            return;
        }
        if (!boxes.length && !adjustText.trim()) {
            message.warning("请先框选人物或填写调整说明");
            return;
        }
        const roleNodes = boxes
            .map((b) => roleCandidates.find((r) => r.id === b.targetRoleId))
            .filter((n): n is CanvasNodeData => Boolean(n));
        const uniqueRoles = [...new Map(roleNodes.map((n) => [n.id, n])).values()];
        onSubmit({
            sourceVideoNode: videoNode,
            startSec: activeShot.startSec,
            endSec: activeShot.endSec,
            minModelSec,
            maxModelSec,
            prompt: adjustText.trim() && !boxes.length ? adjustText.trim() : buildBasePrompt(),
            videoModel,
            roleNodes: uniqueRoles,
            needsSlowdown: alignment.needsSlowdown,
            slowFactor: alignment.slowFactor,
            targetModelDuration: alignment.targetModelDuration,
        });
        onClose();
    };

    const allBoxes = draftBox ? [...boxes, draftBox] : boxes;
    const panelBg = p.isDark ? "rgba(255,255,255,0.04)" : "#f6f7f9";

    return (
        <Modal
            title={null}
            open={open}
            onCancel={onClose}
            closable={false}
            footer={null}
            width={920}
            centered
            destroyOnHidden
            transitionName=""
            maskTransitionName=""
            styles={{
                container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                body: { padding: "16px 18px" },
            }}
        >
            <div className="flex flex-col gap-3.5" data-canvas-no-zoom>
                {/* 顶栏（对齐全站工具弹窗规范） */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span className="flex size-7 items-center justify-center rounded-lg" style={{ background: p.hoverBg, color: p.text }}>
                            <Users className="size-4" />
                        </span>
                        <span className="text-[15px] font-semibold" style={{ color: p.text }}>
                            角色替换工坊
                        </span>
                        {alignment?.needsSlowdown ? (
                            <Tag color="gold" className="m-0 text-[11px]">
                                自动慢放 {alignment.sourceDuration}s → {alignment.targetModelDuration}s
                            </Tag>
                        ) : null}
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="关闭"
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                        style={{ color: p.muted }}
                    >
                        <X className="size-4" />
                    </button>
                </div>

                {/* 主体双栏 */}
                <div className="grid items-stretch gap-4 md:grid-cols-[minmax(380px,1.45fr)_330px]">
                    {/* 左：视频舞台 + 镜头条 */}
                    <div className="flex flex-col gap-2.5">
                        <div
                            className="relative flex h-[340px] items-center justify-center overflow-hidden rounded-[12px] border"
                            style={{ borderColor: p.divider, backgroundColor: p.isDark ? "#0d0d0f" : "#f4f4f6" }}
                        >
                            <div
                                ref={overlayRef}
                                className={`relative inline-block max-h-full max-w-full ${drawMode ? "cursor-crosshair" : ""}`}
                                style={{ touchAction: "none" }}
                                onPointerDown={onOverlayDown}
                                onPointerMove={onOverlayMove}
                                onPointerUp={onOverlayUp}
                            >
                                <video
                                    ref={videoRef}
                                    src={videoUrl}
                                    controls={!drawMode}
                                    className="block max-h-[336px] max-w-full rounded-lg"
                                    onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                                />
                                {allBoxes.map((b) => {
                                    const x = (b.w >= 0 ? b.x : b.x + b.w) * 100;
                                    const y = (b.h >= 0 ? b.y : b.y + b.h) * 100;
                                    return (
                                        <div
                                            key={b.id}
                                            className="pointer-events-none absolute rounded-md border-2"
                                            style={{
                                                left: `${x}%`,
                                                top: `${y}%`,
                                                width: `${Math.abs(b.w) * 100}%`,
                                                height: `${Math.abs(b.h) * 100}%`,
                                                borderColor: "#3b82f6",
                                                backgroundColor: "rgba(59,130,246,0.14)",
                                            }}
                                        >
                                            <span
                                                className="absolute -top-5 left-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-semibold text-white"
                                                style={{ backgroundColor: "#2563eb" }}
                                            >
                                                {b.label}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>

                            {/* 左上角磨砂浮窗控制 */}
                            <div
                                className="absolute left-2.5 top-2.5 z-10 flex items-center gap-1 rounded-[10px] px-1.5 py-1"
                                style={{
                                    backgroundColor: "rgba(18,18,20,0.78)",
                                    border: "1px solid rgba(255,255,255,0.14)",
                                    backdropFilter: "blur(8px)",
                                }}
                            >
                                <button
                                    type="button"
                                    disabled={analyzing}
                                    onClick={() => void handleAnalyzeShots()}
                                    className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition hover:bg-white/10 disabled:opacity-50"
                                    style={{ color: "#ffffff" }}
                                >
                                    {analyzing ? <Spin size="small" /> : <Scissors className="size-3" />}
                                    <span>自动分镜</span>
                                </button>
                                <span className="h-3.5 w-px bg-white/15" />
                                <button
                                    type="button"
                                    onClick={() => setDrawMode((v) => !v)}
                                    className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition"
                                    style={{
                                        backgroundColor: drawMode ? "#2563eb" : "transparent",
                                        color: "#fff",
                                    }}
                                >
                                    <Square className="size-3" />
                                    <span>{drawMode ? "拖框中" : "框选人物"}</span>
                                </button>
                            </div>
                        </div>

                        {/* 底部镜头时间线 */}
                        <div className="rounded-[12px] border px-3 py-2" style={{ borderColor: p.divider, backgroundColor: panelBg }}>
                            {!shots.length ? (
                                <div className="flex items-center justify-between text-[11px]" style={{ color: p.muted }}>
                                    <span className="inline-flex items-center gap-1.5">
                                        <Film className="size-3.5 opacity-60" />
                                        <span>完整视频 {duration > 0 ? `0.0s – ${duration.toFixed(1)}s` : ""}</span>
                                    </span>
                                    <span>可点左上「自动分镜」拆分</span>
                                </div>
                            ) : (
                                <div className="thin-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
                                    {shots.map((s) => {
                                        const selected = activeShot?.id === s.id;
                                        const dur = s.endSec - s.startSec;
                                        return (
                                            <button
                                                key={s.id}
                                                type="button"
                                                onClick={() => selectShot(s)}
                                                className="flex shrink-0 cursor-pointer flex-col rounded-lg border px-2.5 py-1 text-left transition"
                                                style={{
                                                    borderColor: selected ? (p.isDark ? "rgba(255,255,255,0.45)" : "#171717") : p.divider,
                                                    backgroundColor: selected ? p.hoverBg : "transparent",
                                                    color: p.text,
                                                }}
                                            >
                                                <span className="text-[11px] font-semibold">{s.label}</span>
                                                <span className="font-mono text-[10px]" style={{ color: dur < minModelSec ? "#f59e0b" : p.muted }}>
                                                    {s.startSec.toFixed(1)}–{s.endSec.toFixed(1)}s
                                                </span>
                                            </button>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    </div>

                    {/* 右：极简单步控台 */}
                    <div className="flex flex-col justify-between gap-3">
                        <div className="flex flex-col gap-3">
                            {/* 1. 角色绑定 */}
                            <div className="flex flex-col gap-2 rounded-[12px] p-3" style={{ background: panelBg }}>
                                <div className="flex items-center justify-between text-xs font-medium" style={{ color: p.rowLabel }}>
                                    <span>角色绑定</span>
                                    <span style={{ color: p.muted }}>{boxes.length}</span>
                                </div>
                                {!boxes.length ? (
                                    <div className="flex h-16 items-center justify-center rounded-lg border border-dashed text-[11px]" style={{ borderColor: p.divider, color: p.muted }}>
                                        点视频左上「框选人物」拉框绑定
                                    </div>
                                ) : (
                                    <div className="thin-scrollbar flex max-h-24 flex-col gap-1.5 overflow-y-auto">
                                        {boxes.map((b) => (
                                            <div key={b.id} className="flex items-center gap-1.5">
                                                <span className="shrink-0 text-[11px] font-medium" style={{ color: p.text }}>
                                                    {b.label}
                                                </span>
                                                <span className="text-[10px]" style={{ color: p.muted }}>
                                                    →
                                                </span>
                                                <Select
                                                    size="small"
                                                    className="min-w-0 flex-1"
                                                    value={b.targetRoleId}
                                                    onChange={(val) => setBoxes((cur) => cur.map((item) => (item.id === b.id ? { ...item, targetRoleId: val } : item)))}
                                                    options={roleCandidates.map((r) => ({ value: r.id, label: r.title || r.id.slice(0, 6) }))}
                                                />
                                                <Button size="small" type="text" danger icon={<Trash2 className="size-3" />} onClick={() => setBoxes((cur) => cur.filter((item) => item.id !== b.id))} />
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* 2. 调整说明 + 可选对话模型 AI 润色 */}
                            <div className="flex flex-col gap-1.5">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-medium" style={{ color: p.rowLabel }}>
                                        调整说明
                                    </span>
                                    <Tooltip title="用对话模型润色提示词（可选）">
                                        <Button
                                            size="small"
                                            autoInsertSpace={false}
                                            icon={<Sparkles className="size-3" />}
                                            loading={polishing}
                                            onClick={() => void handlePolishPrompt()}
                                        >
                                            AI 润色
                                        </Button>
                                    </Tooltip>
                                </div>
                                <Input.TextArea
                                    rows={3}
                                    placeholder="可选：补充服装、光线、动作等细节…"
                                    value={adjustText}
                                    onChange={(e) => setAdjustText(e.target.value)}
                                    style={{ resize: "none" }}
                                />
                                <ModelPicker
                                    modelScope="builtin"
                                    config={config}
                                    value={chatModel}
                                    onChange={setChatModel}
                                    capability="text"
                                    onMissingConfig={onMissingConfig}
                                    fullWidth
                                />
                            </div>

                            {/* 3. 视频模型 */}
                            <SettingsSection
                                title="视频模型"
                                right={
                                    supportsVideoRef === true ? (
                                        <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-emerald-500">
                                            <span className="size-1.5 rounded-full bg-emerald-500" />
                                            支持参考视频
                                        </span>
                                    ) : supportsVideoRef === false ? (
                                        <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-amber-500">
                                            <span className="size-1.5 rounded-full bg-amber-500" />
                                            建议选参考视频模型
                                        </span>
                                    ) : null
                                }
                            >
                                <ModelPicker
                                    modelScope="builtin"
                                    config={config}
                                    value={videoModel}
                                    onChange={setVideoModel}
                                    capability="video"
                                    onMissingConfig={onMissingConfig}
                                    fullWidth
                                />
                            </SettingsSection>
                        </div>

                        {/* 底栏 */}
                        <div className="flex items-center justify-end gap-2 pt-1">
                            <Button autoInsertSpace={false} onClick={onClose}>
                                取消
                            </Button>
                            <Button
                                type="primary"
                                autoInsertSpace={false}
                                icon={<Wand2 className="size-3.5" />}
                                disabled={!videoModel || (!boxes.length && !adjustText.trim())}
                                onClick={handleGenerate}
                            >
                                生成替换视频
                            </Button>
                        </div>
                    </div>
                </div>
            </div>
        </Modal>
    );
}
