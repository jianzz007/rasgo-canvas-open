import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Modal, Popconfirm, Popover, Tooltip } from "antd";
import {
    AlertCircle,
    Check,
    CheckCircle2,
    Copy,
    FolderOpen,
    LayoutGrid,
    ListPlus,
    LoaderCircle,
    LocateFixed,
    Plus,
    RefreshCw,
    RotateCcw,
    SlidersHorizontal,
    Square,
    Table2,
    Trash2,
    Upload,
    X,
} from "lucide-react";
import { nanoid } from "nanoid";

import { CreditSymbol } from "@/constant/credits";
import { getImageModelAspectItems, getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { SettingsAspectTile, SettingsSection, SettingsSegmented, useSettingsPalette } from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { canvasThemes } from "@/lib/canvas-theme";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { readSmartToolPrefs, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { estimatePoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { uploadImage } from "@/services/image-storage";
import { effectiveImageResolution, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import type { CanvasBatchRow, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

type BatchView = "table" | "gallery";
export type BatchRunOverrides = { model?: string; resolution?: string; size?: string };

const FALLBACK_RATIOS = ["1:1", "3:4", "4:3", "16:9", "9:16"] as const;

function resolvePromptPreview(template: string, variable: string): string {
    const t = template.trim();
    const v = variable.trim();
    if (!t) return v;
    if (t.includes("{{变量}}")) return t.replaceAll("{{变量}}", v || "…");
    return v ? `${t}，${v}` : t;
}

function rowHasContent(row: CanvasBatchRow): boolean {
    return Boolean(row.variable?.trim() || row.referenceImageUrl || row.resultUrl);
}

function parseRatioPreview(ratio: string): { width: number; height: number } {
    const clean = ratio.trim().toLowerCase();
    if (clean === "auto" || clean === "adaptive") return { width: 12, height: 12 };
    const m = clean.match(/^(\d+)\s*[:x]\s*(\d+)$/);
    if (m) return { width: Math.max(1, Number(m[1])), height: Math.max(1, Number(m[2])) };
    return { width: 3, height: 4 };
}

function formatRatioLabel(ratio: string): string {
    const clean = ratio.trim().toLowerCase();
    return clean === "auto" || clean === "adaptive" ? "自动" : ratio;
}

export function BatchTableNodeContent({
    node,
    config,
    onMissingConfig,
    onConfigChange,
    onPickRowImage,
    onRunRows,
    onFocusNode,
    onPreviewImages,
}: {
    node: CanvasNodeData;
    config?: AiConfig;
    onMissingConfig?: () => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onPickRowImage: (nodeId: string, rowId: string) => void;
    onRunRows: (nodeId: string, rowIds?: string[], overrides?: BatchRunOverrides, signal?: AbortSignal) => void;
    onFocusNode?: (nodeId: string) => void;
    onPreviewImages?: (items: Array<{ src: string; alt?: string }>, current: number) => void;
}) {
    const { message } = App.useApp();
    const p = useSettingsPalette();
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);

    const [viewMode, setViewMode] = useState<BatchView>("table");
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [uploadingRowId, setUploadingRowId] = useState<string | null>(null);
    const [dragOverRowId, setDragOverRowId] = useState<string | null>(null);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);
    const [paramsOpen, setParamsOpen] = useState(false);

    // 批量导入弹窗
    const [importOpen, setImportOpen] = useState(false);
    const [importDraft, setImportDraft] = useState("");
    const [importMode, setImportMode] = useState<"append" | "replace">("append");

    // 持久化模型 / 分辨率 / 比例
    const [model, setModel] = useState<string>(() => readSmartToolPrefs("batchTable").model || config?.imageModel || config?.model || "");
    const [resolution, setResolution] = useState<string>(() => sanitizeResolutionPref(readSmartToolPrefs("batchTable").resolution) || "auto");
    const [size, setSize] = useState<string>(() => readSmartToolPrefs("batchTable").size || node.metadata?.size || "3:4");

    const fileInputRef = useRef<HTMLInputElement>(null);
    const pendingRowIdRef = useRef<string | null>(null);
    const batchAbortRef = useRef<AbortController | null>(null);
    const rowAbortsRef = useRef<Map<string, AbortController>>(new Map());

    useEffect(() => {
        if (!creditsEnabled) return;
        let cancelled = false;
        void fetchPriceRules()
            .then((rules) => {
                if (!cancelled) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [creditsEnabled]);

    // 注意：卸载（如画布缩放虚拟化）绝不自动 abort 正在进行的批量生图任务，避免已扣费却丢失结果

    const template = node.metadata?.batchTemplate || "";
    const rows: CanvasBatchRow[] = node.metadata?.batchRows || [];

    const effectiveModel = model || config?.imageModel || config?.model || "";
    const resOptions = useMemo(() => (config ? getImageModelResolutionOptions(config, effectiveModel) : null), [config, effectiveModel]);
    const activeRes = config ? effectiveImageResolution(config, effectiveModel, resolution) : resolution === "8k" ? "4k" : resolution;
    const aspectOptions = useMemo(() => {
        const items = config ? getImageModelAspectItems(config, effectiveModel) : [];
        return items.length ? items.map((i) => i.value) : [...FALLBACK_RATIOS];
    }, [config, effectiveModel]);
    const activeSize = aspectOptions.includes(size) ? size : aspectOptions[0] || "3:4";

    const validSelected = useMemo(() => selectedIds.filter((id) => rows.some((r) => r.id === id)), [rows, selectedIds]);
    const runningRows = rows.filter((r) => r.status === "loading");
    const errorRows = rows.filter((r) => r.status === "error");
    const doneCount = rows.filter((r) => Boolean(r.resultUrl)).length;
    const targetRows = useMemo(
        () =>
            rows.filter(
                (r) =>
                    (validSelected.length ? validSelected.includes(r.id) : true) &&
                    r.status !== "loading" &&
                    Boolean(r.variable.trim() || r.referenceImageUrl || template.trim()),
            ),
        [rows, validSelected, template],
    );

    const singlePoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveModel) return null;
        return estimatePoints(priceRules, effectiveModel, activeRes || "auto");
    }, [creditsEnabled, priceRules, effectiveModel, activeRes]);
    const totalPoints = singlePoints != null ? singlePoints * targetRows.length : null;
    const creditsInsufficient = totalPoints != null && totalPoints > 0 && creditsBalance < totalPoints;

    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#eceef2";
    const inputBg = isDark ? "rgba(0,0,0,0.26)" : "#ffffff";

    // 仅挂在具体交互控件上，保持顶栏空白处可自由拖动画布节点
    const stopDrag = {
        "data-canvas-no-zoom": true,
        onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
        onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
    };

    const persistParams = (patch: Parameters<typeof writeSmartToolPrefs<"batchTable">>[1]) => {
        writeSmartToolPrefs("batchTable", patch);
    };

    const updateRows = (nextRows: CanvasBatchRow[]) => {
        onConfigChange(node.id, { batchRows: nextRows });
    };

    const addRow = () => {
        updateRows([...rows, { id: `row-${nanoid(6)}`, variable: "", status: "idle" }]);
    };

    const duplicateRow = (rowId: string) => {
        const idx = rows.findIndex((r) => r.id === rowId);
        if (idx < 0) return;
        const src = rows[idx];
        const next = [...rows];
        next.splice(idx + 1, 0, {
            ...src,
            id: `row-${nanoid(6)}`,
            status: "idle",
            resultNodeId: undefined,
            resultUrl: undefined,
            errorMessage: undefined,
        });
        updateRows(next);
    };

    const updateRow = (rowId: string, patch: Partial<CanvasBatchRow>) => {
        updateRows(rows.map((r) => (r.id === rowId ? { ...r, ...patch } : r)));
    };

    const removeRow = (rowId: string) => {
        if (rows.length <= 1) return;
        setSelectedIds((prev) => prev.filter((id) => id !== rowId));
        updateRows(rows.filter((r) => r.id !== rowId));
    };

    const toggleSelect = (rowId: string) => {
        setSelectedIds((prev) => (prev.includes(rowId) ? prev.filter((id) => id !== rowId) : [...prev, rowId]));
    };

    const toggleSelectAll = () => {
        if (validSelected.length === rows.length) setSelectedIds([]);
        else setSelectedIds(rows.map((r) => r.id));
    };

    const uploadFileToRow = async (file: File, rowId: string) => {
        setUploadingRowId(rowId);
        try {
            const uploaded = await uploadImage(file);
            updateRow(rowId, {
                referenceImageUrl: uploaded.url,
                referenceStorageKey: uploaded.storageKey,
            });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "上传失败");
        } finally {
            setUploadingRowId(null);
        }
    };

    const triggerRowUpload = (rowId: string) => {
        pendingRowIdRef.current = rowId;
        fileInputRef.current?.click();
    };

    const handleRowFileSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        const rowId = pendingRowIdRef.current;
        if (!file || !rowId) return;
        await uploadFileToRow(file, rowId);
    };

    const handleImportSubmit = () => {
        const lines = importDraft
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
        if (!lines.length) {
            message.warning("请先输入至少一行变量");
            return;
        }
        const created: CanvasBatchRow[] = lines.map((line) => ({
            id: `row-${nanoid(6)}`,
            variable: line,
            status: "idle",
        }));
        const hasReal = rows.some((r) => rowHasContent(r));
        updateRows(importMode === "replace" || !hasReal ? created : [...rows, ...created]);
        setImportOpen(false);
        setImportDraft("");
        message.success(`已导入 ${created.length} 行`);
    };

    const insertVarToken = () => {
        if (template.includes("{{变量}}")) return;
        const next = template.trim() ? `${template.trim()} {{变量}}` : "{{变量}}";
        onConfigChange(node.id, { batchTemplate: next });
    };

    const triggerRun = (rowIds?: string[]) => {
        if (!effectiveModel) {
            message.warning("请先在底栏选择生图模型");
            return;
        }
        if (creditsInsufficient && !rowIds?.length) {
            message.warning(`积分不足：本次需 ${totalPoints} 积分，可用 ${creditsBalance}`);
            return;
        }
        const overrides: BatchRunOverrides = {
            model: effectiveModel,
            ...(activeRes ? { resolution: activeRes } : {}),
            size: activeSize,
        };
        if (rowIds?.length === 1) {
            const rid = rowIds[0];
            rowAbortsRef.current.get(rid)?.abort();
            const c = new AbortController();
            rowAbortsRef.current.set(rid, c);
            onRunRows(node.id, rowIds, overrides, c.signal);
        } else {
            batchAbortRef.current?.abort();
            const c = new AbortController();
            batchAbortRef.current = c;
            onRunRows(node.id, rowIds, overrides, c.signal);
        }
    };

    const cancelRun = (rowId?: string) => {
        if (rowId) {
            rowAbortsRef.current.get(rowId)?.abort();
            rowAbortsRef.current.delete(rowId);
            batchAbortRef.current?.abort();
            const row = rows.find((r) => r.id === rowId);
            if (row?.status === "loading") {
                updateRow(rowId, { status: row.resultUrl ? "success" : "idle", errorMessage: undefined });
            }
            message.info("已取消该行生成");
            return;
        }
        batchAbortRef.current?.abort();
        batchAbortRef.current = null;
        rowAbortsRef.current.forEach((c) => c.abort());
        rowAbortsRef.current.clear();
        updateRows(rows.map((r) => (r.status === "loading" ? { ...r, status: r.resultUrl ? "success" : "idle", errorMessage: undefined } : r)));
        message.info("已取消批量生成");
    };

    const previewItems = useMemo(
        () =>
            rows
                .filter((r) => Boolean(r.resultUrl))
                .map((r) => ({ src: r.resultUrl!, alt: r.variable || "批量产出" })),
        [rows],
    );

    const openGlobalPreview = (row: CanvasBatchRow) => {
        if (!row.resultUrl) return;
        if (onPreviewImages && previewItems.length) {
            const idx = previewItems.findIndex((i) => i.src === row.resultUrl);
            onPreviewImages(previewItems, idx >= 0 ? idx : 0);
        } else if (row.resultNodeId) {
            onFocusNode?.(row.resultNodeId);
        }
    };

    const renderDeleteButton = (row: CanvasBatchRow, iconSize = "size-3", btnSize = "size-6") => {
        if (rows.length <= 1) return null;
        const btn = (
            <button
                type="button"
                onClick={rowHasContent(row) ? undefined : () => removeRow(row.id)}
                aria-label="删除行"
                className={`grid ${btnSize} cursor-pointer place-items-center rounded-md transition hover:text-red-500`}
            >
                <Trash2 className={iconSize} />
            </button>
        );
        if (!rowHasContent(row)) return btn;
        return (
            <Popconfirm
                title="删除此行及内容？"
                okText="删除"
                cancelText="取消"
                okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                cancelButtonProps={{ autoInsertSpace: false }}
                onConfirm={() => removeRow(row.id)}
            >
                {btn}
            </Popconfirm>
        );
    };

    const renderCheckbox = (checked: boolean, onClick: () => void, label: string) => (
        <button
            type="button"
            aria-label={label}
            onClick={(e) => {
                e.stopPropagation();
                onClick();
            }}
            className={`grid size-4 shrink-0 cursor-pointer place-items-center rounded-[5px] border transition ${
                checked ? "opacity-100" : "opacity-55 group-hover:opacity-95"
            }`}
            style={{
                borderColor: checked ? (isDark ? "#fafafa" : "#171717") : isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.2)",
                backgroundColor: checked ? (isDark ? "#fafafa" : "#171717") : "transparent",
                color: checked ? (isDark ? "#171717" : "#ffffff") : "transparent",
            }}
        >
            <Check className="size-2.5 stroke-[3]" />
        </button>
    );

    const paramsPopoverContent = (
        <div {...stopDrag} className="w-[308px] space-y-3 p-0.5" style={{ color: p.text }}>
            {config ? (
                <SettingsSection title="生图模型">
                    <ModelPicker
                        modelScope="builtin"
                        plainLabel
                        config={config}
                        value={effectiveModel}
                        onChange={(next) => {
                            setModel(next);
                            persistParams({ model: next });
                        }}
                        capability="image"
                        onMissingConfig={onMissingConfig}
                        fullWidth
                    />
                </SettingsSection>
            ) : null}

            <SettingsSection title="画面比例">
                <div className="grid grid-cols-3 gap-[5px]">
                    {aspectOptions.map((ratio) => {
                        const box = parseRatioPreview(ratio);
                        return (
                            <SettingsAspectTile
                                key={ratio}
                                selected={activeSize === ratio}
                                label={formatRatioLabel(ratio)}
                                ratioWidth={box.width}
                                ratioHeight={box.height}
                                compact
                                onClick={() => {
                                    setSize(ratio);
                                    persistParams({ size: ratio });
                                    onConfigChange(node.id, { size: ratio });
                                }}
                            />
                        );
                    })}
                </div>
            </SettingsSection>

            {resOptions && resOptions.length > 0 ? (
                <SettingsSection title="分辨率">
                    <SlidingTabs
                        size="sm"
                        fullWidth
                        value={activeRes}
                        onChange={(next) => {
                            setResolution(next);
                            persistParams({ resolution: next });
                        }}
                        items={resOptions.map((item) => ({ key: item.value, label: item.label }))}
                    />
                </SettingsSection>
            ) : null}

            {singlePoints != null ? (
                <div className="flex items-center justify-between border-t pt-2 text-[11px]" style={{ borderColor: p.divider, color: p.muted }}>
                    <span>单张预估</span>
                    <span className="inline-flex items-center gap-1 font-medium tabular-nums" style={{ color: p.text }}>
                        <CreditSymbol className="text-[11px] leading-none" />
                        {singlePoints}
                    </span>
                </div>
            ) : null}
        </div>
    );

    const previewRatioStyle = useMemo(() => {
        const box = parseRatioPreview(activeSize);
        return `${box.width} / ${box.height}`;
    }, [activeSize]);

    return (
        <>
            <div className="flex h-full w-full flex-col overflow-hidden rounded-[inherit]" style={{ background: theme.node.fill, color: theme.node.text }}>
                <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={(e) => void handleRowFileSelected(e)} />

                {/* ── 顶栏：可拖拽空白 + 表格/画廊切换 + 批量导入 & 重试失败 ── */}
                <div
                    className="flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4"
                    style={{ borderColor: theme.node.stroke, background: theme.node.panel }}
                >
                    <div className="flex min-w-0 items-center gap-2">
                        <Table2 className="size-4 shrink-0 opacity-65" />
                        <span className="truncate text-[13.5px] font-semibold tracking-tight">{node.title || "批量创作表"}</span>
                        <span
                            className="shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums"
                            style={{ background: isDark ? "rgba(255,255,255,0.065)" : "rgba(0,0,0,0.05)", color: theme.node.muted }}
                        >
                            {doneCount}/{rows.length}
                        </span>
                    </div>

                    <div {...stopDrag} className="shrink-0">
                        <SlidingTabs<BatchView>
                            size="sm"
                            value={viewMode}
                            onChange={setViewMode}
                            items={[
                                { key: "table", label: "表格", icon: <Table2 className="size-3" /> },
                                { key: "gallery", label: "画廊", icon: <LayoutGrid className="size-3" /> },
                            ]}
                        />
                    </div>

                    <div {...stopDrag} className="flex shrink-0 items-center gap-1.5">
                        {errorRows.length > 0 && runningRows.length === 0 ? (
                            <button
                                type="button"
                                onClick={() => triggerRun(errorRows.map((r) => r.id))}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-90"
                                style={{
                                    backgroundColor: isDark ? "rgba(245,158,11,0.16)" : "rgba(245,158,11,0.14)",
                                    color: isDark ? "#fbbf24" : "#b45309",
                                }}
                            >
                                <RotateCcw className="size-3" />
                                <span>重试失败 ({errorRows.length})</span>
                            </button>
                        ) : null}
                        <button
                            type="button"
                            onClick={() => setImportOpen(true)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-85"
                            style={{ backgroundColor: subtleBtnBg, color: theme.node.text }}
                        >
                            <ListPlus className="size-3.5" />
                            <span>批量导入</span>
                        </button>
                    </div>
                </div>

                {/* ── 共用模板条 ── */}
                <div
                    {...stopDrag}
                    className="flex h-10 shrink-0 items-center gap-2.5 border-b px-4"
                    style={{ borderColor: theme.node.stroke, background: isDark ? "rgba(255,255,255,0.018)" : "rgba(0,0,0,0.015)" }}
                >
                    <span className="shrink-0 text-[11px] font-medium" style={{ color: p.muted }}>
                        模板
                    </span>
                    <input
                        type="text"
                        value={template}
                        onChange={(e) => onConfigChange(node.id, { batchTemplate: e.target.value })}
                        placeholder="共用提示词，使用 {{变量}} 注入每行差异…"
                        className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:opacity-45"
                        style={{ color: theme.node.text }}
                    />
                    {template.includes("{{变量}}") ? (
                        <span
                            className="shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium"
                            style={{ backgroundColor: isDark ? "rgba(59,130,246,0.16)" : "rgba(59,130,246,0.12)", color: isDark ? "#60a5fa" : "#2563eb" }}
                        >
                            {"{{变量}}"}
                        </span>
                    ) : (
                        <button
                            type="button"
                            onClick={insertVarToken}
                            className="shrink-0 cursor-pointer rounded-full border border-dashed px-2 py-0.5 font-mono text-[10px] transition hover:opacity-100"
                            style={{ borderColor: isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.2)", color: p.muted }}
                        >
                            + {"{{变量}}"}
                        </button>
                    )}
                </div>

                {/* ── 主体区域：表格 / 画廊 ── */}
                <div
                    data-canvas-no-zoom
                    className="thin-scrollbar min-h-0 flex-1 overflow-y-auto"
                    onMouseDown={(e) => e.stopPropagation()}
                    onPointerDown={(e) => e.stopPropagation()}
                    onWheel={(e) => e.stopPropagation()}
                >
                    {viewMode === "table" ? (
                        <>
                            {/* 表头 */}
                            <div
                                className="sticky top-0 z-10 grid grid-cols-[20px_28px_56px_1fr_64px_76px] items-center gap-3 border-b px-4 py-1.5 text-[10.5px] font-medium"
                                style={{
                                    borderColor: theme.node.stroke,
                                    color: p.muted,
                                    backgroundColor: theme.node.panel,
                                }}
                            >
                                <div className="flex justify-center">
                                    {renderCheckbox(rows.length > 0 && validSelected.length === rows.length, toggleSelectAll, "全选")}
                                </div>
                                <span className="text-center">#</span>
                                <span>参考</span>
                                <span>变量 / 合成词预览</span>
                                <span className="text-center">产出</span>
                                <span className="text-right">操作</span>
                            </div>

                            {rows.map((row, idx) => {
                                const isSelected = validSelected.includes(row.id);
                                const isBusy = row.status === "loading";
                                const isDrop = dragOverRowId === row.id;
                                const previewPrompt = resolvePromptPreview(template, row.variable);
                                return (
                                    <div
                                        key={row.id}
                                        className="group grid grid-cols-[20px_28px_56px_1fr_64px_76px] items-center gap-3 border-b px-4 py-2.5 transition hover:bg-black/[0.02] dark:hover:bg-white/[0.025]"
                                        style={{
                                            borderColor: theme.node.stroke,
                                            backgroundColor: isSelected ? (isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.025)") : undefined,
                                        }}
                                    >
                                        <div className="flex justify-center">{renderCheckbox(isSelected, () => toggleSelect(row.id), "选择行")}</div>

                                        <span className="text-center font-mono text-[11px] tabular-nums opacity-45">
                                            {String(idx + 1).padStart(2, "0")}
                                        </span>

                                        {/* 参考图槽（支持拖入本地图片） */}
                                        <div
                                            onDragOver={(e) => {
                                                if (e.dataTransfer.types.includes("Files")) {
                                                    e.preventDefault();
                                                    setDragOverRowId(row.id);
                                                }
                                            }}
                                            onDragLeave={() => setDragOverRowId(null)}
                                            onDrop={(e) => {
                                                e.preventDefault();
                                                setDragOverRowId(null);
                                                const file = Array.from(e.dataTransfer.files || []).find((f) => f.type.startsWith("image/"));
                                                if (file) void uploadFileToRow(file, row.id);
                                            }}
                                            className="group/img relative size-12 shrink-0"
                                            style={{
                                                borderRadius: 9,
                                                overflow: "hidden",
                                                clipPath: "inset(0 round 9px)",
                                                background: isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.04)",
                                                outline: isDrop ? "2px dashed #3b82f6" : undefined,
                                                outlineOffset: -2,
                                            }}
                                        >
                                            {uploadingRowId === row.id ? (
                                                <div className="grid size-full place-items-center opacity-70">
                                                    <LoaderCircle className="size-3.5 animate-spin" />
                                                </div>
                                            ) : row.referenceImageUrl ? (
                                                <>
                                                    <img
                                                        src={thumbnailUrl(row.referenceImageUrl, row.referenceStorageKey)}
                                                        alt=""
                                                        className="size-full object-cover"
                                                        style={{ borderRadius: 8 }}
                                                    />
                                                    <button
                                                        type="button"
                                                        onClick={() => updateRow(row.id, { referenceImageUrl: undefined, referenceStorageKey: undefined })}
                                                        className="absolute right-0.5 top-0.5 grid size-4 cursor-pointer place-items-center rounded-full opacity-0 transition group-hover/img:opacity-100"
                                                        style={{ backgroundColor: "rgba(15,15,18,0.8)", color: "#fff" }}
                                                        aria-label="清除参考图"
                                                    >
                                                        <X className="size-2.5" />
                                                    </button>
                                                </>
                                            ) : (
                                                <div className="relative flex size-full items-center justify-center">
                                                    <button
                                                        type="button"
                                                        onClick={() => triggerRowUpload(row.id)}
                                                        className="grid size-full cursor-pointer place-items-center opacity-45 transition hover:opacity-100"
                                                        aria-label="上传参考图"
                                                        title="点击上传或拖入图片"
                                                    >
                                                        <Upload className="size-3.5" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => onPickRowImage(node.id, row.id)}
                                                        className="absolute bottom-0.5 right-0.5 grid size-4 cursor-pointer place-items-center rounded opacity-0 transition group-hover/img:opacity-95"
                                                        style={{ backgroundColor: "rgba(15,15,18,0.78)", color: "#fff" }}
                                                        aria-label="从资产库选择"
                                                        title="资产库"
                                                    >
                                                        <FolderOpen className="size-2.5" />
                                                    </button>
                                                </div>
                                            )}
                                        </div>

                                        {/* 变量输入 + 实时合成词预览 */}
                                        <div className="min-w-0 space-y-0.5">
                                            <input
                                                type="text"
                                                value={row.variable}
                                                onChange={(e) => updateRow(row.id, { variable: e.target.value })}
                                                placeholder="输入该行变量…"
                                                className="w-full rounded-md bg-transparent px-1.5 py-1 text-[12.5px] font-medium outline-none transition placeholder:opacity-45 focus:bg-black/[0.03] dark:focus:bg-white/[0.045]"
                                                style={{ color: theme.node.text }}
                                            />
                                            {template.trim() ? (
                                                <div className="truncate px-1.5 text-[10.5px]" style={{ color: p.faint }} title={previewPrompt}>
                                                    {previewPrompt}
                                                </div>
                                            ) : null}
                                        </div>

                                        {/* 产出预览（56px 圆角缩略图，点击走全局大图预览） */}
                                        <div className="flex justify-center">
                                            {isBusy ? (
                                                <button
                                                    type="button"
                                                    onClick={() => cancelRun(row.id)}
                                                    className="flex size-12 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-[9px] text-[9.5px] font-medium text-[#ef4444]"
                                                    style={{ backgroundColor: isDark ? "rgba(239,68,68,0.14)" : "rgba(239,68,68,0.1)" }}
                                                >
                                                    <LoaderCircle className="size-3.5 animate-spin" />
                                                    <span>取消</span>
                                                </button>
                                            ) : row.resultUrl ? (
                                                <button
                                                    type="button"
                                                    onClick={() => openGlobalPreview(row)}
                                                    className="group/res relative size-12 cursor-zoom-in transition hover:opacity-95"
                                                    style={{ borderRadius: 9, overflow: "hidden", clipPath: "inset(0 round 9px)" }}
                                                >
                                                    <img src={thumbnailUrl(row.resultUrl)} alt="" className="size-full object-cover" style={{ borderRadius: 8 }} />
                                                </button>
                                            ) : row.status === "success" ? (
                                                <CheckCircle2 className="size-4 text-emerald-500" />
                                            ) : row.status === "error" ? (
                                                <Tooltip title={row.errorMessage || "生成失败"}>
                                                    <span className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-red-500">
                                                        <AlertCircle className="size-3.5" />
                                                        失败
                                                    </span>
                                                </Tooltip>
                                            ) : (
                                                <span className="text-xs opacity-25">—</span>
                                            )}
                                        </div>

                                        {/* 行操作 */}
                                        <div className="flex items-center justify-end gap-0.5 opacity-60 transition group-hover:opacity-100">
                                            {row.resultNodeId ? (
                                                <button
                                                    type="button"
                                                    onClick={() => onFocusNode?.(row.resultNodeId!)}
                                                    aria-label="定位节点"
                                                    title="定位节点"
                                                    className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/5 dark:hover:bg-white/10"
                                                >
                                                    <LocateFixed className="size-3" />
                                                </button>
                                            ) : null}
                                            {isBusy ? (
                                                <button
                                                    type="button"
                                                    onClick={() => cancelRun(row.id)}
                                                    aria-label="取消"
                                                    className="grid size-6 cursor-pointer place-items-center rounded-md text-[#ef4444] transition hover:bg-red-500/10"
                                                >
                                                    <Square className="size-2.5 fill-current" />
                                                </button>
                                            ) : (
                                                <button
                                                    type="button"
                                                    disabled={!row.variable.trim() && !row.referenceImageUrl && !template.trim()}
                                                    onClick={() => triggerRun([row.id])}
                                                    aria-label="运行此行"
                                                    title="运行此行"
                                                    className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/5 disabled:opacity-25 dark:hover:bg-white/10"
                                                >
                                                    <RefreshCw className="size-3" />
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={() => duplicateRow(row.id)}
                                                aria-label="复制行"
                                                title="复制行"
                                                className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/5 dark:hover:bg-white/10"
                                            >
                                                <Copy className="size-3" />
                                            </button>
                                            {renderDeleteButton(row)}
                                        </div>
                                    </div>
                                );
                            })}
                        </>
                    ) : (
                        /* 画廊对比视图 */
                        <div className="grid auto-rows-fr grid-cols-2 gap-3 p-3.5 lg:grid-cols-3">
                            {rows.map((row, idx) => {
                                const isSelected = validSelected.includes(row.id);
                                const isBusy = row.status === "loading";
                                return (
                                    <div
                                        key={row.id}
                                        className="group flex h-full flex-col gap-2 rounded-[12px] p-2.5 transition"
                                        style={{
                                            backgroundColor: panelBg,
                                            outline: isSelected ? `1.5px solid ${isDark ? "rgba(255,255,255,0.65)" : "#171717"}` : undefined,
                                        }}
                                    >
                                        <div
                                            className="relative flex h-[176px] w-full items-center justify-center overflow-hidden p-2"
                                            style={{
                                                borderRadius: 9,
                                                backgroundColor: isDark ? "rgba(255,255,255,0.032)" : "rgba(0,0,0,0.025)",
                                            }}
                                        >
                                            <div
                                                className="relative flex max-h-full max-w-full items-center justify-center overflow-hidden"
                                                style={{
                                                    aspectRatio: previewRatioStyle,
                                                    height: activeSize === "16:9" || activeSize === "4:3" ? undefined : "100%",
                                                    width: activeSize === "16:9" || activeSize === "4:3" ? "100%" : undefined,
                                                    borderRadius: 8,
                                                    clipPath: "inset(0 round 8px)",
                                                    backgroundColor: isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.045)",
                                                }}
                                            >
                                            {isBusy ? (
                                                <div className="flex flex-col items-center gap-2">
                                                    <LoaderCircle className="size-5 animate-spin opacity-75" />
                                                    <button
                                                        type="button"
                                                        onClick={() => cancelRun(row.id)}
                                                        className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[10px] font-medium text-white"
                                                        style={{ backgroundColor: "rgba(220,38,38,0.88)" }}
                                                    >
                                                        <Square className="size-2 fill-current" />
                                                        取消
                                                    </button>
                                                </div>
                                            ) : row.resultUrl ? (
                                                <button type="button" onClick={() => openGlobalPreview(row)} className="size-full cursor-zoom-in">
                                                    <img
                                                        src={thumbnailUrl(row.resultUrl)}
                                                        alt={row.variable}
                                                        className="size-full object-cover"
                                                        style={{ borderRadius: 7 }}
                                                    />
                                                </button>
                                            ) : row.status === "error" ? (
                                                <div className="flex flex-col items-center gap-1 px-2 text-center text-[10.5px] text-red-500">
                                                    <AlertCircle className="size-4" />
                                                    <span className="line-clamp-2">{row.errorMessage || "生成失败"}</span>
                                                </div>
                                            ) : (
                                                <button
                                                    type="button"
                                                    onClick={() => triggerRun([row.id])}
                                                    className="flex cursor-pointer flex-col items-center gap-1 text-[11px] opacity-50 transition hover:opacity-100"
                                                >
                                                    <RefreshCw className="size-4" />
                                                    <span>待生成</span>
                                                </button>
                                            )}
                                            </div>

                                            <span
                                                className="pointer-events-none absolute left-1.5 top-1.5 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold backdrop-blur-md"
                                                style={{ backgroundColor: "rgba(15,15,18,0.72)", color: "#fff" }}
                                            >
                                                {String(idx + 1).padStart(2, "0")}
                                            </span>
                                        </div>

                                        <div className="flex items-center justify-between gap-1.5">
                                            <div className="flex min-w-0 items-center gap-1.5">
                                                {renderCheckbox(isSelected, () => toggleSelect(row.id), "选择")}
                                                <input
                                                    type="text"
                                                    value={row.variable}
                                                    onChange={(e) => updateRow(row.id, { variable: e.target.value })}
                                                    placeholder="变量名…"
                                                    className="min-w-0 flex-1 bg-transparent text-xs font-medium outline-none"
                                                    style={{ color: p.text }}
                                                />
                                            </div>
                                            <div className="flex shrink-0 items-center gap-0.5 opacity-55 transition group-hover:opacity-100">
                                                {row.resultNodeId ? (
                                                    <button
                                                        type="button"
                                                        onClick={() => onFocusNode?.(row.resultNodeId!)}
                                                        aria-label="定位"
                                                        className="grid size-5 cursor-pointer place-items-center rounded transition hover:bg-black/5 dark:hover:bg-white/10"
                                                    >
                                                        <LocateFixed className="size-3" />
                                                    </button>
                                                ) : null}
                                                <button
                                                    type="button"
                                                    onClick={() => triggerRun([row.id])}
                                                    aria-label="重跑"
                                                    className="grid size-5 cursor-pointer place-items-center rounded transition hover:bg-black/5 dark:hover:bg-white/10"
                                                >
                                                    <RefreshCw className="size-3" />
                                                </button>
                                                {renderDeleteButton(row, "size-3", "size-5")}
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                {/* ── 影棚底栏：对齐分镜表（+行 + 官方内联 ModelPicker + 居中参数 Popover + 无图标主按钮） ── */}
                <div
                    {...stopDrag}
                    className="flex h-12 shrink-0 items-center justify-between gap-2 border-t px-3.5"
                    style={{ borderColor: theme.node.stroke, background: theme.node.panel }}
                >
                    <div className="flex min-w-0 items-center gap-1.5">
                        <button
                            type="button"
                            onClick={addRow}
                            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-85"
                            style={{ backgroundColor: subtleBtnBg, color: theme.node.text }}
                        >
                            <Plus className="size-3.5" />
                            <span>添加行</span>
                        </button>

                        <span className="mx-0.5 h-4 w-px shrink-0" style={{ backgroundColor: theme.node.stroke }} />

                        {config ? (
                            <div className="max-w-[216px] min-w-[120px]">
                                <ModelPicker
                                    variant="ghost"
                                    plainLabel
                                    modelScope="builtin"
                                    config={config}
                                    value={effectiveModel}
                                    onChange={(next) => {
                                        setModel(next);
                                        persistParams({ model: next });
                                    }}
                                    capability="image"
                                    onMissingConfig={onMissingConfig}
                                    className="!h-7 !text-xs"
                                />
                            </div>
                        ) : null}

                        <Popover trigger="click" placement="top" open={paramsOpen} onOpenChange={setParamsOpen} content={paramsPopoverContent}>
                            <button
                                type="button"
                                aria-label="生成参数"
                                title="比例与分辨率"
                                className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-[7px] transition hover:opacity-85"
                                style={{ backgroundColor: paramsOpen ? subtleBtnBg : panelBg, color: p.muted }}
                            >
                                <SlidersHorizontal className="size-3.5" />
                            </button>
                        </Popover>
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5">
                        {validSelected.length > 0 ? (
                            <button
                                type="button"
                                onClick={() => setSelectedIds([])}
                                className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-100"
                                style={{ color: p.muted }}
                            >
                                已选 {validSelected.length} · 清空
                            </button>
                        ) : null}

                        {runningRows.length === 0 && totalPoints != null && targetRows.length > 0 ? (
                            <Tooltip
                                placement="top"
                                title={
                                    creditsInsufficient
                                        ? `积分不足：本次需 ${totalPoints} 积分，可用 ${creditsBalance}`
                                        : totalPoints === 0
                                          ? "本次免费"
                                          : `预计消耗 ${totalPoints} 积分（${targetRows.length} 张）`
                                }
                            >
                                <span
                                    className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${
                                        creditsInsufficient ? "text-[#dc2626]" : totalPoints === 0 ? "opacity-55" : "opacity-75"
                                    }`}
                                    style={creditsInsufficient ? undefined : { color: theme.node.text }}
                                >
                                    <CreditSymbol className="text-[11.5px]" />
                                    <span>{totalPoints}</span>
                                    {creditsInsufficient ? <span className="text-[11px]">积分不足</span> : null}
                                </span>
                            </Tooltip>
                        ) : null}

                        {runningRows.length > 0 ? (
                            <Button
                                danger
                                type="primary"
                                autoInsertSpace={false}
                                style={{ color: "#fff" }}
                                icon={<Square className="size-2.5 fill-current" />}
                                onClick={() => cancelRun()}
                            >
                                取消生成
                            </Button>
                        ) : (
                            <Button
                                type="primary"
                                autoInsertSpace={false}
                                disabled={!targetRows.length || creditsInsufficient}
                                onClick={() => triggerRun(validSelected.length ? validSelected : undefined)}
                            >
                                {validSelected.length ? `运行 (${targetRows.length})` : `运行 ${targetRows.length}`}
                            </Button>
                        )}
                    </div>
                </div>
            </div>

            {/* ── 批量导入多行弹窗 ── */}
            <Modal
                title={null}
                open={importOpen}
                onCancel={() => setImportOpen(false)}
                closable={false}
                footer={null}
                width={500}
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
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                            <span className="flex size-7 items-center justify-center rounded-lg" style={{ backgroundColor: subtleBtnBg, color: p.text }}>
                                <ListPlus className="size-4" />
                            </span>
                            <span className="text-[15px] font-semibold" style={{ color: p.text }}>
                                批量导入变量
                            </span>
                        </div>
                        <button
                            type="button"
                            aria-label="关闭"
                            onClick={() => setImportOpen(false)}
                            className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                            style={{ color: p.muted }}
                        >
                            <X className="size-4" />
                        </button>
                    </div>

                    <SettingsSection title="每行一条变量">
                        <Input.TextArea
                            rows={6}
                            value={importDraft}
                            onChange={(e) => setImportDraft(e.target.value)}
                            placeholder={"清晨阳光石材台面\n赛博霓虹雨夜街角\n复古木质书桌暖光"}
                            style={{ resize: "none", backgroundColor: inputBg }}
                        />
                    </SettingsSection>

                    <SettingsSection title="写入方式">
                        <SettingsSegmented
                            value={importMode}
                            onChange={(v) => setImportMode(v as "append" | "replace")}
                            items={[
                                { key: "append", label: "追加" },
                                { key: "replace", label: "替换" },
                            ]}
                        />
                    </SettingsSection>

                    <div className="flex justify-end gap-2 pt-1">
                        <Button autoInsertSpace={false} onClick={() => setImportOpen(false)}>
                            取消
                        </Button>
                        <Button type="primary" autoInsertSpace={false} disabled={!importDraft.trim()} onClick={handleImportSubmit}>
                            导入
                        </Button>
                    </div>
                </div>
            </Modal>
        </>
    );
}
