import { useCallback, useEffect, useState } from "react";

import { App, Button, Empty, Input, Popconfirm, Tooltip } from "antd";
import { PackageOpen } from "lucide-react";

import { listAllSkills, saveSkill, type SkillRecord } from "@/lib/agent/agent-memory";
import { useAgentStore } from "@/stores/use-agent-store";
import { useTranslation } from "react-i18next";

/**
 * Web 技能包管理（专属 Agent 的流程知识库，与桥接的本机 Skill 页签无关）：
 * 列表 + 内联新建/编辑/删除；内容为 markdown 流程知识，Agent 经 load_skill 按需加载。
 * 存储走 agent-memory.ts（localforage / IndexedDB，scopedKey 按用户隔离）。
 */
export function AgentSkillPackView() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [skills, setSkills] = useState<SkillRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [editing, setEditing] = useState<{ originalName: string; name: string; content: string } | null>(null);
    const [viewing, setViewing] = useState<SkillRecord | null>(null);
    const [saving, setSaving] = useState(false);

    const refresh = useCallback(async () => {
        setLoading(true);
        try {
            // 全量列表 = 内置技能（只读，随软件分发）+ 用户自建技能
            setSkills(await listAllSkills());
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
        const onChanged = () => void refresh();
        window.addEventListener("agent:skills-changed", onChanged);
        return () => window.removeEventListener("agent:skills-changed", onChanged);
    }, [refresh]);

    const startCreate = () => setEditing({ originalName: "", name: "", content: "" });

    const startEdit = (skill: SkillRecord) => setEditing({ originalName: skill.name, name: skill.name, content: skill.content });

    const handleSave = async () => {
        if (!editing) return;
        const name = editing.name.trim();
        if (!name) {
            message.warning(t("agent.skillPack.nameRequired"));
            return;
        }
        setSaving(true);
        try {
            await saveSkill(name, editing.content);
            // 重命名时清理旧条目（saveSkill 按名覆盖，改名会留下旧名副本）
            if (editing.originalName && editing.originalName !== name) await saveSkill(editing.originalName, "");
            message.success(t("agent.skillPack.saved"));
            setEditing(null);
            await refresh();
        } catch {
            message.error(t("agent.skillPack.saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (name: string) => {
        await saveSkill(name, "");
        message.success(t("agent.skillPack.deleted"));
        await refresh();
    };

    if (viewing) {
        return (
            <div className="flex h-full flex-col gap-3 p-3">
                <div className="flex items-center gap-2">
                    <Button size="small" type="text" onClick={() => setViewing(null)}>
                        ← {t("agent.skillPack.back")}
                    </Button>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{viewing.name}</span>
                    {viewing.builtin ? <span className="shrink-0 rounded bg-black/5 px-1.5 py-0.5 text-[10px] dark:bg-white/10">内置</span> : null}
                </div>
                {viewing.description ? <div className="text-xs opacity-60">{viewing.description}</div> : null}
                <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/60 p-3 text-xs leading-5">
                    {viewing.content}
                </div>
            </div>
        );
    }

    if (editing) {
        return (
            <div className="flex h-full flex-col gap-3 p-3">
                <div className="flex items-center gap-2">
                    <Input
                        value={editing.name}
                        onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                        placeholder={t("agent.skillPack.namePlaceholder")}
                        maxLength={40}
                        className="flex-1"
                    />
                </div>
                <Input.TextArea
                    value={editing.content}
                    onChange={(event) => setEditing({ ...editing, content: event.target.value })}
                    placeholder={t("agent.skillPack.contentPlaceholder")}
                    rows={16}
                    className="flex-1 font-mono !text-xs"
                />
                <div className="flex items-center justify-between">
                    <span className="text-xs opacity-60">{t("agent.skillPack.charCount", { count: editing.content.length })}</span>
                    <div className="flex gap-2">
                        <Button size="small" onClick={() => setEditing(null)}>
                            {t("agent.skillPack.cancel")}
                        </Button>
                        <Button size="small" type="primary" loading={saving} onClick={() => void handleSave()}>
                            {t("agent.skillPack.save")}
                        </Button>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="flex h-full flex-col gap-2 p-3">
            <div className="flex items-center justify-between">
                <span className="text-xs opacity-60">{t("agent.skillPack.hint")}</span>
                <Button size="small" type="primary" onClick={startCreate}>
                    {t("agent.skillPack.create")}
                </Button>
            </div>
            <div className="thin-scrollbar flex-1 overflow-y-auto">
                {loading ? (
                    <div className="p-4 text-center text-xs opacity-60">{t("agent.skillPack.loading")}</div>
                ) : !skills.length ? (
                    <Empty description={t("agent.skillPack.empty")} className="!my-8" />
                ) : (
                    <div className="flex flex-col gap-1.5">
                        {skills.map((skill) => (
                            <div
                                key={skill.name}
                                className={"flex items-center gap-2.5 rounded-lg border border-border/60 px-2.5 py-2" + (skill.builtin ? " cursor-pointer transition hover:bg-black/[0.03] dark:hover:bg-white/[0.04]" : "")}
                                onClick={skill.builtin ? () => setViewing(skill) : undefined}
                            >
                                {skill.coverUrl ? (
                                    <img src={skill.coverUrl} alt="" loading="lazy" decoding="async" className="size-10 shrink-0 rounded-md object-cover" />
                                ) : (
                                    <span className="grid size-10 shrink-0 place-items-center rounded-md bg-black/[0.04] opacity-55 dark:bg-white/[0.06]">
                                        <PackageOpen className="size-4" />
                                    </span>
                                )}
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5">
                                        <span className="truncate text-sm font-medium">{skill.name}</span>
                                        {skill.builtin ? <span className="shrink-0 rounded bg-black/5 px-1.5 py-0.5 text-[10px] dark:bg-white/10">内置</span> : null}
                                    </div>
                                    <div className="truncate text-xs opacity-60">
                                        {skill.description || t("agent.skillPack.charCount", { count: skill.content.length })}{skill.updatedAt ? ` · ${new Date(skill.updatedAt).toLocaleDateString()}` : ""}
                                    </div>
                                </div>
                                <Button
                                    size="small"
                                    type="text"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        useAgentStore.getState().setAgentState({ activeTab: "chat" });
                                        window.setTimeout(() => {
                                            window.dispatchEvent(new CustomEvent("agent:insert-skill", { detail: { name: skill.name, coverUrl: skill.coverUrl } }));
                                        }, 20);
                                    }}
                                >
                                    使用
                                </Button>
                                {skill.builtin ? (
                                    <span className="shrink-0 text-xs opacity-50">{t("agent.skillPack.viewDetail")}</span>
                                ) : (
                                    <>
                                        <Tooltip title={t("agent.skillPack.edit")}>
                                            <Button size="small" type="text" onClick={() => startEdit(skill)}>
                                                {t("agent.skillPack.edit")}
                                            </Button>
                                        </Tooltip>
                                        <Popconfirm title={t("agent.skillPack.deleteConfirm", { name: skill.name })} onConfirm={() => void handleDelete(skill.name)}>
                                            <Button size="small" type="text" danger>
                                                {t("agent.skillPack.delete")}
                                            </Button>
                                        </Popconfirm>
                                    </>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
