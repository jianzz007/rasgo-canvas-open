import { Input, InputNumber, Modal, Select, Switch } from "antd";
import { useEffect, useState } from "react";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import {
    ALL_IMAGE_QUALITIES,
    ALL_IMAGE_RATIOS,
    ALL_IMAGE_RESOLUTIONS,
    formatImageResolutionLabel,
    IMAGE_SPEC_PRESETS,
    sanitizeImageModelSpec,
    summarizeImageModelSpec,
    type ImageModelSpec,
} from "@/lib/image/image-model-spec";
import { useThemeStore } from "@/stores/use-theme-store";

export type ImageSpecCopySource = {
    key: string;
    label: string;
    spec: ImageModelSpec;
};

export type ImageModelEditPayload = {
    label: string;
    labelChanged: boolean;
    spec: ImageModelSpec | null;
    specChanged: boolean;
};

type Props = {
    open: boolean;
    modelName: string;
    modelLabel?: string;
    initialSpec?: ImageModelSpec | null;
    copySources?: ImageSpecCopySource[];
    saving?: boolean;
    onSave: (payload: ImageModelEditPayload) => void | Promise<void>;
    onClose: () => void;
};

const DEFAULT_DRAFT_SPEC: ImageModelSpec = IMAGE_SPEC_PRESETS[0].spec;

const QUALITY_LABELS: Record<string, string> = {
    auto: "自动",
    high: "高",
    medium: "中",
    low: "低",
    standard: "标准",
    hd: "高清",
};

const RATIO_SHAPE: Record<string, { w: number; h: number }> = {
    "1:1": { w: 12, h: 12 },
    "2:3": { w: 9, h: 13 },
    "3:2": { w: 13, h: 9 },
    "4:3": { w: 13, h: 10 },
    "3:4": { w: 10, h: 13 },
    "16:9": { w: 15, h: 8.5 },
    "9:16": { w: 8.5, h: 15 },
    "21:9": { w: 16, h: 7 },
    auto: { w: 0, h: 0 },
};

function cloneSpec(spec: ImageModelSpec): ImageModelSpec {
    const base = spec.metaOnly || !Array.isArray(spec.ratios) ? DEFAULT_DRAFT_SPEC : spec;
    return {
        ratios: [...base.ratios],
        allowCustomSize: base.allowCustomSize !== false,
        resolutions: base.resolutions ? [...base.resolutions] : null,
        defaultResolution: base.defaultResolution,
        qualities: base.qualities ? [...base.qualities] : null,
        defaultQuality: base.defaultQuality,
        maxCount: base.maxCount ?? 8,
        transparentBackground: Boolean(base.transparentBackground),
        hint: spec.hint || "",
        description: spec.description || "",
    };
}

function qualityLabel(value: string): string {
    return QUALITY_LABELS[value.toLowerCase()] || value;
}

function resolutionLabel(value: string): string {
    return value.toLowerCase() === "auto" ? "自动" : formatImageResolutionLabel(value);
}

export function ModelImageSpecModal({
    open,
    modelName,
    modelLabel = "",
    initialSpec,
    copySources = [],
    saving = false,
    onSave,
    onClose,
}: Props) {
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [activeTab, setActiveTab] = useState<"basic" | "params">("basic");
    const [labelDraft, setLabelDraft] = useState(modelLabel);
    const [draft, setDraft] = useState<ImageModelSpec>(() => cloneSpec(initialSpec || DEFAULT_DRAFT_SPEC));
    const [specEnabled, setSpecEnabled] = useState(Boolean(initialSpec && !initialSpec.metaOnly));
    const [specDirty, setSpecDirty] = useState(false);

    useEffect(() => {
        if (!open) return;
        setActiveTab("basic");
        setLabelDraft(modelLabel || "");
        setDraft(cloneSpec(initialSpec || DEFAULT_DRAFT_SPEC));
        setSpecEnabled(Boolean(initialSpec && !initialSpec.metaOnly));
        setSpecDirty(false);
    }, [open, initialSpec, modelLabel]);

    const updateSpec = (updater: (prev: ImageModelSpec) => ImageModelSpec) => {
        setSpecEnabled(true);
        setSpecDirty(true);
        setDraft(updater);
    };

    const updateMeta = (patch: Partial<Pick<ImageModelSpec, "description" | "hint">>) => {
        setSpecDirty(true);
        setDraft((prev) => ({ ...prev, ...patch }));
    };

    const applySpec = (spec: ImageModelSpec) => {
        const cloned = cloneSpec(spec);
        cloned.description = draft.description || cloned.description || "";
        cloned.hint = draft.hint || cloned.hint || "";
        setSpecEnabled(true);
        setSpecDirty(true);
        setDraft(cloned);
    };

    const toggleRatio = (ratio: string) => {
        updateSpec((prev) => {
            const exists = prev.ratios.includes(ratio);
            if (exists && prev.ratios.length <= 1) return prev;
            return {
                ...prev,
                ratios: exists ? prev.ratios.filter((r) => r !== ratio) : [...prev.ratios, ratio],
            };
        });
    };

    const toggleResolution = (res: string) => {
        updateSpec((prev) => {
            const list = prev.resolutions || [];
            const exists = list.includes(res);
            const next = exists ? list.filter((r) => r !== res) : [...list, res];
            // 保持预设顺序，视觉更整齐
            const ordered = ALL_IMAGE_RESOLUTIONS.filter((item) => next.includes(item));
            const extras = next.filter((item) => !(ALL_IMAGE_RESOLUTIONS as readonly string[]).includes(item));
            const merged = [...ordered, ...extras];
            return {
                ...prev,
                resolutions: merged.length ? merged : null,
                defaultResolution: merged.length
                    ? merged.includes(prev.defaultResolution || "")
                        ? prev.defaultResolution
                        : merged[0]
                    : undefined,
            };
        });
    };

    const toggleQuality = (q: string) => {
        updateSpec((prev) => {
            const list = prev.qualities || [];
            const exists = list.includes(q);
            const next = exists ? list.filter((item) => item !== q) : [...list, q];
            const ordered = ALL_IMAGE_QUALITIES.filter((item) => next.includes(item));
            const extras = next.filter((item) => !(ALL_IMAGE_QUALITIES as readonly string[]).includes(item));
            const merged = [...ordered, ...extras];
            return {
                ...prev,
                qualities: merged.length ? merged : null,
                defaultQuality: merged.length
                    ? merged.includes(prev.defaultQuality || "")
                        ? prev.defaultQuality
                        : merged[0]
                    : undefined,
            };
        });
    };

    const handleSave = () => {
        const normalizedLabel = labelDraft.replace(/\r?\n/g, " ").trim();
        const initialNormalizedLabel = (modelLabel || "").replace(/\r?\n/g, " ").trim();
        const labelChanged = normalizedLabel !== initialNormalizedLabel;

        let nextSpec: ImageModelSpec | null = initialSpec || null;
        if (specDirty) {
            if (!specEnabled) {
                const hint = (draft.hint || "").replace(/\r?\n/g, " ").trim().slice(0, 120);
                const description = (draft.description || "").replace(/\r\n/g, "\n").trim().slice(0, 600);
                nextSpec =
                    hint || description
                        ? sanitizeImageModelSpec({
                              metaOnly: true,
                              ...(hint ? { hint } : {}),
                              ...(description ? { description } : {}),
                          })
                        : null;
            } else {
                nextSpec = sanitizeImageModelSpec({ ...draft, metaOnly: undefined });
            }
        }

        if (!labelChanged && !specDirty) {
            onClose();
            return;
        }

        void onSave({
            label: normalizedLabel,
            labelChanged,
            spec: nextSpec,
            specChanged: specDirty,
        });
    };

    const handleResetSpec = () => {
        const normalizedLabel = labelDraft.replace(/\r?\n/g, " ").trim();
        const initialNormalizedLabel = (modelLabel || "").replace(/\r?\n/g, " ").trim();
        const hint = (draft.hint || "").replace(/\r?\n/g, " ").trim().slice(0, 120);
        const description = (draft.description || "").replace(/\r\n/g, "\n").trim().slice(0, 600);
        const nextSpec =
            hint || description
                ? sanitizeImageModelSpec({
                      metaOnly: true,
                      ...(hint ? { hint } : {}),
                      ...(description ? { description } : {}),
                  })
                : null;
        void onSave({
            label: normalizedLabel,
            labelChanged: normalizedLabel !== initialNormalizedLabel,
            spec: nextSpec,
            specChanged: true,
        });
    };

    const textPrimary = isDark ? "#eceef2" : "#171717";
    const textSecondary = isDark ? "#c4c7ce" : "#404040";
    const textMuted = isDark ? "#8b909a" : "#737373";
    const dividerColor = isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.06)";
    const cardSurfaceStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.035)" : "rgba(0, 0, 0, 0.022)",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
    };
    const pillStyle = (selected: boolean) =>
        selected
            ? {
                  backgroundColor: isDark ? "#f5f5f5" : "#171717",
                  color: isDark ? "#171717" : "#fafafa",
                  border: "1px solid transparent",
              }
            : {
                  backgroundColor: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.035)",
                  color: isDark ? "#c4c7ce" : "#525252",
                  border: isDark ? "1px solid rgba(255, 255, 255, 0.09)" : "1px solid rgba(0, 0, 0, 0.08)",
              };
    const toggleTileStyle = (checked: boolean) => ({
        backgroundColor: checked
            ? isDark
                ? "rgba(255, 255, 255, 0.08)"
                : "rgba(0, 0, 0, 0.045)"
            : isDark
              ? "rgba(255, 255, 255, 0.025)"
              : "rgba(0, 0, 0, 0.015)",
        border: checked
            ? isDark
                ? "1px solid rgba(255, 255, 255, 0.2)"
                : "1px solid rgba(0, 0, 0, 0.18)"
            : isDark
              ? "1px solid rgba(255, 255, 255, 0.07)"
              : "1px solid rgba(0, 0, 0, 0.06)",
    });

    const summaryText = specEnabled ? summarizeImageModelSpec(draft) : "跟随内置默认";
    const omitResolution = !draft.resolutions || draft.resolutions.length === 0;
    const omitQuality = !draft.qualities || draft.qualities.length === 0;
    const hasExistingCustom = Boolean(initialSpec && !initialSpec.metaOnly);

    return (
        <Modal
            title={
                <div className="pr-6">
                    <div className="text-[15px] font-semibold leading-snug" style={{ color: textPrimary }}>
                        编辑生图模型
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] font-normal">
                        <span
                            className="inline-flex max-w-full items-center truncate rounded-md px-1.5 py-0.5 font-mono"
                            style={{
                                backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.045)",
                                color: textSecondary,
                            }}
                            title={modelName}
                        >
                            {modelName}
                        </span>
                        <span
                            className="inline-flex items-center rounded-md px-1.5 py-0.5"
                            style={{
                                backgroundColor: specEnabled
                                    ? isDark
                                        ? "rgba(255, 255, 255, 0.1)"
                                        : "rgba(0, 0, 0, 0.06)"
                                    : "transparent",
                                color: specEnabled ? textPrimary : textMuted,
                                border: specEnabled
                                    ? "1px solid transparent"
                                    : isDark
                                      ? "1px solid rgba(255,255,255,0.08)"
                                      : "1px solid rgba(0,0,0,0.07)",
                            }}
                        >
                            {summaryText}
                        </span>
                    </div>
                </div>
            }
            open={open}
            width={580}
            centered
            destroyOnHidden
            maskClosable={!saving}
            onCancel={onClose}
            footer={
                <div className="flex items-center justify-between gap-3 pt-1">
                    <div>
                        {hasExistingCustom ? (
                            <SurfaceButton size="sm" variant="danger" disabled={saving} onClick={handleResetSpec}>
                                恢复内置默认
                            </SurfaceButton>
                        ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                        <SurfaceButton size="sm" variant="secondary" disabled={saving} onClick={onClose}>
                            取消
                        </SurfaceButton>
                        <SurfaceButton size="sm" variant="primary" disabled={saving} onClick={handleSave}>
                            {saving ? "保存中…" : "保存"}
                        </SurfaceButton>
                    </div>
                </div>
            }
        >
            <div className="space-y-4 pt-2">
                <SlidingTabs
                    value={activeTab}
                    onChange={(key) => setActiveTab(key as "basic" | "params")}
                    items={[
                        { key: "basic", label: "基本信息" },
                        { key: "params", label: "参数规格" },
                    ]}
                />

                {activeTab === "basic" ? (
                    <div className="space-y-3.5">
                        <div className="space-y-1.5">
                            <div className="text-[12px] font-medium" style={{ color: textSecondary }}>
                                显示名称
                            </div>
                            <Input
                                value={labelDraft}
                                maxLength={60}
                                allowClear
                                placeholder={`留空使用 ${modelName}`}
                                onChange={(e) => setLabelDraft(e.target.value.replace(/\r?\n/g, " "))}
                            />
                        </div>

                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between">
                                <span className="text-[12px] font-medium" style={{ color: textSecondary }}>
                                    悬停说明
                                </span>
                                <span className="text-[11px] tabular-nums" style={{ color: textMuted }}>
                                    {(draft.description || "").length}/600
                                </span>
                            </div>
                            <Input.TextArea
                                value={draft.description || ""}
                                rows={3}
                                maxLength={600}
                                placeholder="模型下拉悬停时在右侧浮出"
                                onChange={(e) => updateMeta({ description: e.target.value })}
                            />
                            {draft.description?.trim() ? (
                                <div className="rounded-lg px-3 py-2 text-[11px] leading-[18px]" style={cardSurfaceStyle}>
                                    <div className="mb-0.5 font-medium" style={{ color: textPrimary }}>
                                        {labelDraft.trim() || modelName}
                                    </div>
                                    <div className="whitespace-pre-line" style={{ color: textMuted }}>
                                        {draft.description.trim()}
                                    </div>
                                </div>
                            ) : null}
                        </div>

                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between">
                                <span className="text-[12px] font-medium" style={{ color: textSecondary }}>
                                    面板顶部提示
                                </span>
                                <span className="text-[11px] tabular-nums" style={{ color: textMuted }}>
                                    {(draft.hint || "").length}/120
                                </span>
                            </div>
                            <Input
                                value={draft.hint || ""}
                                maxLength={120}
                                allowClear
                                placeholder="例如：支持 8K 与透明背景"
                                onChange={(e) => updateMeta({ hint: e.target.value.replace(/\r?\n/g, " ") })}
                            />
                            {draft.hint?.trim() ? (
                                <div
                                    className="rounded-lg px-2.5 py-1.5 text-[11px]"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.035)",
                                        color: textMuted,
                                    }}
                                >
                                    {draft.hint.trim()}
                                </div>
                            ) : null}
                        </div>
                    </div>
                ) : (
                    <div className="space-y-3">
                        {/* 总开关 + 预设 */}
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5" style={cardSurfaceStyle}>
                            <div className="flex items-center gap-2.5">
                                <Switch
                                    size="small"
                                    checked={specEnabled}
                                    onChange={(checked) => {
                                        setSpecEnabled(checked);
                                        setSpecDirty(true);
                                    }}
                                />
                                <span className="text-[13px] font-medium" style={{ color: textPrimary }}>
                                    自定义参数规格
                                </span>
                            </div>
                            {copySources.length > 0 ? (
                                <Select
                                    size="small"
                                    placeholder="复制其他模型"
                                    className="w-[176px]"
                                    value={null}
                                    options={copySources.map((src) => ({ value: src.key, label: src.label }))}
                                    onChange={(key) => {
                                        const found = copySources.find((src) => src.key === key);
                                        if (found) applySpec(found.spec);
                                    }}
                                />
                            ) : null}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                            {IMAGE_SPEC_PRESETS.map((preset) => (
                                <button
                                    key={preset.key}
                                    type="button"
                                    title={preset.description}
                                    onClick={() => applySpec(preset.spec)}
                                    className="cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-opacity hover:opacity-85"
                                    style={pillStyle(false)}
                                >
                                    {preset.label}
                                </button>
                            ))}
                        </div>

                        <div className={`space-y-3 transition-opacity ${specEnabled ? "opacity-100" : "opacity-55"}`}>
                            {/* 比例 + 自定义尺寸 */}
                            <div className="space-y-2 rounded-xl p-3" style={cardSurfaceStyle}>
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-[12px] font-medium" style={{ color: textPrimary }}>
                                        画幅比例
                                    </span>
                                    <div className="flex items-center gap-2 text-[11px]" style={{ color: textMuted }}>
                                        <span>自定义 W×H</span>
                                        <Switch
                                            size="small"
                                            checked={draft.allowCustomSize !== false}
                                            onChange={(checked) => updateSpec((prev) => ({ ...prev, allowCustomSize: checked }))}
                                        />
                                    </div>
                                </div>
                                <div className="grid grid-cols-5 gap-1.5 sm:grid-cols-9">
                                    {ALL_IMAGE_RATIOS.map((ratio) => {
                                        const active = draft.ratios.includes(ratio);
                                        const shape = RATIO_SHAPE[ratio] || { w: 12, h: 12 };
                                        return (
                                            <button
                                                key={ratio}
                                                type="button"
                                                onClick={() => toggleRatio(ratio)}
                                                className="flex h-[50px] cursor-pointer flex-col items-center justify-center gap-1 rounded-lg text-[10px] font-medium transition-all"
                                                style={pillStyle(active)}
                                            >
                                                {shape.w > 0 ? (
                                                    <span
                                                        className="rounded-[2px] border"
                                                        style={{
                                                            width: shape.w,
                                                            height: shape.h,
                                                            borderColor: "currentColor",
                                                            opacity: active ? 0.92 : 0.6,
                                                        }}
                                                    />
                                                ) : (
                                                    <span className="text-[11px] leading-none opacity-80">✦</span>
                                                )}
                                                <span className="leading-none">{ratio === "auto" ? "自动" : ratio}</span>
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>

                            {/* 分辨率 */}
                            <div className="space-y-2 rounded-xl p-3" style={cardSurfaceStyle}>
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[12px] font-medium" style={{ color: textPrimary }}>
                                            分辨率
                                        </span>
                                        {omitResolution ? (
                                            <span className="text-[11px]" style={{ color: textMuted }}>
                                                隐藏并省略字段
                                            </span>
                                        ) : null}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => updateSpec((prev) => ({ ...prev, resolutions: null, defaultResolution: undefined }))}
                                        className="cursor-pointer text-[11px] transition-opacity hover:opacity-80"
                                        style={{ color: omitResolution ? textPrimary : textMuted }}
                                    >
                                        {omitResolution ? "已省略" : "全部关闭"}
                                    </button>
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                    {ALL_IMAGE_RESOLUTIONS.map((res) => {
                                        const active = Boolean(draft.resolutions?.includes(res));
                                        return (
                                            <button
                                                key={res}
                                                type="button"
                                                onClick={() => toggleResolution(res)}
                                                className="h-7 min-w-[52px] cursor-pointer rounded-lg px-2.5 text-[12px] font-medium transition-all"
                                                style={pillStyle(active)}
                                            >
                                                {resolutionLabel(res)}
                                            </button>
                                        );
                                    })}
                                </div>
                                {!omitResolution && draft.resolutions!.length > 1 ? (
                                    <div className="flex flex-wrap items-center gap-1.5 border-t pt-2" style={{ borderColor: dividerColor }}>
                                        <span className="mr-1 text-[11px]" style={{ color: textMuted }}>
                                            默认
                                        </span>
                                        {draft.resolutions!.map((res) => {
                                            const isDef = (draft.defaultResolution || draft.resolutions![0]) === res;
                                            return (
                                                <button
                                                    key={res}
                                                    type="button"
                                                    onClick={() => updateSpec((prev) => ({ ...prev, defaultResolution: res }))}
                                                    className="h-6 cursor-pointer rounded-md px-2 text-[11px] font-medium transition-all"
                                                    style={
                                                        isDef
                                                            ? {
                                                                  backgroundColor: isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.1)",
                                                                  color: textPrimary,
                                                              }
                                                            : { color: textMuted }
                                                    }
                                                >
                                                    {resolutionLabel(res)}
                                                </button>
                                            );
                                        })}
                                    </div>
                                ) : null}
                            </div>

                            {/* 画质 */}
                            <div className="space-y-2 rounded-xl p-3" style={cardSurfaceStyle}>
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[12px] font-medium" style={{ color: textPrimary }}>
                                            画质
                                        </span>
                                        {omitQuality ? (
                                            <span className="text-[11px]" style={{ color: textMuted }}>
                                                隐藏并省略字段
                                            </span>
                                        ) : null}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => updateSpec((prev) => ({ ...prev, qualities: null, defaultQuality: undefined }))}
                                        className="cursor-pointer text-[11px] transition-opacity hover:opacity-80"
                                        style={{ color: omitQuality ? textPrimary : textMuted }}
                                    >
                                        {omitQuality ? "已省略" : "全部关闭"}
                                    </button>
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                    {ALL_IMAGE_QUALITIES.map((q) => {
                                        const active = Boolean(draft.qualities?.includes(q));
                                        return (
                                            <button
                                                key={q}
                                                type="button"
                                                onClick={() => toggleQuality(q)}
                                                className="h-7 min-w-[52px] cursor-pointer rounded-lg px-2.5 text-[12px] font-medium transition-all"
                                                style={pillStyle(active)}
                                            >
                                                {qualityLabel(q)}
                                            </button>
                                        );
                                    })}
                                </div>
                                {!omitQuality && draft.qualities!.length > 1 ? (
                                    <div className="flex flex-wrap items-center gap-1.5 border-t pt-2" style={{ borderColor: dividerColor }}>
                                        <span className="mr-1 text-[11px]" style={{ color: textMuted }}>
                                            默认
                                        </span>
                                        {draft.qualities!.map((q) => {
                                            const isDef = (draft.defaultQuality || draft.qualities![0]) === q;
                                            return (
                                                <button
                                                    key={q}
                                                    type="button"
                                                    onClick={() => updateSpec((prev) => ({ ...prev, defaultQuality: q }))}
                                                    className="h-6 cursor-pointer rounded-md px-2 text-[11px] font-medium transition-all"
                                                    style={
                                                        isDef
                                                            ? {
                                                                  backgroundColor: isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.1)",
                                                                  color: textPrimary,
                                                              }
                                                            : { color: textMuted }
                                                    }
                                                >
                                                    {qualityLabel(q)}
                                                </button>
                                            );
                                        })}
                                    </div>
                                ) : null}
                            </div>

                            {/* 最大张数 + 透明背景 */}
                            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                                <div className="flex items-center justify-between gap-2 rounded-xl px-3 py-2.5" style={cardSurfaceStyle}>
                                    <span className="text-[12px] font-medium" style={{ color: textPrimary }}>
                                        最大张数
                                    </span>
                                    <div className="flex items-center gap-1.5">
                                        {[1, 4, 8].map((n) => (
                                            <button
                                                key={n}
                                                type="button"
                                                onClick={() => updateSpec((prev) => ({ ...prev, maxCount: n }))}
                                                className="h-6 min-w-[26px] cursor-pointer rounded-md px-1.5 text-[11px] font-medium tabular-nums"
                                                style={pillStyle((draft.maxCount ?? 8) === n)}
                                            >
                                                {n}
                                            </button>
                                        ))}
                                        <InputNumber
                                            size="small"
                                            min={1}
                                            max={16}
                                            value={draft.maxCount ?? 8}
                                            className="!w-[56px]"
                                            onChange={(val) =>
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    maxCount: Math.max(1, Math.min(16, Math.floor(Number(val) || 1))),
                                                }))
                                            }
                                        />
                                    </div>
                                </div>

                                <div
                                    className="flex cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2.5 transition-colors"
                                    style={toggleTileStyle(Boolean(draft.transparentBackground))}
                                    onClick={() => updateSpec((prev) => ({ ...prev, transparentBackground: !prev.transparentBackground }))}
                                >
                                    <span className="text-[12px] font-medium" style={{ color: textPrimary }}>
                                        透明背景
                                    </span>
                                    <Switch
                                        size="small"
                                        checked={Boolean(draft.transparentBackground)}
                                        onChange={(checked) => updateSpec((prev) => ({ ...prev, transparentBackground: checked }))}
                                    />
                                </div>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </Modal>
    );
}
