import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Modal, Select } from "antd";
import { ArrowLeftRight, Columns2, SplitSquareHorizontal } from "lucide-react";

import { SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

type CompareMode = "slider" | "side";

function readNodeImageUrl(node: CanvasNodeData | undefined): string {
    if (!node) return "";
    const meta = node.metadata as Record<string, unknown> | undefined;
    if (typeof meta?.content === "string" && meta.content) return meta.content;
    const imgs = meta?.images;
    if (Array.isArray(imgs) && imgs[0] && typeof (imgs[0] as Record<string, unknown>).content === "string") {
        return String((imgs[0] as Record<string, unknown>).content);
    }
    return "";
}

function readNodeSize(node: CanvasNodeData | undefined): string {
    const w = Number(node?.metadata?.naturalWidth || 0);
    const h = Number(node?.metadata?.naturalHeight || 0);
    return w > 0 && h > 0 ? `${w}×${h}` : "";
}

export function CanvasNodeCompareDialog({
    open,
    node,
    nodes,
    connections,
    onClose,
}: {
    open: boolean;
    node: CanvasNodeData | null;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    onClose: () => void;
}) {
    const p = useSettingsPalette();
    const [mode, setMode] = useState<CompareMode>("slider");
    const [percent, setPercent] = useState(50);
    const [swapped, setSwapped] = useState(false);
    const [sourceId, setSourceId] = useState<string>("");
    const draggingRef = useRef(false);
    const stageRef = useRef<HTMLDivElement>(null);

    const candidateNodes = useMemo(
        () => nodes.filter((item) => item.id !== node?.id && Boolean(readNodeImageUrl(item))),
        [nodes, node?.id],
    );

    // 打开时自动寻找父连线源图作为默认对比图
    useEffect(() => {
        if (!open || !node) return;
        setPercent(50);
        setSwapped(false);
        const incoming = connections.find((c) => c.toNodeId === node.id);
        const parent = incoming ? candidateNodes.find((n) => n.id === incoming.fromNodeId) : undefined;
        setSourceId(parent?.id || candidateNodes[0]?.id || "");
    }, [open, node, connections, candidateNodes]);

    const sourceNode = useMemo(() => candidateNodes.find((n) => n.id === sourceId), [candidateNodes, sourceId]);
    const leftNode = swapped ? node ?? undefined : sourceNode;
    const rightNode = swapped ? sourceNode : node ?? undefined;
    const leftUrl = readNodeImageUrl(leftNode);
    const rightUrl = readNodeImageUrl(rightNode);

    const updateFromClientX = useCallback((clientX: number) => {
        const rect = stageRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        const ratio = ((clientX - rect.left) / rect.width) * 100;
        setPercent(Math.max(0, Math.min(100, ratio)));
    }, []);

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "ArrowLeft") setPercent((v) => Math.max(0, v - (e.shiftKey ? 5 : 1)));
            if (e.key === "ArrowRight") setPercent((v) => Math.min(100, v + (e.shiftKey ? 5 : 1)));
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open]);

    const leftDim = readNodeSize(leftNode);
    const rightDim = readNodeSize(rightNode);

    return (
        <Modal
            title="前后对比"
            open={open}
            onCancel={onClose}
            footer={null}
            width={880}
            centered
            destroyOnHidden
        >
            <div className="space-y-3 pt-1">
                {/* 顶栏控制 */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        <SettingsSegmented
                            value={mode}
                            onChange={(v) => setMode(v as CompareMode)}
                            items={[
                                { key: "slider", label: "滑块", icon: <SplitSquareHorizontal className="size-3.5" /> },
                                { key: "side", label: "并排", icon: <Columns2 className="size-3.5" /> },
                            ]}
                        />
                        <Select
                            size="small"
                            value={sourceId || undefined}
                            onChange={setSourceId}
                            placeholder="选择对比图"
                            style={{ minWidth: 170, maxWidth: 260 }}
                            options={candidateNodes.map((n) => ({ value: n.id, label: n.title || n.id.slice(0, 8) }))}
                        />
                    </div>
                    <Button size="small" icon={<ArrowLeftRight className="size-3.5" />} onClick={() => setSwapped((s) => !s)}>
                        互换
                    </Button>
                </div>

                {/* 画布区 */}
                {!leftUrl || !rightUrl ? (
                    <div
                        className="flex h-72 items-center justify-center rounded-2xl border text-xs"
                        style={{ borderColor: p.divider, backgroundColor: p.trackBg, color: p.muted }}
                    >
                        画布暂无可对比的其他图片
                    </div>
                ) : mode === "side" ? (
                    <div className="grid grid-cols-2 gap-3">
                        {[
                            { url: leftUrl, label: swapped ? "当前" : "原图", dim: leftDim },
                            { url: rightUrl, label: swapped ? "原图" : "当前", dim: rightDim },
                        ].map((item) => (
                            <div
                                key={item.label}
                                className="relative flex h-[440px] items-center justify-center overflow-hidden rounded-2xl border"
                                style={{ borderColor: p.divider, backgroundColor: p.isDark ? "#0d0d0f" : "#f4f4f6" }}
                            >
                                <img src={item.url} alt={item.label} className="max-h-full max-w-full object-contain" draggable={false} />
                                <span
                                    className="absolute left-2.5 top-2.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-md"
                                    style={{ backgroundColor: "rgba(0,0,0,0.58)", color: "#fff" }}
                                >
                                    {item.label}
                                    {item.dim ? ` · ${item.dim}` : ""}
                                </span>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div
                        ref={stageRef}
                        className="relative h-[480px] select-none overflow-hidden rounded-2xl border"
                        style={{
                            borderColor: p.divider,
                            backgroundColor: p.isDark ? "#0d0d0f" : "#f4f4f6",
                            cursor: "ew-resize",
                            touchAction: "none",
                        }}
                        onPointerDown={(e) => {
                            draggingRef.current = true;
                            e.currentTarget.setPointerCapture(e.pointerId);
                            updateFromClientX(e.clientX);
                        }}
                        onPointerMove={(e) => {
                            if (draggingRef.current) updateFromClientX(e.clientX);
                        }}
                        onPointerUp={() => {
                            draggingRef.current = false;
                        }}
                    >
                        {/* 底图（右：当前） */}
                        <img
                            src={rightUrl}
                            alt="after"
                            className="pointer-events-none absolute inset-0 h-full w-full object-contain"
                            draggable={false}
                        />
                        {/* 顶图（左：原图，按 clipPath 裁切） */}
                        <div
                            className="pointer-events-none absolute inset-0"
                            style={{ clipPath: `inset(0 ${100 - percent}% 0 0)` }}
                        >
                            <img src={leftUrl} alt="before" className="h-full w-full object-contain" draggable={false} />
                        </div>

                        {/* 中线与拖把 */}
                        <div
                            className="pointer-events-none absolute bottom-0 top-0 w-0.5"
                            style={{ left: `${percent}%`, backgroundColor: "rgba(255,255,255,0.92)", boxShadow: "0 0 8px rgba(0,0,0,0.55)" }}
                        >
                            <div
                                className="absolute left-1/2 top-1/2 flex size-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border text-xs font-bold shadow-lg backdrop-blur-md"
                                style={{
                                    borderColor: "rgba(255,255,255,0.9)",
                                    backgroundColor: "rgba(18,18,22,0.72)",
                                    color: "#fff",
                                }}
                            >
                                ⇄
                            </div>
                        </div>

                        {/* 角标 */}
                        <span
                            className="pointer-events-none absolute left-3 top-3 rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-md"
                            style={{ backgroundColor: "rgba(0,0,0,0.58)", color: "#fff" }}
                        >
                            {swapped ? "当前" : "原图"}
                            {leftDim ? ` · ${leftDim}` : ""}
                        </span>
                        <span
                            className="pointer-events-none absolute right-3 top-3 rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-md"
                            style={{ backgroundColor: "rgba(0,0,0,0.58)", color: "#fff" }}
                        >
                            {swapped ? "原图" : "当前"}
                            {rightDim ? ` · ${rightDim}` : ""}
                        </span>
                    </div>
                )}
            </div>
        </Modal>
    );
}
