import { Input, InputNumber, Modal, Select, Switch } from "antd";
import { useEffect, useState } from "react";

import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { SurfaceButton } from "@/components/ui/surface-controls";
import {
    ALL_VIDEO_RATIOS,
    ALL_VIDEO_RESOLUTIONS,
    sortVideoRatios,
    sortVideoResolutions,
    sanitizeVideoModelSpec,
    VIDEO_SPEC_PRESETS,
    type VideoModelSpec,
} from "@/lib/video/video-model-spec";
import { useThemeStore } from "@/stores/use-theme-store";

export type VideoSpecCopySource = {
    key: string;
    label: string;
    spec: VideoModelSpec;
};

export type VideoModelEditPayload = {
    label: string;
    labelChanged: boolean;
    spec: VideoModelSpec | null;
    specChanged: boolean;
};

type Props = {
    open: boolean;
    modelName: string;
    modelLabel?: string;
    initialSpec?: VideoModelSpec | null;
    copySources?: VideoSpecCopySource[];
    saving?: boolean;
    onSave: (payload: VideoModelEditPayload) => void | Promise<void>;
    onClose: () => void;
};

const DEFAULT_DRAFT_SPEC: VideoModelSpec = VIDEO_SPEC_PRESETS[0].spec;

function cloneSpec(spec: VideoModelSpec): VideoModelSpec {
    const base = spec.metaOnly || !Array.isArray(spec.ratios) || !spec.duration ? DEFAULT_DRAFT_SPEC : spec;
    return {
        ratios: [...base.ratios],
        resolutions: base.resolutions ? [...base.resolutions] : null,
        defaultResolution: base.defaultResolution,
        duration:
            base.duration.mode === "enum"
                ? { mode: "enum", options: [...base.duration.options], default: base.duration.default }
                : { mode: "range", min: base.duration.min, max: base.duration.max, default: base.duration.default },
        refs: base.refs
            ? {
                  ...base.refs,
                  ...(base.refs.audioDuration ? { audioDuration: { ...base.refs.audioDuration } } : {}),
              }
            : { maxImages: 10, maxVideos: 0, maxAudios: 0, firstLastOnly: false, requiresMedia: false },
        ...(base.advanced
            ? {
                  advanced: {
                      ...base.advanced,
                      ...(base.advanced.motionSpeed ? { motionSpeed: { ...base.advanced.motionSpeed } } : {}),
                  },
              }
            : {}),
        generateAudio: base.generateAudio ? { ...base.generateAudio } : { enabled: false, default: true },
        hint: spec.hint || "",
        description: spec.description || "",
    };
}

export function ModelVideoSpecModal({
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
    const [draft, setDraft] = useState<VideoModelSpec>(() => cloneSpec(initialSpec || DEFAULT_DRAFT_SPEC));
    const [enumText, setEnumText] = useState("5, 10, 15");
    const [specEnabled, setSpecEnabled] = useState(Boolean(initialSpec && !initialSpec.metaOnly));
    const [specDirty, setSpecDirty] = useState(false);

    useEffect(() => {
        if (!open) return;
        const base = cloneSpec(initialSpec || DEFAULT_DRAFT_SPEC);
        setActiveTab("basic");
        setLabelDraft(modelLabel || "");
        setDraft(base);
        setSpecEnabled(Boolean(initialSpec && !initialSpec.metaOnly));
        setSpecDirty(false);
        if (base.duration.mode === "enum") {
            setEnumText(base.duration.options.join(", "));
        } else {
            setEnumText("5, 10, 15");
        }
    }, [open, initialSpec, modelLabel]);

    const updateSpec = (updater: (prev: VideoModelSpec) => VideoModelSpec) => {
        setSpecEnabled(true);
        setSpecDirty(true);
        setDraft(updater);
    };

    /** 仅更新说明/顶部提示，不强行开启自定义参数规格（避免覆盖模型内置默认参数）。 */
    const updateMeta = (patch: Partial<Pick<VideoModelSpec, "description" | "hint">>) => {
        setSpecDirty(true);
        setDraft((prev) => ({ ...prev, ...patch }));
    };

    const applySpec = (spec: VideoModelSpec) => {
        const cloned = cloneSpec(spec);
        // 切换模板时保留用户已填的悬停说明与提示，避免误清空
        cloned.description = draft.description || cloned.description || "";
        cloned.hint = draft.hint || cloned.hint || "";
        setSpecEnabled(true);
        setSpecDirty(true);
        setDraft(cloned);
        if (cloned.duration.mode === "enum") {
            setEnumText(cloned.duration.options.join(", "));
        }
    };

    const toggleRatio = (ratio: string) => {
        updateSpec((prev) => {
            const exists = prev.ratios.includes(ratio);
            if (exists && prev.ratios.length <= 1) return prev;
            const next = exists ? prev.ratios.filter((r) => r !== ratio) : [...prev.ratios, ratio];
            return {
                ...prev,
                ratios: sortVideoRatios(next),
            };
        });
    };

    const toggleResolution = (res: string) => {
        updateSpec((prev) => {
            const list = prev.resolutions || [];
            const exists = list.includes(res);
            const next = sortVideoResolutions(exists ? list.filter((r) => r !== res) : [...list, res]);
            return {
                ...prev,
                resolutions: next.length ? next : null,
                defaultResolution: next.length
                    ? next.includes(prev.defaultResolution || "")
                        ? prev.defaultResolution
                        : next[0]
                    : undefined,
            };
        });
    };

    const parseEnumOptions = (text: string): Array<number | "auto"> => {
        const parts = text
            .split(/[,，\s]+/)
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
        const out: Array<number | "auto"> = [];
        for (const p of parts) {
            if (p === "auto" || p === "智能" || p === "-1") {
                if (!out.includes("auto")) out.push("auto");
            } else {
                const n = Math.floor(Number(p));
                if (Number.isFinite(n) && n >= 1 && n <= 120 && !out.includes(n)) out.push(n);
            }
        }
        return out.length ? out : [5, 10, 15];
    };

    const handleSave = () => {
        const normalizedLabel = labelDraft.replace(/\r?\n/g, " ").trim();
        const initialNormalizedLabel = (modelLabel || "").replace(/\r?\n/g, " ").trim();
        const labelChanged = normalizedLabel !== initialNormalizedLabel;

        let nextSpec: VideoModelSpec | null = initialSpec || null;
        if (specDirty) {
            if (!specEnabled) {
                const hint = (draft.hint || "").replace(/\r?\n/g, " ").trim().slice(0, 120);
                const description = (draft.description || "").replace(/\r\n/g, "\n").trim().slice(0, 600);
                nextSpec =
                    hint || description
                        ? sanitizeVideoModelSpec({
                              metaOnly: true,
                              ...(hint ? { hint } : {}),
                              ...(description ? { description } : {}),
                          })
                        : null;
            } else {
                const prepared: VideoModelSpec =
                    draft.duration.mode === "enum"
                        ? {
                              ...draft,
                              metaOnly: undefined,
                              duration: {
                                  mode: "enum",
                                  options: parseEnumOptions(enumText),
                                  default: draft.duration.default,
                              },
                          }
                        : { ...draft, metaOnly: undefined };
                nextSpec = sanitizeVideoModelSpec(prepared);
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
                ? sanitizeVideoModelSpec({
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

    const omitResolution = !draft.resolutions || draft.resolutions.length === 0;

    // 显式深浅色语义色板（遵循 surface-controls.tsx / credits-price-rules.tsx 规范，避免 dark: class 在 Modal 内被覆盖）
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

    const summaryText = (() => {
        if (!specEnabled) return "跟随内置默认";
        const ratioCount = draft.ratios.length;
        const resPart = omitResolution ? "隐藏清晰度" : sortVideoResolutions(draft.resolutions || []).join("/");
        const durPart =
            draft.duration.mode === "range"
                ? `${draft.duration.min}-${draft.duration.max}s`
                : parseEnumOptions(enumText)
                      .map((v) => (v === "auto" ? "智能" : `${v}s`))
                      .join("/");
        return `${ratioCount} 比例 · ${resPart} · ${durPart}`;
    })();

    return (
        <Modal
            title={
                <div className="pr-6">
                    <div className="text-[15px] font-semibold leading-snug" style={{ color: textPrimary }}>
                        编辑视频模型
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
                        <span style={{ color: textMuted }}>{summaryText}</span>
                    </div>
                </div>
            }
            open={open}
            onCancel={() => (saving ? undefined : onClose())}
            width={540}
            centered
            destroyOnHidden
            zIndex={1320}
            styles={{
                body: {
                    maxHeight: "68vh",
                    overflowY: "auto",
                    paddingTop: 10,
                    paddingRight: 4,
                },
            }}
            footer={
                <div className="flex items-center justify-between gap-2 pt-1">
                    <div>
                        {initialSpec ? (
                            <SurfaceButton variant="danger" size="sm" disabled={saving} onClick={handleResetSpec}>
                                恢复默认参数
                            </SurfaceButton>
                        ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                        <SurfaceButton variant="secondary" size="sm" disabled={saving} onClick={onClose}>
                            取消
                        </SurfaceButton>
                        <SurfaceButton variant="primary" size="sm" disabled={saving} onClick={handleSave}>
                            {saving ? "保存中..." : "保存"}
                        </SurfaceButton>
                    </div>
                </div>
            }
        >
            <div className="space-y-3.5 text-xs" style={{ color: textPrimary }}>
                {/* 顶部双标签导航 */}
                <div className="flex items-center justify-between gap-2">
                    <SlidingTabs
                        size="md"
                        value={activeTab}
                        items={[
                            { key: "basic", label: "基础信息" },
                            {
                                key: "params",
                                label: specEnabled ? "参数规格 · 已自定义" : "参数规格",
                            },
                        ]}
                        onChange={(val) => setActiveTab(val)}
                    />
                    {activeTab === "params" && specEnabled ? (
                        <div className="flex items-center gap-1.5">
                            <Select
                                size="small"
                                placeholder="套用预设"
                                style={{ width: 132 }}
                                value={undefined}
                                onChange={(key) => {
                                    const hit = VIDEO_SPEC_PRESETS.find((p) => p.key === key);
                                    if (hit) applySpec(hit.spec);
                                }}
                                options={VIDEO_SPEC_PRESETS.map((p) => ({ value: p.key, label: p.label }))}
                            />
                            {copySources.length > 0 ? (
                                <Select
                                    size="small"
                                    placeholder="复制配置"
                                    style={{ width: 118 }}
                                    value={undefined}
                                    onChange={(key) => {
                                        const hit = copySources.find((s) => s.key === key);
                                        if (hit) applySpec(hit.spec);
                                    }}
                                    options={copySources.map((s) => ({ value: s.key, label: s.label }))}
                                />
                            ) : null}
                        </div>
                    ) : null}
                </div>

                {activeTab === "basic" ? (
                    <div className="space-y-3">
                        {/* 模型显示名 */}
                        <div className="rounded-[10px] p-3.5" style={cardSurfaceStyle}>
                            <div className="mb-1.5 flex items-center justify-between">
                                <span className="font-medium" style={{ color: textPrimary }}>
                                    显示名称
                                </span>
                                <span className="text-[11px]" style={{ color: textMuted }}>
                                    最多 60 字
                                </span>
                            </div>
                            <Input
                                value={labelDraft}
                                maxLength={60}
                                placeholder={`留空则显示上游名：${modelName}`}
                                onChange={(e) => setLabelDraft(e.target.value.replace(/\r?\n/g, " "))}
                                onPressEnter={handleSave}
                            />
                            {!labelDraft.trim() ? (
                                <div className="mt-1.5 text-[11px]" style={{ color: isDark ? "#fbbf24" : "#b45309" }}>
                                    留空将恢复显示上游模型名「{modelName}」
                                </div>
                            ) : null}
                        </div>

                        {/* 悬停卡片说明 */}
                        <div className="rounded-[10px] p-3.5" style={cardSurfaceStyle}>
                            <div className="mb-1 flex items-center justify-between">
                                <span className="font-medium" style={{ color: textPrimary }}>
                                    下拉悬停说明
                                </span>
                                <span className="text-[11px]" style={{ color: textMuted }}>
                                    留空不弹卡片
                                </span>
                            </div>
                            <div className="mb-2 text-[11px]" style={{ color: textMuted }}>
                                鼠标悬停在视频模型下拉项时，右侧浮现说明卡片展示此内容（支持换行）。
                            </div>
                            <Input.TextArea
                                rows={4}
                                maxLength={600}
                                showCount
                                value={draft.description || ""}
                                onChange={(e) => updateMeta({ description: e.target.value })}
                                placeholder="例如：适合写实镜头与动作连贯场景，支持首尾帧与 1080p 输出，单次生成约 1~2 分钟。"
                            />
                        </div>

                        {/* 面板顶部提示 */}
                        <div className="rounded-[10px] p-3.5" style={cardSurfaceStyle}>
                            <div className="mb-1 flex items-center justify-between">
                                <span className="font-medium" style={{ color: textPrimary }}>
                                    面板顶部提示
                                </span>
                                <span className="text-[11px]" style={{ color: textMuted }}>
                                    可选，留空不显示
                                </span>
                            </div>
                            <Input
                                maxLength={120}
                                showCount
                                value={draft.hint || ""}
                                onChange={(e) => updateMeta({ hint: e.target.value })}
                                placeholder="例如：支持文生视频、首帧及首尾帧（不支持参考视频）"
                            />
                        </div>
                    </div>
                ) : !specEnabled ? (
                    <div className="rounded-[10px] p-5 text-center" style={cardSurfaceStyle}>
                        <div className="text-sm font-medium" style={{ color: textPrimary }}>
                            当前使用系统内置默认参数
                        </div>
                        <div className="mx-auto mt-1.5 max-w-[380px] text-xs leading-relaxed" style={{ color: textMuted }}>
                            开启自定义后，可灵活配置画幅比例、清晰度、时长与参考素材上限，并自动联动视频设置面板、Agent 确认卡和积分定价。
                        </div>
                        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                            <SurfaceButton
                                variant="primary"
                                size="sm"
                                onClick={() => {
                                    setSpecEnabled(true);
                                    setSpecDirty(true);
                                }}
                            >
                                开启自定义参数
                            </SurfaceButton>
                            <Select
                                size="small"
                                placeholder="或直接套用预设..."
                                style={{ width: 168 }}
                                value={undefined}
                                onChange={(key) => {
                                    const hit = VIDEO_SPEC_PRESETS.find((p) => p.key === key);
                                    if (hit) applySpec(hit.spec);
                                }}
                                options={VIDEO_SPEC_PRESETS.map((p) => ({ value: p.key, label: p.label }))}
                            />
                        </div>
                    </div>
                ) : (
                    <div className="space-y-3">
                        {/* 卡片 1：画面与清晰度 */}
                        <div className="space-y-3 rounded-[10px] p-3.5" style={cardSurfaceStyle}>
                            <div>
                                <div className="mb-2 flex items-center justify-between">
                                    <span className="font-medium" style={{ color: textPrimary }}>
                                        画幅比例
                                    </span>
                                    <span className="text-[11px]" style={{ color: textMuted }}>
                                        已选 {draft.ratios.length} 项（至少 1 项）
                                    </span>
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                    {ALL_VIDEO_RATIOS.map((ratio) => {
                                        const selected = draft.ratios.includes(ratio);
                                        return (
                                            <button
                                                key={ratio}
                                                type="button"
                                                onClick={() => toggleRatio(ratio)}
                                                className="inline-flex h-7 cursor-pointer items-center rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-88 active:scale-[0.98]"
                                                style={pillStyle(selected)}
                                            >
                                                {ratio === "auto" ? "auto (自动)" : ratio === "adaptive" ? "adaptive (自适应)" : ratio}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>

                            <div style={{ borderTop: `1px solid ${dividerColor}` }} />

                            <div>
                                <div className="mb-2 flex items-center justify-between gap-2">
                                    <span className="font-medium" style={{ color: textPrimary }}>
                                        清晰度档位
                                    </span>
                                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px]" style={{ color: textMuted }}>
                                        <span>不传该字段（面板隐藏）</span>
                                        <Switch
                                            size="small"
                                            checked={omitResolution}
                                            onChange={(checked) =>
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    resolutions: checked ? null : ["720p"],
                                                    defaultResolution: checked ? undefined : "720p",
                                                }))
                                            }
                                        />
                                    </label>
                                </div>
                                {!omitResolution ? (
                                    <div className="space-y-2.5">
                                        <div className="flex flex-wrap gap-1.5">
                                            {ALL_VIDEO_RESOLUTIONS.map((res) => {
                                                const selected = (draft.resolutions || []).includes(res);
                                                return (
                                                    <button
                                                        key={res}
                                                        type="button"
                                                        onClick={() => toggleResolution(res)}
                                                        className="inline-flex h-7 cursor-pointer items-center rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-88 active:scale-[0.98]"
                                                        style={pillStyle(selected)}
                                                    >
                                                        {res}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                        {(draft.resolutions || []).length > 1 ? (
                                            <div className="flex items-center gap-2">
                                                <span className="text-[11px]" style={{ color: textMuted }}>
                                                    默认选中
                                                </span>
                                                <Select
                                                    size="small"
                                                    style={{ width: 108 }}
                                                    value={draft.defaultResolution || draft.resolutions?.[0]}
                                                    onChange={(val) => updateSpec((prev) => ({ ...prev, defaultResolution: val }))}
                                                    options={sortVideoResolutions(draft.resolutions || []).map((r) => ({ value: r, label: r }))}
                                                />
                                            </div>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>
                        </div>

                        {/* 卡片 2：时长与参考素材 */}
                        <div className="space-y-3 rounded-[10px] p-3.5" style={cardSurfaceStyle}>
                            <div>
                                <div className="mb-2 flex items-center justify-between gap-2">
                                    <span className="font-medium" style={{ color: textPrimary }}>
                                        时长配置
                                    </span>
                                    <SlidingTabs
                                        size="sm"
                                        value={draft.duration.mode}
                                        items={[
                                            { key: "range", label: "连续范围" },
                                            { key: "enum", label: "固定档位" },
                                        ]}
                                        onChange={(val) => {
                                            if (val === "enum") {
                                                const opts = parseEnumOptions(enumText);
                                                const def = opts.includes(5) ? 5 : opts[0];
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    duration: { mode: "enum", options: opts, default: def },
                                                }));
                                            } else {
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    duration: { mode: "range", min: 4, max: 30, default: 5 },
                                                }));
                                            }
                                        }}
                                    />
                                </div>
                                {draft.duration.mode === "range" ? (
                                    <div className="grid grid-cols-3 gap-2.5">
                                        <label className="block">
                                            <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                                最短 (秒)
                                            </span>
                                            <InputNumber
                                                size="small"
                                                className="!w-full"
                                                min={1}
                                                max={120}
                                                value={draft.duration.min}
                                                onChange={(v) =>
                                                    updateSpec((prev) => {
                                                        if (prev.duration.mode !== "range") return prev;
                                                        const min = Math.max(1, Math.floor(Number(v) || 1));
                                                        return { ...prev, duration: { ...prev.duration, min, max: Math.max(min, prev.duration.max) } };
                                                    })
                                                }
                                            />
                                        </label>
                                        <label className="block">
                                            <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                                最长 (秒)
                                            </span>
                                            <InputNumber
                                                size="small"
                                                className="!w-full"
                                                min={draft.duration.min}
                                                max={120}
                                                value={draft.duration.max}
                                                onChange={(v) =>
                                                    updateSpec((prev) => {
                                                        if (prev.duration.mode !== "range") return prev;
                                                        const max = Math.max(prev.duration.min, Math.floor(Number(v) || prev.duration.min));
                                                        return { ...prev, duration: { ...prev.duration, max } };
                                                    })
                                                }
                                            />
                                        </label>
                                        <label className="block">
                                            <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                                默认 (秒)
                                            </span>
                                            <InputNumber
                                                size="small"
                                                className="!w-full"
                                                min={draft.duration.min}
                                                max={draft.duration.max}
                                                value={draft.duration.default ?? draft.duration.min}
                                                onChange={(v) =>
                                                    updateSpec((prev) => {
                                                        if (prev.duration.mode !== "range") return prev;
                                                        return { ...prev, duration: { ...prev.duration, default: Math.floor(Number(v) || prev.duration.min) } };
                                                    })
                                                }
                                            />
                                        </label>
                                    </div>
                                ) : (
                                    (() => {
                                        const parsedEnum = parseEnumOptions(enumText);
                                        const currentDef =
                                            draft.duration.mode === "enum" &&
                                            draft.duration.default !== undefined &&
                                            parsedEnum.includes(draft.duration.default)
                                                ? draft.duration.default
                                                : parsedEnum[0];
                                        return (
                                            <div className="space-y-2">
                                                <Input
                                                    size="small"
                                                    value={enumText}
                                                    onChange={(e) => {
                                                        const nextText = e.target.value;
                                                        const nextOpts = parseEnumOptions(nextText);
                                                        setEnumText(nextText);
                                                        updateSpec((prev) => {
                                                            const prevDef = prev.duration.mode === "enum" ? prev.duration.default : undefined;
                                                            const nextDef = prevDef !== undefined && nextOpts.includes(prevDef) ? prevDef : nextOpts[0];
                                                            return { ...prev, duration: { mode: "enum", options: nextOpts, default: nextDef } };
                                                        });
                                                    }}
                                                    placeholder="例如：5, 10, 15 或 auto, 5, 10, 15"
                                                />
                                                <div className="flex flex-wrap items-center justify-between gap-2">
                                                    <span className="text-[11px]" style={{ color: textMuted }}>
                                                        用逗号分隔整数秒数，支持填 auto 表示「智能时长」
                                                    </span>
                                                    <div className="flex items-center gap-1.5">
                                                        <span className="text-[11px]" style={{ color: textMuted }}>
                                                            默认选中
                                                        </span>
                                                        <Select
                                                            size="small"
                                                            style={{ width: 96 }}
                                                            value={currentDef}
                                                            onChange={(val) =>
                                                                updateSpec((prev) => ({
                                                                    ...prev,
                                                                    duration: {
                                                                        mode: "enum",
                                                                        options: parsedEnum,
                                                                        default: val,
                                                                    },
                                                                }))
                                                            }
                                                            options={parsedEnum.map((opt) => ({
                                                                value: opt,
                                                                label: opt === "auto" ? "智能" : `${opt}s`,
                                                            }))}
                                                        />
                                                    </div>
                                                </div>
                                            </div>
                                        );
                                    })()
                                )}
                            </div>

                            <div style={{ borderTop: `1px solid ${dividerColor}` }} />

                            <div>
                                <div className="mb-2 flex items-center justify-between">
                                    <span className="font-medium" style={{ color: textPrimary }}>
                                        参考素材上限
                                    </span>
                                    <span className="text-[11px]" style={{ color: textMuted }}>
                                        填 0 表示不支持
                                    </span>
                                </div>
                                <div className="grid grid-cols-3 gap-2.5">
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            参考图 (张)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={100}
                                            value={draft.refs?.maxImages ?? 10}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, maxImages: Math.max(0, Math.floor(Number(v) || 0)) } }))}
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            参考视频 (段)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={50}
                                            value={draft.refs?.maxVideos ?? 0}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, maxVideos: Math.max(0, Math.floor(Number(v) || 0)) } }))}
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            参考音频 (段)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={50}
                                            value={draft.refs?.maxAudios ?? 0}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, maxAudios: Math.max(0, Math.floor(Number(v) || 0)) } }))}
                                        />
                                    </label>
                                </div>

                                <div className="mt-2.5 grid grid-cols-3 gap-2.5">
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            视觉素材合计 (张+段)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={200}
                                            value={draft.refs?.maxTotalVisual ?? 0}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, maxTotalVisual: Math.max(0, Math.floor(Number(v) || 0)) } }))}
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            参考视频总长 (秒)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={3600}
                                            value={draft.refs?.videoMaxTotalSeconds ?? 0}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, videoMaxTotalSeconds: Math.max(0, Math.floor(Number(v) || 0)) } }))}
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            音频最短 (秒)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={3600}
                                            value={draft.refs?.audioDuration?.min ?? 0}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, audioDuration: { ...prev.refs?.audioDuration, min: Math.max(0, Math.floor(Number(v) || 0)) } } }))}
                                        />
                                    </label>
                                </div>

                                <div className="mt-2.5 grid grid-cols-3 gap-2.5">
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            音频最长 (秒)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={3600}
                                            value={draft.refs?.audioDuration?.max ?? 0}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, audioDuration: { ...prev.refs?.audioDuration, max: Math.max(0, Math.floor(Number(v) || 0)) } } }))}
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            音频合计 (秒)
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            min={0}
                                            max={3600}
                                            value={draft.refs?.audioDuration?.maxTotal ?? 0}
                                            onChange={(v) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, audioDuration: { ...prev.refs?.audioDuration, maxTotal: Math.max(0, Math.floor(Number(v) || 0)) } } }))}
                                        />
                                    </label>
                                </div>

                                <div className="mt-2.5 grid grid-cols-3 gap-2">
                                    <label
                                        className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                        style={toggleTileStyle(Boolean(draft.refs?.framesExclusive))}
                                    >
                                        <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                            首尾帧互斥
                                        </span>
                                        <Switch
                                            size="small"
                                            checked={Boolean(draft.refs?.framesExclusive)}
                                            onChange={(checked) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, framesExclusive: checked } }))}
                                        />
                                    </label>
                                    <label
                                        className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                        style={toggleTileStyle(Boolean(draft.refs?.refModeSwitch))}
                                    >
                                        <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                            参考方式切换
                                        </span>
                                        <Switch
                                            size="small"
                                            checked={Boolean(draft.refs?.refModeSwitch)}
                                            onChange={(checked) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, refModeSwitch: checked } }))}
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            默认参考方式
                                        </span>
                                        <Select
                                            size="small"
                                            className="!w-full"
                                            value={draft.refs?.defaultRefMode || "ref"}
                                            onChange={(val) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, defaultRefMode: val } }))}
                                            options={[
                                                { value: "ref", label: "多图参考 (ref)" },
                                                { value: "fl", label: "首尾帧 (fl)" },
                                            ]}
                                        />
                                    </label>
                                </div>

                                <div className="mt-2.5 grid grid-cols-3 gap-2">
                                    <label
                                        className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                        style={toggleTileStyle(Boolean(draft.refs?.firstLastOnly))}
                                    >
                                        <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                            仅首尾帧
                                        </span>
                                        <Switch
                                            size="small"
                                            checked={Boolean(draft.refs?.firstLastOnly)}
                                            onChange={(checked) =>
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    refs: {
                                                        ...prev.refs,
                                                        firstLastOnly: checked,
                                                        maxImages: checked ? Math.min(2, prev.refs?.maxImages ?? 2) : prev.refs?.maxImages ?? 10,
                                                    },
                                                }))
                                            }
                                        />
                                    </label>
                                    <label
                                        className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                        style={toggleTileStyle(Boolean(draft.refs?.requiresMedia))}
                                    >
                                        <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                            必传参考
                                        </span>
                                        <Switch
                                            size="small"
                                            checked={Boolean(draft.refs?.requiresMedia)}
                                            onChange={(checked) => updateSpec((prev) => ({ ...prev, refs: { ...prev.refs, requiresMedia: checked } }))}
                                        />
                                    </label>
                                    <label
                                        className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                        style={toggleTileStyle(Boolean(draft.generateAudio?.enabled))}
                                    >
                                        <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                            生成音频
                                        </span>
                                        <Switch
                                            size="small"
                                            checked={Boolean(draft.generateAudio?.enabled)}
                                            onChange={(checked) =>
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    generateAudio: { enabled: checked, default: prev.generateAudio?.default ?? true },
                                                }))
                                            }
                                        />
                                    </label>
                                </div>
                                {draft.generateAudio?.enabled ? (
                                    <div className="mt-2 grid grid-cols-3 gap-2">
                                        <label
                                            className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                            style={toggleTileStyle(draft.generateAudio.default !== false)}
                                        >
                                            <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                                音频默认开启
                                            </span>
                                            <Switch
                                                size="small"
                                                checked={draft.generateAudio.default !== false}
                                                onChange={(checked) =>
                                                    updateSpec((prev) => ({
                                                        ...prev,
                                                        generateAudio: { enabled: true, default: checked },
                                                    }))
                                                }
                                            />
                                        </label>
                                    </div>
                                ) : null}
                            </div>
                        </div>

                        {/* 卡片 3：高级参数（seed / 动态优化 / 动作速度） */}
                        <div className="space-y-3 rounded-[10px] p-3.5" style={cardSurfaceStyle}>
                            <div className="mb-2 flex items-center justify-between">
                                <span className="font-medium" style={{ color: textPrimary }}>
                                    高级参数
                                </span>
                                <span className="text-[11px]" style={{ color: textMuted }}>
                                    打开后视频设置面板才显示对应控件
                                </span>
                            </div>
                            <div className="grid grid-cols-3 gap-2">
                                <label
                                    className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                    style={toggleTileStyle(Boolean(draft.advanced?.seed))}
                                >
                                    <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                        随机种子
                                    </span>
                                    <Switch
                                        size="small"
                                        checked={Boolean(draft.advanced?.seed)}
                                        onChange={(checked) => updateSpec((prev) => ({ ...prev, advanced: { ...prev.advanced, seed: checked } }))}
                                    />
                                </label>
                                <label
                                    className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                    style={toggleTileStyle(Boolean(draft.advanced?.martialArts))}
                                >
                                    <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                        动态优化
                                    </span>
                                    <Switch
                                        size="small"
                                        checked={Boolean(draft.advanced?.martialArts)}
                                        onChange={(checked) => updateSpec((prev) => ({ ...prev, advanced: { ...prev.advanced, martialArts: checked } }))}
                                    />
                                </label>
                                <label
                                    className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 transition"
                                    style={toggleTileStyle(Boolean(draft.advanced?.motionSpeed))}
                                >
                                    <span className="text-[11px] font-medium" style={{ color: textSecondary }}>
                                        动作速度
                                    </span>
                                    <Switch
                                        size="small"
                                        checked={Boolean(draft.advanced?.motionSpeed)}
                                        onChange={(checked) =>
                                            updateSpec((prev) => ({
                                                ...prev,
                                                advanced: {
                                                    ...prev.advanced,
                                                    ...(checked ? { motionSpeed: { min: -8, max: 8, step: 0.5 } } : { motionSpeed: undefined }),
                                                },
                                            }))
                                        }
                                    />
                                </label>
                            </div>
                            {draft.advanced?.motionSpeed ? (
                                <div className="grid grid-cols-3 gap-2.5">
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            动作速度最小
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            step={0.5}
                                            value={draft.advanced.motionSpeed.min}
                                            onChange={(v) =>
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    advanced: {
                                                        ...prev.advanced,
                                                        motionSpeed: { ...(prev.advanced?.motionSpeed || { min: -8, max: 8, step: 0.5 }), min: Number(v) || 0 },
                                                    },
                                                }))
                                            }
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            动作速度最大
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            step={0.5}
                                            value={draft.advanced.motionSpeed.max}
                                            onChange={(v) =>
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    advanced: {
                                                        ...prev.advanced,
                                                        motionSpeed: { ...(prev.advanced?.motionSpeed || { min: -8, max: 8, step: 0.5 }), max: Number(v) || 0 },
                                                    },
                                                }))
                                            }
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="mb-1 block text-[11px]" style={{ color: textMuted }}>
                                            动作速度步长
                                        </span>
                                        <InputNumber
                                            size="small"
                                            className="!w-full"
                                            step={0.1}
                                            min={0.1}
                                            max={2}
                                            value={draft.advanced.motionSpeed.step}
                                            onChange={(v) =>
                                                updateSpec((prev) => ({
                                                    ...prev,
                                                    advanced: {
                                                        ...prev.advanced,
                                                        motionSpeed: { ...(prev.advanced?.motionSpeed || { min: -8, max: 8, step: 0.5 }), step: Number(v) || 0.5 },
                                                    },
                                                }))
                                            }
                                        />
                                    </label>
                                </div>
                            ) : null}
                        </div>
                    </div>
                )}
            </div>
        </Modal>
    );
}
