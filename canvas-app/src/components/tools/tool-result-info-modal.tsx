import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Modal, Segmented } from "antd";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { nodeModelLabel } from "@/lib/canvas/node-model-label";
import { formatBytes } from "@/lib/image-utils";
import { useEffectiveConfig } from "@/stores/use-config-store";
import type { SmartToolHistoryRecord } from "@/stores/use-smart-tools-store";
import { useThemeStore } from "@/stores/use-theme-store";

/**
 * 智能工具结果「查看详情」弹窗（2026-12-16 对齐生图工作台）：
 * 视觉与交互照 pages/image/index.tsx 的 ResultInfoModal（Segmented 切 信息/JSON、72px 两列行），
 * 精简复制一份放这里 —— 不动 pages/image 的现有实现（正式版也在跑）。
 * 单图记录展示工具/原图尺寸/输出张数与尺寸/模型/摘要；智能分层记录展示层数与每层尺寸。
 */
export function ToolResultInfoModal({
    record,
    toolLabel,
    isEn,
    open,
    onClose,
}: {
    record: SmartToolHistoryRecord;
    toolLabel: string;
    isEn: boolean;
    open: boolean;
    onClose: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const effectiveConfig = useEffectiveConfig();
    const { t } = useTranslation();
    const displayModelName = useMemo(() => nodeModelLabel(effectiveConfig, record.model, t), [effectiveConfig, record.model, t]);
    const [view, setView] = useState<"info" | "json">("info");

    useEffect(() => {
        if (open) setView("info");
    }, [record.id, open]);

    const json = useMemo(() => (open ? stringifyRecord(record) : ""), [record, open]);

    const isLayerGroup = record.toolId === "layerSplit";
    const outputs = record.outputs || [];
    const source = record.source;
    const sourceSize = source?.width && source?.height ? `${source.width} x ${source.height}` : "";
    const totalBytes = outputs.reduce((sum, out) => sum + (typeof out.bytes === "number" ? out.bytes : 0), 0);
    const outputSizes = outputs
        .map((out, index) => {
            const size = `${out.width} x ${out.height}`;
            if (!isLayerGroup) return outputs.length > 1 ? `#${index + 1} · ${size}` : size;
            const name = out.label || `${isEn ? "Layer" : "图层"} ${index + 1}`;
            const bg = out.isBackground ? (isEn ? " (background)" : "（背景）") : "";
            return `${name}${bg} · ${size}`;
        })
        .join("\n");

    const title = (
        <div className="flex items-center justify-between gap-4 pr-12">
            <span>{t("canvas.nodeToolbar.nodeInfo")}</span>
            <Segmented
                size="small"
                value={view}
                onChange={(value) => setView(value as "info" | "json")}
                options={[
                    { label: t("canvas.nodeToolbar.info"), value: "info" },
                    { label: "JSON", value: "json" },
                ]}
            />
        </div>
    );

    return (
        <Modal className="canvas-node-info-modal" title={title} open={open} centered footer={null} onCancel={onClose}>
            <div className="h-[56vh] min-h-[360px] select-text text-sm">
                {view === "info" ? (
                    <div className="thin-scrollbar h-full space-y-3 overflow-auto pr-1">
                        <ToolInfoRow label="ID" value={record.id} />
                        <ToolInfoRow label={isEn ? "Tool" : "工具"} value={toolLabel} />
                        <ToolInfoRow
                            label={t("canvas.nodeToolbar.type")}
                            value={isLayerGroup ? (isEn ? "Layer group" : "图层组") : t("assets.kinds.image")}
                        />
                        {sourceSize ? <ToolInfoRow label={isEn ? "Source size" : "原图尺寸"} value={sourceSize} /> : null}
                        {isLayerGroup ? (
                            <ToolInfoRow label={isEn ? "Layers" : "层数"} value={String(outputs.length)} />
                        ) : (
                            <ToolInfoRow label={isEn ? "Outputs" : "输出张数"} value={String(outputs.length)} />
                        )}
                        {outputSizes ? (
                            <ToolInfoRow label={isLayerGroup ? (isEn ? "Layer sizes" : "每层尺寸") : t("canvas.nodeToolbar.size")} value={outputSizes} />
                        ) : null}
                        {totalBytes > 0 ? <ToolInfoRow label={t("canvas.nodeToolbar.imageSize")} value={formatBytes(totalBytes)} /> : null}
                        <ToolInfoRow label={isEn ? "Processed" : "处理时间"} value={formatToolDateTime(record.createdAt, isEn)} />
                        {record.updatedAt && record.updatedAt !== record.createdAt ? (
                            <ToolInfoRow label={isEn ? "Updated" : "更新时间"} value={formatToolDateTime(record.updatedAt, isEn)} />
                        ) : null}
                        {displayModelName ? <ToolInfoRow label={t("canvas.nodeToolbar.model")} value={displayModelName} /> : null}
                        {record.summary ? <ToolInfoRow label={isEn ? "Summary" : "摘要"} value={record.summary} /> : null}
                    </div>
                ) : (
                    <pre
                        className="thin-scrollbar h-full overflow-auto rounded-lg border p-3 text-xs leading-5"
                        style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}
                    >
                        {json}
                    </pre>
                )}
            </div>
        </Modal>
    );
}

function ToolInfoRow({ label, value }: { label: string; value: ReactNode }) {
    return (
        <div className="grid grid-cols-[72px_minmax(0,1fr)] gap-3">
            <span className="opacity-50">{label}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words">{value}</span>
        </div>
    );
}

/** JSON 视图：data: 开头的大字符串（base64 图）替换成占位符，避免 <pre> 渲染几 MB 文本卡死。 */
export function stringifyRecord(record: SmartToolHistoryRecord): string {
    return JSON.stringify(
        record,
        (_key, value) => (typeof value === "string" && value.startsWith("data:") ? "[base64 data]" : value),
        2,
    );
}

function formatToolDateTime(timestamp: number, isEn: boolean) {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return String(timestamp);
    return date.toLocaleString(isEn ? "en-US" : "zh-CN", {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
    });
}