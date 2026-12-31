import { App, Checkbox, Input, Modal } from "antd";
import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { SlidingTabs, ToolbarSearchInput } from "@/components/ui/sliding-tabs";
import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";
import { fetchChannelModels } from "@/services/api/image";
import { guessCapability, type ModelCapability, type ModelChannel } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";

type CapFilter = "all" | ModelCapability;

export function ModelSelectModal({ open, channel, selectedNames, onConfirm, onClose }: { open: boolean; channel: ModelChannel | null; selectedNames: string[]; onConfirm: (names: string[]) => void; onClose: () => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [existing, setExisting] = useState<string[]>([]);
    const [fetched, setFetched] = useState<string[]>([]);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [activeTab, setActiveTab] = useState("new");
    const [capFilter, setCapFilter] = useState<CapFilter>("all");
    const [search, setSearch] = useState("");
    const [manual, setManual] = useState("");
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (!open) return;
        setExisting(selectedNames);
        setFetched([]);
        setSelected(new Set(selectedNames));
        setActiveTab(selectedNames.length ? "existing" : "new");
        setCapFilter("all");
        setSearch("");
        setManual("");
    }, [open, selectedNames]);

    const currentList = activeTab === "new" ? fetched : existing;
    const visibleList = useMemo(() => {
        const keyword = search.trim().toLowerCase();
        return currentList.filter((name) => {
            if (capFilter !== "all" && guessCapability(name) !== capFilter) return false;
            return !keyword || name.toLowerCase().includes(keyword);
        });
    }, [currentList, search, capFilter]);
    const visibleSelectedCount = visibleList.filter((name) => selected.has(name)).length;

    const toggle = (name: string, checked: boolean) =>
        setSelected((current) => {
            const next = new Set(current);
            if (checked) next.add(name);
            else next.delete(name);
            return next;
        });

    const selectVisible = (checked: boolean) =>
        setSelected((current) => {
            const next = new Set(current);
            visibleList.forEach((name) => (checked ? next.add(name) : next.delete(name)));
            return next;
        });

    const addManual = () => {
        const name = manual.trim();
        if (!name) return;
        if (!fetched.includes(name) && !existing.includes(name)) setFetched((current) => [name, ...current]);
        setSelected((current) => new Set(current).add(name));
        setManual("");
        setActiveTab("new");
    };

    const fetchModels = async () => {
        if (!channel) return;
        if (!channel.baseUrl.trim() || !channel.apiKey.trim()) {
            message.error(t("config.modelSelect.missingConfig"));
            return;
        }
        setLoading(true);
        try {
            const models = await fetchChannelModels(channel);
            setFetched(models);
            setActiveTab("new");
            message.success(t("config.modelSelect.fetched", { count: models.length }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.modelSelect.fetchFailed"));
        } finally {
            setLoading(false);
        }
    };

    const confirm = () => {
        const ordered = [...existing, ...fetched].filter((name, index, list) => list.indexOf(name) === index).filter((name) => selected.has(name));
        onConfirm(ordered);
        onClose();
    };

    return (
        <Modal
            open={open}
            width={860}
            centered
            zIndex={1300}
            onCancel={onClose}
            title={
                <div className="flex items-center gap-2">
                    <span>{t("config.modelSelect.title")}</span>
                    <CountBadge count={`${selected.size} / ${new Set([...existing, ...fetched]).size}`} />
                </div>
            }
            styles={{ body: { maxHeight: "64vh", overflowY: "auto", paddingTop: 8 } }}
            footer={
                <div className="flex items-center justify-end gap-2">
                    <SurfaceButton size="sm" onClick={onClose}>
                        {t("common.cancel")}
                    </SurfaceButton>
                    <SurfaceButton variant="primary" size="sm" onClick={confirm}>
                        {t("config.modelSelect.confirm")}
                    </SurfaceButton>
                </div>
            }
        >
            <div className="space-y-3.5">
                <div className="flex flex-wrap items-center gap-2">
                    <ToolbarSearchInput
                        size="sm"
                        value={search}
                        onChange={setSearch}
                        placeholder={t("config.modelSelect.search")}
                        className="min-w-[200px] flex-1"
                    />
                    <div className="flex min-w-[220px] flex-1 items-center gap-1.5">
                        <Input
                            size="middle"
                            className="!h-8"
                            value={manual}
                            onChange={(event) => setManual(event.target.value)}
                            onPressEnter={addManual}
                            placeholder={t("config.modelSelect.modelName")}
                        />
                        <SurfaceButton size="sm" onClick={addManual} disabled={!manual.trim()}>
                            <Plus className="size-3.5" />
                            <span>{t("config.modelSelect.add")}</span>
                        </SurfaceButton>
                    </div>
                    <SurfaceButton variant="primary" size="sm" onClick={() => void fetchModels()} disabled={loading}>
                        <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                        <span>{t("config.modelSelect.fetch")}</span>
                    </SurfaceButton>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                        <SlidingTabs
                            size="sm"
                            value={activeTab}
                            onChange={setActiveTab}
                            items={[
                                { key: "new", label: t("config.modelSelect.fetchedTab", { count: fetched.length }) },
                                { key: "existing", label: t("config.modelSelect.existingTab", { count: existing.length }) },
                            ]}
                        />
                        <SlidingTabs
                            size="sm"
                            value={capFilter}
                            onChange={(v) => setCapFilter(v as CapFilter)}
                            items={[
                                { key: "all", label: "全部" },
                                { key: "image", label: t("config.channelEditor.capabilities.image") },
                                { key: "video", label: t("config.channelEditor.capabilities.video") },
                                { key: "text", label: t("config.channelEditor.capabilities.text") },
                                { key: "audio", label: t("config.channelEditor.capabilities.audio") },
                            ]}
                        />
                    </div>
                    <div className="flex items-center gap-1.5">
                        <span className="mr-1 text-xs text-neutral-400 tabular-nums">
                            {visibleSelectedCount}/{visibleList.length}
                        </span>
                        <SurfaceButton size="sm" disabled={!visibleList.length} onClick={() => selectVisible(true)}>
                            {t("config.modelSelect.selectVisible")}
                        </SurfaceButton>
                        <SurfaceButton size="sm" disabled={!visibleSelectedCount} onClick={() => selectVisible(false)}>
                            {t("config.modelSelect.clearVisible")}
                        </SurfaceButton>
                    </div>
                </div>

                {visibleList.length ? (
                    <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
                        {visibleList.map((name) => {
                            const isChecked = selected.has(name);
                            return (
                                <label
                                    key={name}
                                    className="flex cursor-pointer items-center gap-2.5 rounded-[8px] px-3 py-2 transition-colors"
                                    style={{
                                        backgroundColor: isChecked
                                            ? isDark
                                                ? "rgba(255, 255, 255, 0.07)"
                                                : "rgba(0, 0, 0, 0.045)"
                                            : isDark
                                              ? "rgba(255, 255, 255, 0.02)"
                                              : "rgba(0, 0, 0, 0.015)",
                                        border: isChecked
                                            ? isDark
                                                ? "1px solid rgba(255, 255, 255, 0.16)"
                                                : "1px solid rgba(0, 0, 0, 0.16)"
                                            : isDark
                                              ? "1px solid rgba(255, 255, 255, 0.06)"
                                              : "1px solid rgba(0, 0, 0, 0.05)",
                                    }}
                                >
                                    <Checkbox checked={isChecked} onChange={(event) => toggle(name, event.target.checked)} />
                                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={name}>
                                        {name}
                                    </span>
                                </label>
                            );
                        })}
                    </div>
                ) : (
                    <div
                        className="rounded-[10px] py-10 text-center text-xs text-neutral-400"
                        style={{
                            border: isDark ? "1px dashed rgba(255, 255, 255, 0.10)" : "1px dashed rgba(0, 0, 0, 0.10)",
                        }}
                    >
                        {t(activeTab === "new" ? "config.modelSelect.fetchedEmpty" : "config.modelSelect.existingEmpty")}
                    </div>
                )}
            </div>
        </Modal>
    );
}
