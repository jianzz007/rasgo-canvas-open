import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Popconfirm, Tooltip } from "antd";
import { BookMarked, Check, MessageSquareText, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
    appendProjectMemory,
    deleteProjectMemoryEntry,
    loadProjectMemoryRecords,
    memorySourceLabel,
    onMemoryWrite,
    saveProjectMemory,
    updateProjectMemoryEntry,
    type ProjectMemoryRecord,
} from "@/lib/agent/agent-memory";
import { canvasThemes } from "@/lib/canvas-theme";
import { useAgentStore } from "@/stores/use-agent-store";
import { useThemeStore } from "@/stores/use-theme-store";

const MEMORY_MAX_CHARS = 4000;

const QUICK_PREFIXES = [
    { key: "style", zh: "风格基调：", en: "Style anchor: " },
    { key: "character", zh: "角色设定：", en: "Character: " },
    { key: "rule", zh: "画面禁忌：", en: "Avoid: " },
] as const;

export function AgentMemoryView({
    onJumpThread,
}: {
    onJumpThread?: (threadId: string) => void;
}) {
    const { i18n, t } = useTranslation();
    const { message } = App.useApp();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const projectId = useAgentStore((state) => state.canvasContext?.snapshot.projectId || "");
    const projectTitle = useAgentStore((state) => state.canvasContext?.snapshot.title || "");
    const [records, setRecords] = useState<ProjectMemoryRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [draft, setDraft] = useState("");
    const [keyword, setKeyword] = useState("");
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingText, setEditingText] = useState("");
    const [saving, setSaving] = useState(false);
    const inputRef = useRef<HTMLInputElement>(null);
    const isEn = Boolean(i18n.language && i18n.language.toLowerCase().startsWith("en"));

    const refresh = useCallback(async () => {
        if (!projectId) {
            setRecords([]);
            setLoading(false);
            return;
        }
        setLoading(true);
        try {
            const list = await loadProjectMemoryRecords(projectId);
            setRecords(list);
        } finally {
            setLoading(false);
        }
    }, [projectId]);

    useEffect(() => {
        void refresh();
        const unsubscribe = onMemoryWrite(() => {
            void refresh();
        });
        return () => unsubscribe();
    }, [refresh]);

    const totalChars = useMemo(() => records.reduce((sum, item) => sum + item.content.length, 0), [records]);
    const usagePercent = Math.min(100, Math.round((totalChars / MEMORY_MAX_CHARS) * 100));

    const visibleRecords = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        if (!q) return records;
        return records.filter((item) => {
            const source = memorySourceLabel(item) || "";
            return `${item.content} ${source}`.toLowerCase().includes(q);
        });
    }, [keyword, records]);

    const handleAdd = async () => {
        const text = draft.trim();
        if (!projectId || !text || saving) return;
        setSaving(true);
        try {
            const added = await appendProjectMemory(projectId, text);
            setDraft("");
            if (added) {
                message.success(t("agent.memory.saved"));
                await refresh();
            } else {
                message.info(t("agent.memory.duplicate"));
            }
        } finally {
            setSaving(false);
        }
    };

    const handleSaveEdit = async (id: string) => {
        if (!projectId || saving) return;
        setSaving(true);
        try {
            await updateProjectMemoryEntry(projectId, id, editingText);
            setEditingId(null);
            setEditingText("");
            await refresh();
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (id: string) => {
        if (!projectId) return;
        await deleteProjectMemoryEntry(projectId, id);
        if (editingId === id) setEditingId(null);
        await refresh();
    };

    const handleClearAll = async () => {
        if (!projectId) return;
        await saveProjectMemory(projectId, "");
        setEditingId(null);
        message.success(t("agent.memory.cleared"));
        await refresh();
    };

    const applyPrefix = (prefix: string) => {
        setDraft((prev) => {
            const trimmed = prev.trim();
            if (!trimmed) return prefix;
            return trimmed.startsWith(prefix) ? prev : `${prefix}${trimmed}`;
        });
        window.setTimeout(() => inputRef.current?.focus(), 0);
    };

    if (!projectId) {
        return (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs" style={{ color: theme.node.muted }}>
                <BookMarked className="size-5 opacity-45" />
                <div>{t("agent.memory.noCanvas")}</div>
            </div>
        );
    }

    return (
        <div className="thin-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
            <div className="space-y-3">
                {/* 顶部项目与容量条 */}
                <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="min-w-0 truncate font-medium" style={{ color: theme.node.text }} title={projectTitle}>
                            {projectTitle || t("agent.memory.currentCanvas")}
                        </span>
                        <div className="flex shrink-0 items-center gap-2">
                            <span className="tabular-nums opacity-65" style={{ color: theme.node.muted }}>
                                {totalChars} / {MEMORY_MAX_CHARS}
                            </span>
                            {records.length ? (
                                <Popconfirm
                                    title={t("agent.memory.clearConfirm")}
                                    okText={t("agent.skillPack.delete")}
                                    cancelText={t("agent.skillPack.cancel")}
                                    okButtonProps={{ danger: true }}
                                    onConfirm={() => void handleClearAll()}
                                >
                                    <button type="button" className="text-[11px] opacity-65 transition hover:text-red-500 hover:opacity-100" style={{ color: theme.node.muted }}>
                                        {t("agent.memory.clearAll")}
                                    </button>
                                </Popconfirm>
                            ) : null}
                        </div>
                    </div>
                    <div className="h-1 w-full overflow-hidden rounded-full" style={{ background: theme.chat.cardBg }}>
                        <div
                            className="h-full rounded-full transition-all"
                            style={{
                                width: `${usagePercent}%`,
                                background: usagePercent > 85 ? "#d97706" : theme.node.text,
                                opacity: usagePercent ? 0.55 : 0,
                            }}
                        />
                    </div>
                </div>

                {/* 新增记忆 + 快捷设定块芯片 */}
                <div className="space-y-2 rounded-xl border p-2.5" style={{ borderColor: theme.node.stroke, background: theme.chat.cardBg }}>
                    <div className="flex items-center gap-1.5">
                        <input
                            ref={inputRef}
                            type="text"
                            value={draft}
                            disabled={saving}
                            placeholder={t("agent.memory.addPlaceholder")}
                            className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:opacity-55"
                            style={{ color: theme.node.text }}
                            onChange={(event) => setDraft(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                                    event.preventDefault();
                                    void handleAdd();
                                }
                            }}
                        />
                        <Button
                            size="small"
                            type="primary"
                            className="!h-7 !px-2.5"
                            disabled={!draft.trim() || saving}
                            icon={<Plus className="size-3.5" />}
                            onClick={() => void handleAdd()}
                        />
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                        {QUICK_PREFIXES.map((item) => {
                            const label = isEn ? item.en : item.zh;
                            return (
                                <button
                                    key={item.key}
                                    type="button"
                                    className="rounded-full border px-2 py-0.5 text-[11px] transition hover:opacity-100"
                                    style={{ borderColor: theme.node.stroke, color: theme.node.muted, opacity: 0.85 }}
                                    onClick={() => applyPrefix(label)}
                                >
                                    + {label.replace(/[：:]\s*$/, "")}
                                </button>
                            );
                        })}
                    </div>
                </div>

                {/* 搜索（条目多时出现） */}
                {records.length > 3 ? (
                    <Input
                        allowClear
                        size="small"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value)}
                        prefix={<Search className="size-3.5 opacity-55" />}
                        placeholder={t("agent.memory.searchPlaceholder")}
                    />
                ) : null}

                {/* 记忆条目列表 */}
                {loading ? (
                    <div className="py-8 text-center text-xs opacity-60" style={{ color: theme.node.muted }}>
                        {t("agent.skillPack.loading")}
                    </div>
                ) : visibleRecords.length ? (
                    <div className="space-y-2">
                        {visibleRecords.map((entry) => {
                            const isEditing = editingId === entry.id;
                            const sourceText = memorySourceLabel(entry);
                            const threadId = entry.source?.threadId;
                            return (
                                <div
                                    key={entry.id}
                                    className="group rounded-xl border px-3 py-2.5 text-xs transition"
                                    style={{ borderColor: isEditing ? theme.node.text : theme.node.stroke, background: theme.chat.cardBg, color: theme.node.text }}
                                >
                                    {isEditing ? (
                                        <div className="space-y-2">
                                            <Input.TextArea
                                                autoSize={{ minRows: 2, maxRows: 6 }}
                                                value={editingText}
                                                onChange={(event) => setEditingText(event.target.value)}
                                                onKeyDown={(event) => {
                                                    if (event.key === "Escape") {
                                                        setEditingId(null);
                                                        setEditingText("");
                                                    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                                                        event.preventDefault();
                                                        void handleSaveEdit(entry.id);
                                                    }
                                                }}
                                            />
                                            <div className="flex justify-end gap-1.5">
                                                <Button size="small" type="text" icon={<X className="size-3.5" />} onClick={() => setEditingId(null)}>
                                                    {t("agent.skillPack.cancel")}
                                                </Button>
                                                <Button size="small" type="primary" loading={saving} icon={<Check className="size-3.5" />} onClick={() => void handleSaveEdit(entry.id)}>
                                                    {t("agent.skillPack.save")}
                                                </Button>
                                            </div>
                                        </div>
                                    ) : (
                                        <>
                                            <div className="flex items-start gap-2">
                                                <div
                                                    className="min-w-0 flex-1 cursor-text whitespace-pre-wrap break-words leading-5"
                                                    onClick={() => {
                                                        setEditingId(entry.id);
                                                        setEditingText(entry.content);
                                                    }}
                                                >
                                                    {entry.content}
                                                </div>
                                                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                                                    <Tooltip title={t("agent.skillPack.edit")}>
                                                        <button
                                                            type="button"
                                                            className="grid size-6 place-items-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                                                            style={{ color: theme.node.muted }}
                                                            onClick={() => {
                                                                setEditingId(entry.id);
                                                                setEditingText(entry.content);
                                                            }}
                                                        >
                                                            <Pencil className="size-3" />
                                                        </button>
                                                    </Tooltip>
                                                    <Tooltip title={t("agent.skillPack.delete")}>
                                                        <button
                                                            type="button"
                                                            className="grid size-6 place-items-center rounded-md hover:bg-black/5 hover:text-red-500 dark:hover:bg-white/10"
                                                            style={{ color: theme.node.muted }}
                                                            onClick={() => void handleDelete(entry.id)}
                                                        >
                                                            <Trash2 className="size-3" />
                                                        </button>
                                                    </Tooltip>
                                                </div>
                                            </div>
                                            <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]" style={{ color: theme.node.muted }}>
                                                {sourceText ? (
                                                    threadId && onJumpThread ? (
                                                        <button
                                                            type="button"
                                                            className="inline-flex min-w-0 items-center gap-1 truncate opacity-75 transition hover:opacity-100"
                                                            onClick={() => onJumpThread(threadId)}
                                                            title={sourceText}
                                                        >
                                                            <MessageSquareText className="size-3 shrink-0" />
                                                            <span className="truncate">{sourceText}</span>
                                                        </button>
                                                    ) : (
                                                        <span className="inline-flex min-w-0 items-center gap-1 truncate opacity-70" title={sourceText}>
                                                            <MessageSquareText className="size-3 shrink-0" />
                                                            <span className="truncate">{sourceText}</span>
                                                        </span>
                                                    )
                                                ) : (
                                                    <span className="opacity-55">{t("agent.memory.manualEntry")}</span>
                                                )}
                                                <span className="shrink-0 tabular-nums opacity-55">
                                                    {new Date(entry.updatedAt || entry.createdAt).toLocaleDateString(i18n.language)}
                                                </span>
                                            </div>
                                        </>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="py-8 text-center text-xs leading-5 opacity-65" style={{ color: theme.node.muted }}>
                        {keyword.trim() ? t("agent.logs.noFiltered") : t("agent.memory.empty")}
                    </div>
                )}
            </div>
        </div>
    );
}
