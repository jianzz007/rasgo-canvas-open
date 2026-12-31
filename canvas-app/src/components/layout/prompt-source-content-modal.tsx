import { App, Empty, Modal, Table, Tooltip } from "antd";
import { Copy, Eye, FolderPlus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { ToolbarSearchInput } from "@/components/ui/sliding-tabs";
import { CountBadge, SurfaceButton } from "@/components/ui/surface-controls";
import { PromptDetailDialog } from "@/pages/prompts/components/prompt-detail-dialog";
import { useCopyText } from "@/hooks/use-copy-text";
import { useAssetStore } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { fetchSourcePrompts, refreshSource, type Prompt } from "@/services/api/prompts";
import type { PromptSource } from "@/services/api/prompt-source-presets";

export function PromptSourceContentModal({ source, onClose }: { source: PromptSource | null; onClose: () => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const [items, setItems] = useState<Prompt[]>([]);
    const [loading, setLoading] = useState(false);
    const [search, setSearch] = useState("");
    const [detail, setDetail] = useState<Prompt | null>(null);
    const copyText = useCopyText();
    const addAsset = useAssetStore((state) => state.addAsset);

    const load = useCallback(
        async (force: boolean) => {
            if (!source) return;
            setLoading(true);
            try {
                setItems(force ? await refreshSourceItems(source.id) : await fetchSourcePrompts(source.id));
            } catch (error) {
                message.error(error instanceof Error ? error.message : t("config.promptSources.content.loadFailed"));
            } finally {
                setLoading(false);
            }
        },
        [source, message, t],
    );

    useEffect(() => {
        if (source) {
            setSearch("");
            void load(false);
        } else {
            setItems([]);
        }
    }, [source, load]);

    const filteredItems = useMemo(() => {
        const kw = search.trim().toLowerCase();
        if (!kw) return items;
        return items.filter((item) =>
            [item.title, item.prompt, item.description, ...(item.tags || [])].join(" ").toLowerCase().includes(kw),
        );
    }, [items, search]);

    const saveAsset = (item: Prompt) => {
        addAsset({
            kind: "text",
            title: item.title,
            coverUrl: item.coverUrl,
            tags: item.tags,
            source: item.category,
            data: { content: item.prompt },
            metadata: { source: "prompt-library", promptId: item.id, githubUrl: item.githubUrl },
        });
        message.success(t("common.addedToAssets"));
    };

    const pillStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.05)",
        color: isDark ? "#d4d4d4" : "#525252",
    } as const;

    return (
        <>
            <Modal
                open={Boolean(source)}
                onCancel={onClose}
                width={980}
                centered
                footer={null}
                title={
                    <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
                        <div className="flex items-center gap-2">
                            <span className="text-base font-semibold">{source?.name || ""}</span>
                            <CountBadge count={filteredItems.length} />
                        </div>
                        <div className="flex items-center gap-2">
                            <ToolbarSearchInput
                                size="sm"
                                value={search}
                                onChange={setSearch}
                                placeholder="搜索标题、内容或标签"
                                className="w-[220px]"
                            />
                            <SurfaceButton size="sm" disabled={loading} onClick={() => void load(true)}>
                                <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                                <span>{t("config.promptSources.content.refresh")}</span>
                            </SurfaceButton>
                        </div>
                    </div>
                }
            >
                <Table<Prompt>
                    rowKey="id"
                    size="small"
                    loading={loading}
                    dataSource={filteredItems}
                    pagination={{ pageSize: 10, showSizeChanger: false, size: "small", hideOnSinglePage: true }}
                    scroll={{ y: "56vh" }}
                    locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={search ? "没有匹配的提示词" : t("config.promptSources.content.empty")} /> }}
                    columns={[
                        {
                            title: t("config.promptSources.content.cover"),
                            dataIndex: "coverUrl",
                            width: 68,
                            render: (coverUrl: string) =>
                                coverUrl ? (
                                    <img src={coverUrl} alt="" loading="lazy" className="size-12 rounded-[6px] object-cover" />
                                ) : (
                                    <div className="size-12 rounded-[6px]" style={pillStyle} />
                                ),
                        },
                        {
                            title: t("config.promptSources.content.titleColumn"),
                            dataIndex: "title",
                            render: (title: string, item) => (
                                <div className="min-w-0">
                                    <div className="truncate text-[13px] font-medium">{title}</div>
                                    <div className="mt-0.5 line-clamp-2 text-xs text-neutral-500">{item.prompt}</div>
                                </div>
                            ),
                        },
                        {
                            title: t("config.promptSources.content.tags"),
                            dataIndex: "tags",
                            width: 190,
                            render: (tags: string[]) => (
                                <div className="flex flex-wrap gap-1">
                                    {tags.slice(0, 4).map((tag) => (
                                        <span key={tag} className="rounded-[4px] px-1.5 py-0.5 text-[11px] leading-none" style={pillStyle}>
                                            {tag}
                                        </span>
                                    ))}
                                </div>
                            ),
                        },
                        {
                            title: t("config.promptSources.content.actions"),
                            width: 132,
                            align: "right",
                            render: (_, item) => (
                                <div className="flex items-center justify-end gap-1">
                                    <Tooltip title={t("common.copy")}>
                                        <SurfaceButton
                                            size="icon-sm"
                                            variant="ghost"
                                            className="!size-7"
                                            onClick={() => copyText(item.prompt, t("common.promptCopied"))}
                                            aria-label={t("common.copy")}
                                        >
                                            <Copy className="size-3.5" />
                                        </SurfaceButton>
                                    </Tooltip>
                                    <Tooltip title={t("common.details")}>
                                        <SurfaceButton
                                            size="icon-sm"
                                            variant="ghost"
                                            className="!size-7"
                                            onClick={() => setDetail(item)}
                                            aria-label={t("common.details")}
                                        >
                                            <Eye className="size-3.5" />
                                        </SurfaceButton>
                                    </Tooltip>
                                    <Tooltip title={t("common.addToAssets")}>
                                        <SurfaceButton
                                            size="icon-sm"
                                            variant="ghost"
                                            className="!size-7"
                                            onClick={() => saveAsset(item)}
                                            aria-label={t("common.addToAssets")}
                                        >
                                            <FolderPlus className="size-3.5" />
                                        </SurfaceButton>
                                    </Tooltip>
                                </div>
                            ),
                        },
                    ]}
                />
            </Modal>
            <PromptDetailDialog
                prompt={detail}
                onClose={() => setDetail(null)}
                onCopy={(prompt) => copyText(prompt, t("common.promptCopied"))}
                onSaveAsset={saveAsset}
            />
        </>
    );
}

async function refreshSourceItems(sourceId: string) {
    await refreshSource(sourceId);
    return fetchSourcePrompts(sourceId);
}
