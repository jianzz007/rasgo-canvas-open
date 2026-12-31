import { useEffect, useMemo, useState, type ReactNode } from "react";
import { App, Button, Input, Modal, Popconfirm } from "antd";
import { ArrowLeft, ArrowRight, AudioLines, FileText, FolderKanban, Image as ImageIcon, Plus, Trash2, VideoIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SlidingTabs, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import type { WorkflowCategory, WorkflowTemplate, WorkflowTemplateChain, WorkflowTemplateStepType } from "@/types/workflow-template";
import { createEmptyTemplate } from "@/types/workflow-template";
import { addUserTemplate, deleteUserTemplate, loadAllTemplates } from "@/services/workflow-templates";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";

type FilterCategory = WorkflowCategory | "all";
type DialogView = "browse" | "manage" | "save";

const SCENE_FILTERS = ["全部场景", "电商", "时尚", "角色", "空间", "设计"] as const;
type SceneFilter = (typeof SCENE_FILTERS)[number];

const CATEGORY_META: Record<WorkflowCategory, { icon: ReactNode; labelKey: string }> = {
    image: { icon: <ImageIcon className="size-3.5" />, labelKey: "canvas.workflowTemplates.categoryImage" },
    video: { icon: <VideoIcon className="size-3.5" />, labelKey: "canvas.workflowTemplates.categoryVideo" },
    audio: { icon: <AudioLines className="size-3.5" />, labelKey: "canvas.workflowTemplates.categoryAudio" },
};

function stepTypeIcon(type: WorkflowTemplateStepType): ReactNode {
    if (type === "text") return <FileText className="size-2.5 shrink-0" />;
    if (type === "video") return <VideoIcon className="size-2.5 shrink-0" />;
    if (type === "audio") return <AudioLines className="size-2.5 shrink-0" />;
    return <ImageIcon className="size-2.5 shrink-0" />;
}

/**
 * 「保存当前配置为新模板」时按分类从全局生成参数（AiConfig）里取的那组字段。
 */
function configSnapshotFor(category: WorkflowCategory, config: AiConfig): Partial<WorkflowTemplate> {
    if (category === "image") {
        return {
            quality: config.quality || "auto",
            resolution: config.resolution || "auto",
            size: config.size || "auto",
            count: Math.max(1, Math.min(8, Math.floor(Math.abs(Number(config.count)) || 1))),
            background: config.background || "",
        };
    }
    if (category === "video") {
        return {
            vquality: config.vquality || "720",
            videoSeconds: config.videoSeconds || "6",
            size: config.size || "auto",
            videoVeda: config.videoVeda || "true",
            videoTier: config.videoTier || "speed",
            videoRefMode: config.videoRefMode === "ref" ? "ref" : "fl",
        };
    }
    return {
        audioVoice: config.audioVoice || "alloy",
        audioFormat: config.audioFormat || "mp3",
        audioSpeed: config.audioSpeed || "1",
        audioLyrics: config.audioLyrics || "",
        audioSeconds: config.audioSeconds || "60",
        audioSeed: config.audioSeed || "-1",
    };
}

function paramChips(template: WorkflowTemplate, t: (key: string, options?: Record<string, unknown>) => string): string[] {
    const chips: string[] = [];
    if (template.chain) chips.push(`${template.chain.steps.length} 节点`);
    if (template.size && template.size !== "auto") chips.push(template.size);
    if (template.resolution && template.resolution !== "auto") chips.push(template.resolution.toUpperCase());
    if (template.count !== undefined && template.count > 1) chips.push(`×${template.count}`);
    if (template.background === "transparent") chips.push("透明底");
    if (template.vquality) chips.push(`${template.vquality}p`);
    if (template.videoSeconds) chips.push(`${template.videoSeconds}s`);
    if (template.videoRefMode) chips.push(t(template.videoRefMode === "fl" ? "canvas.workflowTemplates.refModeFl" : "canvas.workflowTemplates.refModeRef"));
    if (template.audioVoice) chips.push(template.audioVoice);
    if (template.audioFormat) chips.push(template.audioFormat);
    if (template.audioSpeed && template.audioSpeed !== "1") chips.push(`×${template.audioSpeed}`);
    return chips;
}

/** 卡片内的轻量拓扑流图：与画布一致按拓扑分列纵向排布，彻底避免多输入/多输出横向裁切。 */
function WorkflowFlowPreview({ chain, isDark }: { chain?: WorkflowTemplateChain; isDark: boolean }) {
    if (!chain || chain.steps.length === 0) return null;
    const depth = chain.steps.map(() => 0);
    for (const edge of chain.edges) {
        if (edge.to >= 0 && edge.to < chain.steps.length && edge.from >= 0 && edge.from < chain.steps.length) {
            depth[edge.to] = Math.max(depth[edge.to], depth[edge.from] + 1);
        }
    }
    const layers: number[][] = [];
    depth.forEach((col, idx) => {
        (layers[col] ||= []).push(idx);
    });

    const pillBg = isDark ? "rgba(255,255,255,0.075)" : "#ffffff";
    const pillBorder = isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)";
    const pillColor = isDark ? "#e5e5e5" : "#262626";
    const railBg = isDark ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.025)";

    return (
        <div
            className="flex min-h-[68px] w-full items-center gap-1.5 rounded-lg px-2.5 py-2"
            style={{ backgroundColor: railBg }}
        >
            {layers.map((indices, layerIdx) => (
                <div key={layerIdx} className="flex min-w-0 flex-1 items-center gap-1.5">
                    {layerIdx > 0 ? <ArrowRight className="size-3 shrink-0 opacity-35" /> : null}
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                        {indices.slice(0, 3).map((stepIdx) => {
                            const step = chain.steps[stepIdx];
                            const label = (step.title || step.type).replace(/^[①②③④⑤⑥⑦⑧⑨]\s*/, "");
                            return (
                                <span
                                    key={stepIdx}
                                    className="inline-flex min-w-0 items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[10.5px] font-medium leading-tight"
                                    style={{
                                        backgroundColor: pillBg,
                                        borderColor: pillBorder,
                                        color: pillColor,
                                    }}
                                >
                                    {stepTypeIcon(step.type)}
                                    <span className="min-w-0 truncate">{label}</span>
                                </span>
                            );
                        })}
                        {indices.length > 3 ? (
                            <span className="pl-1 text-[10px] opacity-45">+{indices.length - 3}</span>
                        ) : null}
                    </div>
                </div>
            ))}
        </div>
    );
}

export function TemplateModal({
    open,
    onClose,
    onSelect,
    chainDraft = null,
}: {
    open: boolean;
    onClose: () => void;
    onSelect: (template: WorkflowTemplate) => void;
    chainDraft?: WorkflowTemplateChain | null;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";

    const [templates, setTemplates] = useState<WorkflowTemplate[]>([]);
    const [loading, setLoading] = useState(false);
    const [view, setView] = useState<DialogView>("browse");
    const [filter, setFilter] = useState<FilterCategory>("all");
    const [sceneFilter, setSceneFilter] = useState<SceneFilter>("全部场景");
    const [keyword, setKeyword] = useState("");
    const [saveCategory, setSaveCategory] = useState<WorkflowCategory>("image");
    const [name, setName] = useState("");
    const [description, setDescription] = useState("");

    const borderColor = isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.08)";
    const hoverBorderColor = isDark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.28)";
    const cardBg = isDark ? "#18191e" : "#ffffff";
    const textPrimary = isDark ? "#f5f5f5" : "#141414";
    const textMuted = isDark ? "#a3a3a3" : "#666666";
    const primaryBtnBg = isDark ? "#fafafa" : "#171717";
    const primaryBtnColor = isDark ? "#141414" : "#ffffff";

    useEffect(() => {
        if (!open) return;
        setView(chainDraft ? "save" : "browse");
        setFilter("all");
        setSceneFilter("全部场景");
        setKeyword("");
        if (chainDraft) {
            const types = new Set(chainDraft.steps.map((step) => step.type));
            setSaveCategory(types.has("video") ? "video" : types.has("audio") ? "audio" : "image");
        }
        setLoading(true);
        loadAllTemplates()
            .then(setTemplates)
            .catch(() => setTemplates([]))
            .finally(() => setLoading(false));
    }, [open, chainDraft]);

    const userTemplates = useMemo(() => templates.filter((item) => !item.isSystem), [templates]);

    const filtered = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        return templates.filter((item) => {
            if (filter !== "all" && item.category !== filter) return false;
            if ((filter === "all" || filter === "image") && sceneFilter !== "全部场景" && item.sceneTag !== sceneFilter) {
                return false;
            }
            if (!q) return true;
            return (
                item.name.toLowerCase().includes(q) ||
                item.description.toLowerCase().includes(q) ||
                (item.sceneTag || "").toLowerCase().includes(q)
            );
        });
    }, [templates, filter, sceneFilter, keyword]);

    const categoryTabs = useMemo<SlidingTabItem<FilterCategory>[]>(
        () => [
            { key: "all", label: t("canvas.workflowTemplates.tabAll") },
            { key: "image", label: t("canvas.workflowTemplates.tabImage") },
            { key: "video", label: t("canvas.workflowTemplates.tabVideo") },
            { key: "audio", label: t("canvas.workflowTemplates.tabAudio") },
        ],
        [t],
    );

    const saveCategoryTabs = useMemo<SlidingTabItem<WorkflowCategory>[]>(
        () => [
            { key: "image", label: t("canvas.workflowTemplates.tabImage") },
            { key: "video", label: t("canvas.workflowTemplates.tabVideo") },
            { key: "audio", label: t("canvas.workflowTemplates.tabAudio") },
        ],
        [t],
    );

    const handleSelect = (template: WorkflowTemplate) => {
        onSelect(template);
        message.success(t("canvas.workflowTemplates.createdOnCanvas", { name: template.name, count: template.chain?.steps.length ?? 1 }));
        onClose();
    };

    const handleDelete = async (id: string) => {
        await deleteUserTemplate(id);
        setTemplates((current) => current.filter((item) => item.id !== id));
    };

    const handleSave = async () => {
        if (!name.trim()) return;
        const created = createEmptyTemplate(saveCategory, {
            ...(chainDraft ? { chain: chainDraft } : configSnapshotFor(saveCategory, useConfigStore.getState().config)),
            name: name.trim(),
            description: description.trim(),
        });
        await addUserTemplate(created);
        const list = await loadAllTemplates().catch(() => []);
        setTemplates(list);
        message.success(t("canvas.workflowTemplates.saved", { name: created.name }));
        setName("");
        setDescription("");
        setView("browse");
    };

    const deleteButton = (template: WorkflowTemplate) => (
        <Popconfirm
            title={t("canvas.workflowTemplates.deleteConfirm", { name: template.name })}
            okText={t("canvas.workflowTemplates.delete")}
            cancelText={t("canvas.workflowTemplates.cancel")}
            onConfirm={(event) => {
                event?.stopPropagation();
                void handleDelete(template.id);
            }}
            onCancel={(event) => {
                event?.stopPropagation();
            }}
        >
            <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} onClick={(event) => event.stopPropagation()} />
        </Popconfirm>
    );

    const categoryBadge = (category: WorkflowCategory) => (
        <span
            className="grid size-7 shrink-0 place-items-center rounded-lg"
            style={{
                backgroundColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.05)",
                color: textPrimary,
            }}
        >
            {CATEGORY_META[category].icon}
        </span>
    );

    const chip = (label: string) => (
        <span
            key={label}
            className="rounded-md px-1.5 py-0.5 text-[10.5px] font-medium leading-none tabular-nums"
            style={{
                backgroundColor: isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.045)",
                color: textMuted,
            }}
        >
            {label}
        </span>
    );

    return (
        <Modal
            title={null}
            open={open}
            onCancel={onClose}
            footer={null}
            width={920}
            centered
            destroyOnHidden
            styles={{
                body: { padding: 0 },
            }}
        >
            {view === "browse" && (
                <div className="flex flex-col" style={{ color: textPrimary }}>
                    {/* 顶栏：纯标题 + 数量徽标 + 搜索 */}
                    <div className="flex flex-wrap items-center justify-between gap-3 pr-8">
                        <div className="flex items-center gap-2">
                            <h2 className="!m-0 text-[18px] font-semibold tracking-tight" style={{ color: textPrimary }}>
                                {t("canvas.workflowTemplates.title")}
                            </h2>
                            <span
                                className="inline-flex h-5 items-center justify-center rounded-[6px] px-1.5 text-[11px] font-medium leading-none tabular-nums"
                                style={{
                                    backgroundColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.055)",
                                    color: textMuted,
                                }}
                            >
                                {filtered.length}
                            </span>
                        </div>
                        <ToolbarSearchInput
                            value={keyword}
                            onChange={setKeyword}
                            placeholder="搜索工作流或场景…"
                            className="w-52 sm:w-60"
                        />
                    </div>

                    {/* 主筛选栏：SlidingTabs + 场景筛选胶囊 */}
                    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2.5">
                        <SlidingTabs
                            size="sm"
                            items={categoryTabs}
                            value={filter}
                            onChange={(val) => {
                                setFilter(val);
                                if (val !== "all" && val !== "image") setSceneFilter("全部场景");
                            }}
                        />

                        {(filter === "all" || filter === "image") ? (
                            <div className="flex flex-wrap items-center gap-1">
                                {SCENE_FILTERS.map((tag) => {
                                    const active = sceneFilter === tag;
                                    return (
                                        <button
                                            key={tag}
                                            type="button"
                                            onClick={() => setSceneFilter(tag)}
                                            className="h-7 cursor-pointer rounded-[7px] px-2.5 text-xs font-medium transition"
                                            style={{
                                                backgroundColor: active
                                                    ? primaryBtnBg
                                                    : isDark
                                                      ? "rgba(255,255,255,0.05)"
                                                      : "rgba(0,0,0,0.04)",
                                                color: active ? primaryBtnColor : textMuted,
                                            }}
                                        >
                                            {tag}
                                        </button>
                                    );
                                })}
                            </div>
                        ) : null}
                    </div>

                    {/* 工作流卡片网格 */}
                    <div className="thin-scrollbar mt-4 max-h-[56vh] overflow-y-auto pr-1">
                        {loading ? (
                            <div className="py-16 text-center text-sm" style={{ color: textMuted }}>
                                {t("canvas.workflowTemplates.loading")}
                            </div>
                        ) : filtered.length === 0 ? (
                            <div className="py-16 text-center text-sm" style={{ color: textMuted }}>
                                {t("canvas.workflowTemplates.empty")}
                            </div>
                        ) : (
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                                {filtered.map((template) => (
                                    <div key={template.id} className="group relative">
                                        <button
                                            type="button"
                                            onClick={() => handleSelect(template)}
                                            className="flex h-full w-full cursor-pointer flex-col items-start gap-2.5 rounded-xl border p-3.5 text-left transition-all"
                                            style={{
                                                backgroundColor: cardBg,
                                                borderColor,
                                                color: textPrimary,
                                            }}
                                            onMouseEnter={(event) => {
                                                event.currentTarget.style.borderColor = hoverBorderColor;
                                            }}
                                            onMouseLeave={(event) => {
                                                event.currentTarget.style.borderColor = borderColor;
                                            }}
                                        >
                                            <div className="flex w-full items-center gap-2">
                                                {categoryBadge(template.category)}
                                                <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold">
                                                    {template.name}
                                                </span>
                                                {template.sceneTag ? (
                                                    <span
                                                        className="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium leading-none"
                                                        style={{
                                                            backgroundColor: isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.05)",
                                                            color: textMuted,
                                                        }}
                                                    >
                                                        {template.sceneTag}
                                                    </span>
                                                ) : !template.isSystem ? (
                                                    <span
                                                        className="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium leading-none"
                                                        style={{
                                                            backgroundColor: isDark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.05)",
                                                            color: textMuted,
                                                        }}
                                                    >
                                                        我的
                                                    </span>
                                                ) : null}
                                            </div>

                                            <WorkflowFlowPreview chain={template.chain} isDark={isDark} />

                                            <p
                                                className="!m-0 line-clamp-2 min-h-[2.25rem] text-xs leading-relaxed"
                                                style={{ color: textMuted }}
                                            >
                                                {template.description}
                                            </p>

                                            <div className="mt-auto flex w-full items-center justify-between gap-2 pt-0.5">
                                                <div className="flex flex-wrap gap-1">
                                                    {paramChips(template, t).map(chip)}
                                                </div>
                                                <span
                                                    className="shrink-0 rounded-md px-2 py-1 text-[11px] font-medium opacity-0 transition group-hover:opacity-100"
                                                    style={{
                                                        backgroundColor: primaryBtnBg,
                                                        color: primaryBtnColor,
                                                    }}
                                                >
                                                    使用
                                                </span>
                                            </div>
                                        </button>
                                        {!template.isSystem && (
                                            <div className="absolute right-2 top-2 opacity-0 transition-opacity group-hover:opacity-100">
                                                {deleteButton(template)}
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    {/* 底栏 */}
                    <div
                        className="mt-4 flex items-center justify-between border-t pt-3.5"
                        style={{ borderColor }}
                    >
                        <button
                            type="button"
                            onClick={() => setView("manage")}
                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: textMuted }}
                        >
                            <FolderKanban className="size-3.5" />
                            <span>
                                {t("canvas.workflowTemplates.manage")}
                                {userTemplates.length > 0 ? ` (${userTemplates.length})` : ""}
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setSaveCategory(filter === "all" ? "image" : filter);
                                setView("save");
                            }}
                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium transition hover:opacity-90"
                            style={{
                                backgroundColor: primaryBtnBg,
                                color: primaryBtnColor,
                            }}
                        >
                            <Plus className="size-3.5" />
                            <span>{t("canvas.workflowTemplates.saveCurrent")}</span>
                        </button>
                    </div>
                </div>
            )}

            {view === "manage" && (
                <div className="flex flex-col gap-4" style={{ color: textPrimary }}>
                    <div className="flex items-center gap-2 pr-8">
                        <button
                            type="button"
                            onClick={() => setView("browse")}
                            className="grid size-7 cursor-pointer place-items-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/10"
                            aria-label={t("canvas.workflowTemplates.back")}
                        >
                            <ArrowLeft className="size-4" />
                        </button>
                        <h2 className="!m-0 text-[17px] font-semibold">{t("canvas.workflowTemplates.manageTitle")}</h2>
                    </div>

                    <div className="thin-scrollbar max-h-[52vh] space-y-2 overflow-y-auto pr-1">
                        {userTemplates.length === 0 ? (
                            <div className="py-14 text-center text-sm" style={{ color: textMuted }}>
                                {t("canvas.workflowTemplates.manageEmpty")}
                            </div>
                        ) : (
                            userTemplates.map((template) => (
                                <div
                                    key={template.id}
                                    className="flex items-center justify-between rounded-xl border px-3.5 py-2.5"
                                    style={{ borderColor, backgroundColor: cardBg }}
                                >
                                    <div className="flex min-w-0 items-center gap-2.5">
                                        {categoryBadge(template.category)}
                                        <span className="truncate text-sm font-medium">{template.name}</span>
                                        <span className="shrink-0 text-xs tabular-nums" style={{ color: textMuted }}>
                                            {new Date(template.updatedAt).toLocaleString()}
                                        </span>
                                    </div>
                                    {deleteButton(template)}
                                </div>
                            ))
                        )}
                    </div>

                    <div className="flex items-center border-t pt-3.5" style={{ borderColor }}>
                        <Button onClick={() => setView("browse")}>{t("canvas.workflowTemplates.back")}</Button>
                    </div>
                </div>
            )}

            {view === "save" && (
                <div className="flex flex-col gap-4" style={{ color: textPrimary }}>
                    <div className="flex items-center gap-2 pr-8">
                        <button
                            type="button"
                            onClick={() => setView("browse")}
                            className="grid size-7 cursor-pointer place-items-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/10"
                            aria-label={t("canvas.workflowTemplates.back")}
                        >
                            <ArrowLeft className="size-4" />
                        </button>
                        <h2 className="!m-0 text-[17px] font-semibold">{t("canvas.workflowTemplates.formTitle")}</h2>
                    </div>

                    <div className="space-y-1.5">
                        <div className="text-xs font-medium" style={{ color: textMuted }}>
                            {t("canvas.workflowTemplates.formCategory")}
                        </div>
                        <SlidingTabs size="sm" items={saveCategoryTabs} value={saveCategory} onChange={setSaveCategory} />
                    </div>

                    {chainDraft ? (
                        <WorkflowFlowPreview chain={chainDraft} isDark={isDark} />
                    ) : (
                        <div className="flex flex-wrap gap-1.5">
                            {Object.entries(configSnapshotFor(saveCategory, useConfigStore.getState().config)).map(([key, value]) =>
                                chip(`${key}: ${String(value)}`),
                            )}
                        </div>
                    )}

                    <div className="space-y-1.5">
                        <div className="text-xs font-medium" style={{ color: textMuted }}>
                            {t("canvas.workflowTemplates.formName")}
                        </div>
                        <Input
                            value={name}
                            maxLength={40}
                            onChange={(event) => setName(event.target.value)}
                            placeholder={t("canvas.workflowTemplates.formNamePlaceholder")}
                        />
                    </div>
                    <div className="space-y-1.5">
                        <div className="text-xs font-medium" style={{ color: textMuted }}>
                            {t("canvas.workflowTemplates.formDescription")}
                        </div>
                        <Input.TextArea
                            value={description}
                            maxLength={200}
                            rows={3}
                            onChange={(event) => setDescription(event.target.value)}
                            placeholder={t("canvas.workflowTemplates.formDescriptionPlaceholder")}
                        />
                    </div>

                    <div className="flex justify-end gap-2 border-t pt-3.5" style={{ borderColor }}>
                        <Button onClick={() => setView("browse")}>{t("canvas.workflowTemplates.cancel")}</Button>
                        <button
                            type="button"
                            disabled={!name.trim()}
                            onClick={() => void handleSave()}
                            className="inline-flex h-8 cursor-pointer items-center rounded-lg px-4 text-xs font-medium transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                            style={{
                                backgroundColor: primaryBtnBg,
                                color: primaryBtnColor,
                            }}
                        >
                            {t("canvas.workflowTemplates.formSave")}
                        </button>
                    </div>
                </div>
            )}
        </Modal>
    );
}
