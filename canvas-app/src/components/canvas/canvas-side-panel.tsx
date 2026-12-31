import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type UIEvent } from "react";
import { App, Dropdown, Empty, Input, Modal, Popconfirm, Select, Spin, Tooltip } from "antd";
import type { MenuProps } from "antd";
import { useQuery } from "@tanstack/react-query";
import {
    Check,
    ChevronRight,
    Download,
    Eye,
    FileText,
    Film,
    Folder,
    FolderInput,
    FolderPlus,
    FolderTree,
    Image as ImageIcon,
    LayoutList,
    ListChecks,
    MoreHorizontal,
    Music2,
    Plus,
    Settings2,
    Square,
    Table2,
    Trash2,
    Type,
    UserSquare2,
    Video,
    X,
} from "lucide-react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { OverflowCategoryBar, SlidingTabs, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { downloadAssetsZip } from "@/lib/asset-archive";
import { mapWithConcurrency } from "@/lib/async-pool";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { exportCanvasNodes } from "@/lib/canvas/canvas-export";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { isSensitivePromptText, PROMPTS_HIDE_SENSITIVE_EVENT, PROMPTS_HIDE_SENSITIVE_KEY } from "@/lib/image-safety";
import {
    derivePromptCategory,
    PROMPT_CATEGORY_DISPLAY_ORDER,
    type PromptCategoryKey,
} from "@/lib/prompt-category";
import { TAG_ZH_MAP } from "@/lib/prompt-tags";
import { cn } from "@/lib/utils";
import { resolveAssetDisplayImageUrl, resolveAssetDisplayVideoUrl } from "@/lib/workbench-handoff";
import { PromptDetailDialog } from "@/pages/prompts/components/prompt-detail-dialog";
import { ALL_PROMPTS_OPTION, getAllPrompts, type Prompt } from "@/services/api/prompts";
import { uploadMediaFile } from "@/services/file-storage";
import { uploadImage } from "@/services/image-storage";
import { useAssetStore, type Asset, type AssetKind } from "@/stores/use-asset-store";
import {
    CANVAS_SIDE_PANEL_MAX_WIDTH,
    CANVAS_SIDE_PANEL_MIN_WIDTH,
    CANVAS_SIDE_PANEL_MOTION_MS,
    useCanvasSidePanelStore,
} from "@/stores/use-canvas-side-panel-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

import { buildInsertPayload, type InsertAssetPayload } from "./asset-picker-modal";

const PANEL_MOTION_SECONDS = CANVAS_SIDE_PANEL_MOTION_MS / 1000;
const PANEL_EASE = [0.22, 1, 0.36, 1] as const;
const UPLOAD_CONCURRENCY = 3;
const PROMPT_BATCH_SIZE = 30;

type PanelTab = "canvas" | "assets" | "prompts";

type Props = {
    nodes: CanvasNodeData[];
    selectedNodeIds: Set<string>;
    onFocusNode: (nodeId: string) => void;
    onPreviewNode: (nodeId: string) => void;
    onInsertAsset: (payload: InsertAssetPayload) => void;
    /** 选择模式勾选 ≥2 张图片时，直接触发「合成短片」（把勾选的图片节点 id 按顺序传回）。 */
    onShortFilmSelect?: (nodeIds: string[]) => void;
};

const NODE_TYPE_ICON: Record<string, typeof Square> = {
    [CanvasNodeType.Image]: ImageIcon,
    [CanvasNodeType.Video]: Video,
    [CanvasNodeType.Audio]: Music2,
    [CanvasNodeType.Text]: Type,
    [CanvasNodeType.Config]: Settings2,
    [CanvasNodeType.Group]: Square,
    [CanvasNodeType.BatchTable]: Table2,
    [CanvasNodeType.CharacterCard]: UserSquare2,
    [CanvasNodeType.Storyboard]: LayoutList,
};

const STATUS_COLOR: Record<string, string> = {
    success: "#22c55e",
    loading: "#f59e0b",
    error: "#ef4444",
    idle: "transparent",
};

export function CanvasSidePanel({
    nodes,
    selectedNodeIds,
    onFocusNode,
    onPreviewNode,
    onInsertAsset,
    onShortFilmSelect,
}: Props) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];
    const [tab, setTab] = useState<PanelTab>("canvas");
    const width = useCanvasSidePanelStore((state) => state.width);
    const panelOpen = useCanvasSidePanelStore((state) => state.panelOpen);
    const panelMounted = useCanvasSidePanelStore((state) => state.panelMounted);
    const panelClosing = useCanvasSidePanelStore((state) => state.panelClosing);
    const closePanel = useCanvasSidePanelStore((state) => state.closePanel);
    const setWidth = useCanvasSidePanelStore((state) => state.setWidth);
    const isMobile = useIsMobile();
    const [resizing, setResizing] = useState(false);

    const panelTabItems = useMemo<SlidingTabItem<PanelTab>[]>(
        () => [
            { key: "canvas", label: t("canvas.sidePanel.canvas") },
            { key: "assets", label: t("canvas.sidePanel.assets") },
            { key: "prompts", label: t("canvas.sidePanel.prompts") },
        ],
        [t],
    );

    const startResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = width;
        let nextWidth = startWidth;
        const onMove = (moveEvent: PointerEvent) => {
            nextWidth = Math.min(
                CANVAS_SIDE_PANEL_MAX_WIDTH,
                Math.max(CANVAS_SIDE_PANEL_MIN_WIDTH, startWidth + moveEvent.clientX - startX),
            );
            setWidth(nextWidth);
        };
        const onUp = () => {
            localStorage.setItem("canvas-side-panel-width", String(nextWidth));
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            setResizing(false);
        };
        setResizing(true);
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    };

    if (!panelMounted) return null;

    const maxWidthByViewport =
        typeof window === "undefined"
            ? width
            : Math.max(CANVAS_SIDE_PANEL_MIN_WIDTH, Math.floor(window.innerWidth * 0.45));
    const effectiveWidth = Math.min(width, maxWidthByViewport);

    if (isMobile) {
        return (
            <>
                <motion.div
                    className="fixed inset-0 z-[80] bg-black/50 backdrop-blur-[2px]"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: panelOpen ? 1 : 0 }}
                    transition={{ duration: 0.2 }}
                    style={{ pointerEvents: panelOpen && !panelClosing ? "auto" : "none" }}
                    onClick={closePanel}
                />
                <motion.aside
                    className="fixed inset-y-0 left-0 z-[85] flex w-[min(85vw,320px)] max-w-full flex-col overflow-hidden border-r shadow-2xl"
                    initial={{ x: "-100%" }}
                    animate={{ x: panelOpen ? 0 : "-100%" }}
                    transition={{ duration: 0.25, ease: PANEL_EASE }}
                    style={{
                        paddingTop: "env(safe-area-inset-top, 0px)",
                        paddingBottom: "env(safe-area-inset-bottom, 0px)",
                        background: theme.toolbar.panel,
                        borderColor: theme.toolbar.border,
                        color: theme.node.text,
                        pointerEvents: panelClosing ? "none" : undefined,
                    }}
                    data-canvas-no-zoom
                >
                    <div className="flex items-center gap-2 px-3 pt-3">
                        <div className="min-w-0 flex-1">
                            <SlidingTabs size="sm" fullWidth items={panelTabItems} value={tab} onChange={setTab} />
                        </div>
                        <button
                            type="button"
                            onClick={closePanel}
                            aria-label={t("common.close", { defaultValue: "关闭" })}
                            className="grid size-8 shrink-0 place-items-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.node.muted }}
                        >
                            <X className="size-4" />
                        </button>
                    </div>
                    <div className="mt-2.5 min-h-0 flex-1 overflow-hidden">
                        {tab === "canvas" ? (
                            <CanvasNodesTab
                                nodes={nodes}
                                selectedNodeIds={selectedNodeIds}
                                onFocusNode={(id) => {
                                    onFocusNode(id);
                                    closePanel();
                                }}
                                onPreviewNode={onPreviewNode}
                                theme={theme}
                                isDark={isDark}
                                onShortFilmSelect={onShortFilmSelect}
                            />
                        ) : tab === "assets" ? (
                            <CanvasAssetsTab
                                onInsert={(payload) => {
                                    onInsertAsset(payload);
                                    closePanel();
                                }}
                                theme={theme}
                                isDark={isDark}
                            />
                        ) : (
                            <CanvasPromptsTab
                                onInsert={(payload) => {
                                    onInsertAsset(payload);
                                    closePanel();
                                }}
                                theme={theme}
                                isDark={isDark}
                                panelWidth={300}
                            />
                        )}
                    </div>
                </motion.aside>
            </>
        );
    }

    return (
        <motion.div
            className="relative z-[60] flex h-full shrink-0"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: panelOpen ? effectiveWidth + 1 : 0, opacity: panelOpen ? 1 : 0 }}
            transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: PANEL_EASE }}
            style={{ overflow: "clip", pointerEvents: panelClosing ? "none" : undefined }}
        >
            <motion.aside
                className="relative flex h-full shrink-0 flex-col overflow-hidden border-r"
                initial={{ x: -48 }}
                animate={{ x: panelClosing ? -28 : 0 }}
                transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: PANEL_EASE }}
                style={{
                    width: effectiveWidth,
                    background: theme.toolbar.panel,
                    borderColor: theme.toolbar.border,
                    color: theme.node.text,
                }}
                data-canvas-no-zoom
            >
                <div className="px-3 pt-3">
                    <SlidingTabs size="sm" fullWidth items={panelTabItems} value={tab} onChange={setTab} />
                </div>
                <div className="mt-2.5 min-h-0 flex-1 overflow-hidden">
                    {tab === "canvas" ? (
                        <CanvasNodesTab
                            nodes={nodes}
                            selectedNodeIds={selectedNodeIds}
                            onFocusNode={onFocusNode}
                            onPreviewNode={onPreviewNode}
                            theme={theme}
                            isDark={isDark}
                            onShortFilmSelect={onShortFilmSelect}
                        />
                    ) : tab === "assets" ? (
                        <CanvasAssetsTab onInsert={onInsertAsset} theme={theme} isDark={isDark} />
                    ) : (
                        <CanvasPromptsTab onInsert={onInsertAsset} theme={theme} isDark={isDark} panelWidth={effectiveWidth} />
                    )}
                </div>
                <button
                    type="button"
                    className="absolute inset-y-0 right-0 z-40 w-4 translate-x-1/2 cursor-col-resize"
                    onPointerDown={startResize}
                    aria-label={t("canvas.sidePanel.resize")}
                />
            </motion.aside>
        </motion.div>
    );
}

// ---------------------------------------------------------------------------
// Canvas tab: list nodes and center, zoom, and select the clicked node.
// ---------------------------------------------------------------------------

const MARKED_NODE_FILTER = "marked";

const NODE_FILTER_VALUES = [
    "all",
    MARKED_NODE_FILTER,
    CanvasNodeType.Image,
    CanvasNodeType.Video,
    CanvasNodeType.Text,
    CanvasNodeType.Audio,
    CanvasNodeType.Config,
    CanvasNodeType.BatchTable,
    CanvasNodeType.CharacterCard,
    CanvasNodeType.Storyboard,
    CanvasNodeType.Group,
];

function nodeFilterLabel(value: string, t: (key: string) => string) {
    if (value === "all") return t("common.all");
    if (value === CanvasNodeType.BatchTable) return "批量表";
    if (value === CanvasNodeType.CharacterCard) return "角色卡";
    if (value === CanvasNodeType.Storyboard) return "分镜表";
    return t(`canvas.sidePanel.filter.${value}`);
}

function nodePreviewText(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
    return getNodeDefinition(node.type)?.title || node.type;
}

function CanvasNodesTab({
    nodes,
    selectedNodeIds,
    onFocusNode,
    onPreviewNode,
    theme,
    isDark,
    onShortFilmSelect,
}: {
    nodes: CanvasNodeData[];
    selectedNodeIds: Set<string>;
    onFocusNode: (nodeId: string) => void;
    onPreviewNode: (nodeId: string) => void;
    theme: CanvasTheme;
    isDark: boolean;
    onShortFilmSelect?: (nodeIds: string[]) => void;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [keyword, setKeyword] = useState("");
    const [typeFilter, setTypeFilter] = useState<string>("all");
    const [groupTreeMode, setGroupTreeMode] = useState(true);
    const [collapsedGroupIds, setCollapsedGroupIds] = useState<Record<string, boolean>>({});
    const [selectMode, setSelectMode] = useState(false);
    const [checked, setChecked] = useState<Set<string>>(new Set());
    const [exporting, setExporting] = useState(false);
    // 1500+ 节点大画布下按 60 条分批挂载，避免打开侧栏瞬间创建上万 DOM 节点。
    const [visibleCount, setVisibleCount] = useState(60);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return nodes.filter((node) => {
            const matchesType =
                typeFilter === "all"
                    ? true
                    : typeFilter === MARKED_NODE_FILTER
                      ? Boolean(node.metadata?.marked)
                      : node.type === typeFilter;
            const matchesQuery =
                !query ||
                [node.title, node.metadata?.content, node.metadata?.prompt]
                    .filter(Boolean)
                    .join(" ")
                    .toLowerCase()
                    .includes(query);
            return matchesType && matchesQuery;
        });
    }, [nodes, keyword, typeFilter]);

    const orderedNodes = useMemo(() => {
        if (!groupTreeMode || typeFilter !== "all" || keyword.trim()) {
            return filtered.map((node) => ({ node, depth: 0, childCount: 0, hiddenByGroup: false }));
        }
        const groups = filtered.filter((n) => n.type === CanvasNodeType.Group);
        const groupIdSet = new Set(groups.map((g) => g.id));
        const childrenByGroup = new Map<string, CanvasNodeData[]>();
        const ungrouped: CanvasNodeData[] = [];
        for (const node of filtered) {
            if (node.type === CanvasNodeType.Group) continue;
            const gid = node.metadata?.groupId;
            if (gid && groupIdSet.has(gid)) {
                const list = childrenByGroup.get(gid) || [];
                list.push(node);
                childrenByGroup.set(gid, list);
            } else {
                ungrouped.push(node);
            }
        }
        const rows: Array<{ node: CanvasNodeData; depth: number; childCount: number; hiddenByGroup: boolean }> = [];
        for (const g of groups) {
            const kids = childrenByGroup.get(g.id) || [];
            rows.push({ node: g, depth: 0, childCount: kids.length, hiddenByGroup: false });
            const collapsed = Boolean(collapsedGroupIds[g.id]);
            if (!collapsed) {
                for (const kid of kids) rows.push({ node: kid, depth: 1, childCount: 0, hiddenByGroup: false });
            }
        }
        for (const node of ungrouped) rows.push({ node, depth: 0, childCount: 0, hiddenByGroup: false });
        return rows;
    }, [collapsedGroupIds, filtered, groupTreeMode, keyword, typeFilter]);

    useEffect(() => {
        setVisibleCount(60);
    }, [keyword, typeFilter]);

    const visibleNodes = useMemo(() => orderedNodes.slice(0, visibleCount), [orderedNodes, visibleCount]);
    const handleNodesScroll = (event: UIEvent<HTMLDivElement>) => {
        if (visibleCount >= orderedNodes.length) return;
        const el = event.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) {
            setVisibleCount((prev) => Math.min(orderedNodes.length, prev + 60));
        }
    };

    const exitSelect = () => {
        setSelectMode(false);
        setChecked(new Set());
    };
    const toggleChecked = (id: string) =>
        setChecked((prev) => {
            const next = new Set(prev);
            next.has(id) ? next.delete(id) : next.add(id);
            return next;
        });
    const allChecked = filtered.length > 0 && filtered.every((node) => checked.has(node.id));
    const toggleAll = () => setChecked(allChecked ? new Set() : new Set(filtered.map((node) => node.id)));
    const checkedImageIds = nodes
        .filter((node) => checked.has(node.id) && node.type === CanvasNodeType.Image && node.metadata?.content)
        .map((node) => node.id);

    const handleExport = async () => {
        const targets = nodes.filter((node) => checked.has(node.id));
        if (!targets.length) return;
        setExporting(true);
        const hide = message.loading(t("canvas.sidePanel.exporting"), 0);
        try {
            await exportCanvasNodes(targets, t("canvas.sidePanel.exportName", { count: targets.length }));
            message.success(t("canvas.sidePanel.exported", { count: targets.length }));
            exitSelect();
        } catch (error) {
            console.error(error);
            message.error(t("canvas.sidePanel.exportFailed"));
        } finally {
            hide();
            setExporting(false);
        }
    };

    return (
        <div className="flex h-full flex-col">
            <div className="flex items-center gap-2 px-3 pb-2">
                <span className="text-xs font-medium opacity-60">{t("canvas.sidePanel.elements")}</span>
                {filtered.length ? (
                    <span className="text-xs tabular-nums opacity-40">{filtered.length}</span>
                ) : null}
                <button
                    type="button"
                    onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}
                    className="ml-auto flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-1 text-xs font-medium opacity-75 transition hover:opacity-100"
                    style={
                        selectMode
                            ? {
                                  backgroundColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.07)",
                                  color: isDark ? "#fafafa" : "#171717",
                                  opacity: 1,
                              }
                            : { color: theme.node.text }
                    }
                >
                    <ListChecks className="size-3.5" />
                    {selectMode ? t("common.cancel") : t("canvas.sidePanel.select")}
                </button>
                {selectMode ? null : (
                    <>
                        <Tooltip title="按编组层级展开">
                            <button
                                type="button"
                                onClick={() => setGroupTreeMode((v) => !v)}
                                className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-[6px] transition hover:opacity-100"
                                style={{
                                    backgroundColor: groupTreeMode ? (isDark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.06)") : "transparent",
                                    color: theme.node.text,
                                    opacity: groupTreeMode ? 1 : 0.55,
                                }}
                                aria-label="按编组层级展开"
                            >
                                <FolderTree className="size-3.5" />
                            </button>
                        </Tooltip>
                        <Select
                            size="small"
                            variant="borderless"
                            className="w-20"
                            value={typeFilter}
                            onChange={setTypeFilter}
                            options={NODE_FILTER_VALUES.map((value) => ({
                                value,
                                label: nodeFilterLabel(value, t),
                            }))}
                        />
                    </>
                )}
            </div>
            <div className="px-3 pb-2.5">
                <ToolbarSearchInput
                    size="sm"
                    placeholder={t("canvas.sidePanel.searchNodes")}
                    value={keyword}
                    onChange={setKeyword}
                />
            </div>
            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-3" onScroll={handleNodesScroll}>
                {filtered.length ? (
                    <div className="space-y-1">
                        {visibleNodes.map(({ node, depth, childCount }) => {
                            const Icon = NODE_TYPE_ICON[node.type] || FileText;
                            const isImage = node.type === CanvasNodeType.Image && node.metadata?.content;
                            const isChecked = checked.has(node.id);
                            const active = selectMode ? isChecked : selectedNodeIds.has(node.id);
                            const isGroup = node.type === CanvasNodeType.Group;
                            const isCollapsed = isGroup && Boolean(collapsedGroupIds[node.id]);
                            return (
                                <div
                                    key={node.id}
                                    className={cn(
                                        "group flex w-full items-center rounded-[8px] transition",
                                        active ? "" : "hover:bg-black/5 dark:hover:bg-white/5",
                                    )}
                                    style={{
                                        ...(active ? { background: theme.toolbar.activeBg } : {}),
                                        paddingLeft: depth ? 18 : 0,
                                        contentVisibility: "auto",
                                        containIntrinsicSize: "56px",
                                    }}
                                >
                                    {isGroup && groupTreeMode && childCount > 0 ? (
                                        <button
                                            type="button"
                                            onClick={() =>
                                                setCollapsedGroupIds((prev) => ({
                                                    ...prev,
                                                    [node.id]: !prev[node.id],
                                                }))
                                            }
                                            className="ml-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded opacity-60 transition hover:opacity-100"
                                            aria-label="折叠编组"
                                        >
                                            <ChevronRight className={`size-3.5 transition-transform ${isCollapsed ? "" : "rotate-90"}`} />
                                        </button>
                                    ) : null}
                                    <button
                                        type="button"
                                        onClick={() => (selectMode ? toggleChecked(node.id) : onFocusNode(node.id))}
                                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 px-2 py-2 text-left"
                                        title={selectMode ? undefined : t("canvas.sidePanel.focusNode")}
                                    >
                                        {selectMode ? <CheckMark checked={isChecked} isDark={isDark} /> : null}
                                        <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-[6px]">
                                            {isImage ? (
                                                <img
                                                    src={thumbnailUrl(
                                                        node.metadata!.content,
                                                        node.metadata?.storageKey,
                                                        node.metadata?.localOnly,
                                                    )}
                                                    alt={node.title}
                                                    loading="lazy"
                                                    decoding="async"
                                                    className="size-full object-cover"
                                                />
                                            ) : (
                                                <Icon className="size-4 opacity-60" />
                                            )}
                                        </span>
                                        <span className="min-w-0 flex-1 space-y-0.5">
                                            <span className="block truncate text-[13px] font-medium leading-snug">
                                                {node.title || getNodeDefinition(node.type)?.title || t("canvas.node.untitled")}
                                            </span>
                                            <span className="block truncate text-xs leading-snug opacity-50">
                                                {nodePreviewText(node)}
                                            </span>
                                        </span>
                                        {node.metadata?.status && node.metadata.status !== "idle" ? (
                                            <span
                                                className="size-1.5 shrink-0 rounded-full"
                                                style={{ background: STATUS_COLOR[node.metadata.status] || "transparent" }}
                                            />
                                        ) : null}
                                    </button>
                                    {selectMode || !isImage ? null : (
                                        <div className="flex shrink-0 flex-col items-center gap-0.5 pr-1.5">
                                            <button
                                                type="button"
                                                onClick={() => onPreviewNode(node.id)}
                                                className="grid size-7 cursor-pointer place-items-center rounded-[6px] opacity-55 transition hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
                                                aria-label={t("canvas.sidePanel.preview")}
                                                title={t("canvas.sidePanel.preview")}
                                            >
                                                <Eye className="size-3.5" />
                                            </button>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="pt-16 text-center text-sm opacity-40">{t("canvas.sidePanel.noNodes")}</div>
                )}
            </div>
            {selectMode ? (
                <div
                    className="flex items-center gap-2 border-t px-3 py-2.5"
                    style={{ borderColor: theme.toolbar.border }}
                >
                    <button
                        type="button"
                        onClick={toggleAll}
                        className="cursor-pointer rounded-[6px] px-2 py-1 text-xs font-medium opacity-70 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                    >
                        {allChecked ? t("canvas.sidePanel.clearAll") : t("workbench.selectAll")}
                    </button>
                    <span className="text-xs tabular-nums opacity-45">
                        {t("canvas.sidePanel.selected", { count: checked.size })}
                    </span>
                    {onShortFilmSelect && checkedImageIds.length >= 2 ? (
                        <button
                            type="button"
                            onClick={() => onShortFilmSelect(checkedImageIds)}
                            className="ml-auto flex cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 py-1.5 text-xs font-semibold transition hover:opacity-85"
                            style={{
                                backgroundColor: isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.06)",
                                color: isDark ? "#fafafa" : "#171717",
                            }}
                        >
                            <Film className="size-3.5" />
                            {t("canvas.shortFilm.title")}
                        </button>
                    ) : null}
                    <button
                        type="button"
                        onClick={() => void handleExport()}
                        disabled={!checked.size || exporting}
                        className="ml-auto flex cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 py-1.5 text-xs font-semibold transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-40"
                        style={{
                            backgroundColor: isDark ? "#f5f5f5" : "#171717",
                            color: isDark ? "#171717" : "#fafafa",
                        }}
                    >
                        <Download className="size-3.5" />
                        {t("canvas.exportSelected")}
                    </button>
                </div>
            ) : null}
        </div>
    );
}

function CheckMark({ checked, isDark }: { checked: boolean; isDark: boolean }) {
    return (
        <span
            className="grid size-4 shrink-0 place-items-center rounded-[4px] border transition"
            style={
                checked
                    ? {
                          backgroundColor: isDark ? "#fafafa" : "#171717",
                          borderColor: isDark ? "#fafafa" : "#171717",
                          color: isDark ? "#171717" : "#ffffff",
                      }
                    : {
                          backgroundColor: "transparent",
                          borderColor: isDark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.22)",
                          color: "transparent",
                      }
            }
        >
            {checked ? <Check className="size-3" /> : null}
        </span>
    );
}

// ---------------------------------------------------------------------------
// Assets tab: collapsible groups, tonal chips, and click-to-insert.
// ---------------------------------------------------------------------------

const ASSET_GROUPS: { kind: AssetKind; icon: typeof Square }[] = [
    { kind: "image", icon: ImageIcon },
    { kind: "video", icon: Video },
    { kind: "text", icon: FileText },
];

const CanvasAssetsTab = memo(function CanvasAssetsTab({
    onInsert,
    theme,
    isDark,
}: {
    onInsert: (payload: InsertAssetPayload) => void;
    theme: CanvasTheme;
    isDark: boolean;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const assets = useAssetStore((state) => state.assets);
    const assetGroups = useAssetStore((state) => state.groups);
    const addAsset = useAssetStore((state) => state.addAsset);
    const removeAsset = useAssetStore((state) => state.removeAsset);
    const createGroup = useAssetStore((state) => state.createGroup);
    const renameGroup = useAssetStore((state) => state.renameGroup);
    const deleteGroup = useAssetStore((state) => state.deleteGroup);
    const [keyword, setKeyword] = useState("");
    const [tagFilter, setTagFilter] = useState<string>("all");
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
    const [uploading, setUploading] = useState(false);
    const [groupDialog, setGroupDialog] = useState<{ mode: "create" } | { mode: "rename"; id: string; name: string } | null>(null);
    const [groupNameInput, setGroupNameInput] = useState("");
    const [deletingGroup, setDeletingGroup] = useState<{ id: string; name: string } | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const confirmGroupDialog = () => {
        const name = groupNameInput.trim();
        if (!name) {
            message.warning(t("assets.groupNameRequired"));
            return;
        }
        if (groupDialog?.mode === "create") {
            createGroup(name);
            message.success(t("assets.groupCreated"));
        } else if (groupDialog?.mode === "rename") {
            renameGroup(groupDialog.id, name);
            message.success(t("assets.groupRenamed"));
        }
        setGroupDialog(null);
    };

    const confirmDeleteGroup = () => {
        if (!deletingGroup) return;
        deleteGroup(deletingGroup.id);
        message.success(t("assets.groupDeleted"));
        setDeletingGroup(null);
    };

    const openGroupRename = (section: { id: string; name: string }) => {
        setGroupNameInput(section.name);
        setGroupDialog({ mode: "rename", id: section.id, name: section.name });
    };

    const handleDownloadGroup = async (group: { id: string; name: string }) => {
        const items = assets.filter((asset) => asset.groupId === group.id);
        if (!items.length) {
            message.warning(t("assets.noneToExport"));
            return;
        }
        const hide = message.loading(t("assets.groupDownloading", { count: items.length }), 0);
        try {
            const { packed, failed } = await downloadAssetsZip(items, group.name);
            if (!packed) message.error(t("assets.noneToExport"));
            else if (failed) message.warning(t("assets.groupDownloadPartial", { count: packed, failed }));
            else message.success(t("assets.groupDownloaded", { count: packed }));
        } catch (error) {
            console.error(error);
            message.error(t("assets.noneToExport"));
        } finally {
            hide();
        }
    };

    const allTags = useMemo(() => Array.from(new Set(assets.flatMap((asset) => asset.tags || []))).slice(0, 16), [assets]);
    const groupIds = useMemo(() => new Set(assetGroups.map((group) => group.id)), [assetGroups]);

    const groupTotals = useMemo(() => {
        const totals = new Map<string, number>();
        assets.forEach((asset) => {
            if (asset.groupId) totals.set(asset.groupId, (totals.get(asset.groupId) || 0) + 1);
        });
        return totals;
    }, [assets]);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return assets.filter(
            (asset) =>
                (tagFilter === "all" || (asset.tags || []).includes(tagFilter)) &&
                (!query || [asset.title, ...(asset.tags || [])].join(" ").toLowerCase().includes(query)),
        );
    }, [assets, keyword, tagFilter]);

    const groupSections = useMemo(
        () => assetGroups.map((group) => ({ id: group.id, name: group.name, items: filtered.filter((asset) => asset.groupId === group.id) })),
        [assetGroups, filtered],
    );

    const ungrouped = useMemo(
        () => filtered.filter((asset) => !asset.groupId || !groupIds.has(asset.groupId)),
        [filtered, groupIds],
    );
    const kindSections = useMemo(
        () =>
            ASSET_GROUPS.map((group) => ({ ...group, items: ungrouped.filter((asset) => asset.kind === group.kind) })).filter(
                (group) => group.items.length > 0,
            ),
        [ungrouped],
    );

    const handleFiles = async (fileList: FileList | null) => {
        const files = Array.from(fileList || []);
        if (!files.length) return;
        setUploading(true);
        const hide = message.loading(t("canvas.sidePanel.addingAssets"), 0);
        let added = 0;
        let failed = 0;
        await mapWithConcurrency(files, UPLOAD_CONCURRENCY, async (file) => {
            try {
                if (file.type.startsWith("image/")) {
                    const image = await uploadImage(file);
                    addAsset({
                        kind: "image",
                        title: file.name || t("assets.kinds.image"),
                        coverUrl: image.url,
                        tags: [],
                        data: {
                            dataUrl: image.url,
                            storageKey: image.storageKey,
                            width: image.width,
                            height: image.height,
                            bytes: image.bytes,
                            mimeType: image.mimeType,
                        },
                    });
                    added += 1;
                } else if (file.type.startsWith("video/")) {
                    const media = await uploadMediaFile(file, "video");
                    addAsset({
                        kind: "video",
                        title: file.name || t("assets.kinds.video"),
                        coverUrl: "",
                        tags: [],
                        data: {
                            url: media.url,
                            storageKey: media.storageKey,
                            width: media.width || 0,
                            height: media.height || 0,
                            bytes: media.bytes,
                            mimeType: media.mimeType,
                        },
                    });
                    added += 1;
                }
            } catch (error) {
                console.error(error);
                failed += 1;
            }
        });
        try {
            if (added) message.success(t("canvas.sidePanel.addedAssets", { count: added }));
            else if (!failed) message.warning(t("canvas.sidePanel.mediaOnly"));
            if (failed) message.error(t("canvas.sidePanel.addFailed"));
        } finally {
            hide();
            setUploading(false);
            if (fileInputRef.current) fileInputRef.current.value = "";
        }
    };

    const actionIconBtnStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.055)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.09)" : "1px solid rgba(0, 0, 0, 0.08)",
        color: isDark ? "#d4d4d4" : "#525252",
    } as const;

    const chipStyle = (active: boolean) => ({
        backgroundColor: active
            ? isDark
                ? "rgba(255, 255, 255, 0.13)"
                : "rgba(23, 23, 23, 0.085)"
            : isDark
              ? "rgba(255, 255, 255, 0.035)"
              : "rgba(0, 0, 0, 0.025)",
        border: active
            ? isDark
                ? "1px solid rgba(255, 255, 255, 0.26)"
                : "1px solid rgba(23, 23, 23, 0.22)"
            : isDark
              ? "1px solid rgba(255, 255, 255, 0.08)"
              : "1px solid rgba(0, 0, 0, 0.07)",
        color: active ? (isDark ? "#fafafa" : "#171717") : isDark ? "#a3a3a3" : "#525252",
        fontWeight: active ? 600 : 500,
    });

    return (
        <div className="flex h-full flex-col">
            <div className="flex items-center gap-1.5 px-3 pb-2">
                <ToolbarSearchInput
                    size="sm"
                    placeholder={t("canvas.sidePanel.searchAssets")}
                    value={keyword}
                    onChange={setKeyword}
                    className="min-w-0 flex-1"
                />
                <Tooltip title={t("assets.newGroup")}>
                    <button
                        type="button"
                        aria-label={t("assets.newGroup")}
                        onClick={() => {
                            setGroupNameInput("");
                            setGroupDialog({ mode: "create" });
                        }}
                        className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-[7px] transition hover:opacity-85"
                        style={actionIconBtnStyle}
                    >
                        <FolderPlus className="size-3.5" />
                    </button>
                </Tooltip>
                <Tooltip title={t("canvas.sidePanel.add")}>
                    <button
                        type="button"
                        disabled={uploading}
                        aria-label={t("canvas.sidePanel.add")}
                        onClick={() => fileInputRef.current?.click()}
                        className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-[7px] transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-50"
                        style={actionIconBtnStyle}
                    >
                        <Plus className="size-3.5" />
                    </button>
                </Tooltip>
                <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*,video/*"
                    multiple
                    className="hidden"
                    onChange={(e) => void handleFiles(e.target.files)}
                />
            </div>

            {allTags.length ? (
                <div className="flex flex-wrap items-center gap-1 px-3 pb-2">
                    <button
                        type="button"
                        onClick={() => setTagFilter("all")}
                        className="h-6 shrink-0 cursor-pointer rounded-[6px] px-2 text-[11px] transition"
                        style={chipStyle(tagFilter === "all")}
                    >
                        {t("common.all")}
                    </button>
                    {allTags.map((tag) => (
                        <button
                            key={tag}
                            type="button"
                            onClick={() => setTagFilter((prev) => (prev === tag ? "all" : tag))}
                            className="h-6 shrink-0 cursor-pointer rounded-[6px] px-2 text-[11px] transition"
                            style={chipStyle(tagFilter === tag)}
                        >
                            {tag}
                        </button>
                    ))}
                </div>
            ) : null}

            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {groupSections.length || kindSections.length ? (
                    <div className="space-y-1">
                        {groupSections.map((section) => {
                            const collapseKey = `group:${section.id}`;
                            const isCollapsed = collapsed[collapseKey];
                            return (
                                <div key={collapseKey} className="group/section relative">
                                    <button
                                        type="button"
                                        onClick={() => setCollapsed((prev) => ({ ...prev, [collapseKey]: !prev[collapseKey] }))}
                                        className="flex w-full cursor-pointer items-center gap-1.5 rounded-[7px] px-1.5 py-1.5 text-left text-xs font-semibold opacity-75 transition hover:opacity-100"
                                    >
                                        <ChevronRight className={cn("size-3.5 transition-transform", !isCollapsed && "rotate-90")} />
                                        <Folder className="size-3.5" />
                                        <span className="min-w-0 flex-1 truncate text-left">{section.name}</span>
                                        <span className="tabular-nums opacity-50 transition group-hover/section:opacity-0">
                                            {section.items.length}
                                        </span>
                                    </button>
                                    <div className="absolute right-1.5 top-1.5 opacity-0 transition focus-within:opacity-100 group-hover/section:opacity-100">
                                        <Dropdown
                                            trigger={["click"]}
                                            menu={{
                                                items: [
                                                    {
                                                        key: "download",
                                                        label: t("assets.downloadGroup"),
                                                        disabled: !(groupTotals.get(section.id) || 0),
                                                        onClick: () => void handleDownloadGroup(section),
                                                    },
                                                    { key: "rename", label: t("assets.renameGroup"), onClick: () => openGroupRename(section) },
                                                    { type: "divider" },
                                                    {
                                                        key: "delete",
                                                        label: t("common.delete"),
                                                        danger: true,
                                                        onClick: () => setDeletingGroup(section),
                                                    },
                                                ],
                                            }}
                                        >
                                            <button
                                                type="button"
                                                aria-label={t("assets.groupMenu")}
                                                className="grid size-5 cursor-pointer place-items-center rounded-[5px] transition"
                                                style={{
                                                    backgroundColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)",
                                                    color: isDark ? "#e5e5e5" : "#404040",
                                                }}
                                            >
                                                <MoreHorizontal className="size-3.5" />
                                            </button>
                                        </Dropdown>
                                    </div>
                                    {isCollapsed ? null : (
                                        <div className="grid grid-cols-2 gap-2 px-1 pb-2 pt-1">
                                            {section.items.map((asset) => (
                                                <AssetCard
                                                    key={asset.id}
                                                    asset={asset}
                                                    isDark={isDark}
                                                    theme={theme}
                                                    onInsert={() => void buildInsertPayload(asset).then(onInsert)}
                                                    onRemove={() => (removeAsset(asset.id), message.success(t("canvas.sidePanel.assetRemoved")))}
                                                />
                                            ))}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                        {kindSections.map((group) => {
                            const isCollapsed = collapsed[group.kind];
                            return (
                                <div key={group.kind}>
                                    <button
                                        type="button"
                                        onClick={() => setCollapsed((prev) => ({ ...prev, [group.kind]: !prev[group.kind] }))}
                                        className="flex w-full cursor-pointer items-center gap-1.5 rounded-[7px] px-1.5 py-1.5 text-left text-xs font-semibold opacity-75 transition hover:opacity-100"
                                    >
                                        <ChevronRight className={cn("size-3.5 transition-transform", !isCollapsed && "rotate-90")} />
                                        <group.icon className="size-3.5" />
                                        <span>{t(`assets.kinds.${group.kind}`)}</span>
                                        <span className="tabular-nums opacity-50">{group.items.length}</span>
                                    </button>
                                    {isCollapsed ? null : (
                                        <div className="grid grid-cols-2 gap-2 px-1 pb-2 pt-1">
                                            {group.items.map((asset) => (
                                                <AssetCard
                                                    key={asset.id}
                                                    asset={asset}
                                                    isDark={isDark}
                                                    theme={theme}
                                                    onInsert={() => void buildInsertPayload(asset).then(onInsert)}
                                                    onRemove={() => (removeAsset(asset.id), message.success(t("canvas.sidePanel.assetRemoved")))}
                                                />
                                            ))}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("canvas.sidePanel.noAssets")} className="pt-16" />
                )}
            </div>
            <Modal
                title={groupDialog?.mode === "rename" ? t("assets.renameGroup") : t("assets.newGroup")}
                open={Boolean(groupDialog)}
                width={380}
                centered
                onCancel={() => setGroupDialog(null)}
                onOk={confirmGroupDialog}
                okText={t("common.save")}
                cancelText={t("common.cancel")}
                destroyOnHidden
            >
                <Input
                    autoFocus
                    value={groupNameInput}
                    maxLength={30}
                    placeholder={t("assets.groupNamePlaceholder")}
                    onChange={(event) => setGroupNameInput(event.target.value)}
                    onPressEnter={confirmGroupDialog}
                />
            </Modal>
            <Modal
                title={t("assets.deleteGroup")}
                open={Boolean(deletingGroup)}
                width={380}
                centered
                onCancel={() => setDeletingGroup(null)}
                onOk={confirmDeleteGroup}
                okText={t("common.delete")}
                okButtonProps={{ danger: true }}
                cancelText={t("common.cancel")}
            >
                {t("assets.deleteGroupConfirm", { name: deletingGroup?.name })}
            </Modal>
        </div>
    );
});

function AssetCard({
    asset,
    isDark,
    theme,
    onInsert,
    onRemove,
}: {
    asset: Asset;
    isDark: boolean;
    theme: CanvasTheme;
    onInsert: () => void;
    onRemove: () => void;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const groups = useAssetStore((state) => state.groups);
    const moveAssetsToGroup = useAssetStore((state) => state.moveAssetsToGroup);
    const moveMenu: MenuProps["items"] = [
        ...groups.map((group) => ({
            key: group.id,
            label: (
                <span className="flex min-w-[92px] items-center justify-between gap-4">
                    <span>{group.name}</span>
                    {asset.groupId === group.id ? <Check className="size-3.5 shrink-0" /> : null}
                </span>
            ),
        })),
        ...(groups.length ? [{ type: "divider" as const }] : []),
        { key: "ungrouped", label: t("assets.moveOut") },
    ];
    return (
        <div
            className="group relative aspect-square overflow-hidden rounded-[10px] border transition duration-200 hover:-translate-y-0.5 hover:shadow-md"
            style={{
                borderColor: isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.08)",
                background: isDark ? "#18191e" : theme.node.panel,
            }}
        >
            <AssetCover asset={asset} isDark={isDark} />
            <div className="absolute inset-0 flex items-center justify-center gap-1.5 bg-black/0 opacity-0 transition duration-200 group-hover:bg-black/35 group-hover:opacity-100">
                <Tooltip title={t("canvas.assetPicker.insert")} color="rgba(20,20,20,0.95)">
                    <button
                        type="button"
                        onClick={onInsert}
                        className="grid size-7 cursor-pointer place-items-center rounded-[7px] border shadow-sm backdrop-blur-md transition hover:scale-105"
                        style={{ backgroundColor: "rgba(18,18,20,0.76)", borderColor: "rgba(255,255,255,0.16)", color: "#f5f5f5" }}
                        aria-label={t("canvas.sidePanel.inserted")}
                    >
                        <Plus className="size-3.5" />
                    </button>
                </Tooltip>
                {groups.length ? (
                    <Dropdown
                        trigger={["click"]}
                        menu={{
                            items: moveMenu,
                            onClick: ({ key }) => {
                                const groupId = key === "ungrouped" ? null : key;
                                const moved = moveAssetsToGroup([asset.id], groupId);
                                const group = groups.find((item) => item.id === key);
                                message.success(
                                    group ? t("assets.movedToGroup", { count: moved, name: group.name }) : t("assets.movedOut", { count: moved }),
                                );
                            },
                        }}
                    >
                        <Tooltip title={t("assets.moveToGroup")} color="rgba(20,20,20,0.95)">
                            <button
                                type="button"
                                className="grid size-7 cursor-pointer place-items-center rounded-[7px] border shadow-sm backdrop-blur-md transition hover:scale-105"
                                style={{ backgroundColor: "rgba(18,18,20,0.76)", borderColor: "rgba(255,255,255,0.16)", color: "#f5f5f5" }}
                                aria-label={t("assets.moveToGroup")}
                            >
                                <FolderInput className="size-3.5" />
                            </button>
                        </Tooltip>
                    </Dropdown>
                ) : null}
                <Popconfirm
                    title={t("canvas.sidePanel.removeAssetTitle")}
                    okText={t("canvas.sidePanel.remove")}
                    cancelText={t("common.cancel")}
                    okButtonProps={{ danger: true }}
                    onConfirm={onRemove}
                >
                    <Tooltip title={t("canvas.sidePanel.removeAsset")} color="rgba(20,20,20,0.95)">
                        <button
                            type="button"
                            className="grid size-7 cursor-pointer place-items-center rounded-[7px] border shadow-sm backdrop-blur-md transition hover:scale-105"
                            style={{ backgroundColor: "rgba(18,18,20,0.76)", borderColor: "rgba(255,255,255,0.16)", color: "#f87171" }}
                            aria-label={t("canvas.sidePanel.removeAsset")}
                        >
                            <Trash2 className="size-3.5" />
                        </button>
                    </Tooltip>
                </Popconfirm>
            </div>
        </div>
    );
}

function AssetCover({ asset, isDark }: { asset: Asset; isDark: boolean }) {
    const coverImageUrl = resolveAssetDisplayImageUrl(asset);
    if (coverImageUrl) {
        return (
            <img
                src={thumbnailUrl(coverImageUrl, asset.kind === "image" ? asset.data.storageKey : undefined)}
                alt=""
                loading="lazy"
                decoding="async"
                className="size-full object-cover transition duration-300 group-hover:scale-[1.04]"
            />
        );
    }
    if (asset.kind === "text") {
        return (
            <div className="flex size-full flex-col overflow-hidden p-2.5">
                <div
                    className="line-clamp-1 text-[11.5px] font-semibold leading-snug"
                    style={{ color: isDark ? "#f5f5f5" : "#171717" }}
                >
                    {asset.title}
                </div>
                <div
                    className="mt-1 line-clamp-4 whitespace-pre-wrap break-words text-[11px] leading-snug"
                    style={{ color: isDark ? "#a3a3a3" : "#666666" }}
                >
                    {asset.data.content}
                </div>
            </div>
        );
    }
    if (asset.kind === "video") {
        const videoUrl = resolveAssetDisplayVideoUrl(asset);
        if (videoUrl) {
            return (
                <video
                    src={`${videoUrl}#t=0.1`}
                    muted
                    playsInline
                    preload="metadata"
                    className="size-full bg-neutral-950 object-cover transition duration-300 group-hover:scale-[1.04]"
                />
            );
        }
        return (
            <div className="grid size-full place-items-center bg-neutral-950 text-neutral-500">
                <Video className="size-5" />
            </div>
        );
    }
    return (
        <div className="grid size-full place-items-center opacity-40">
            <ImageIcon className="size-5" />
        </div>
    );
}

// ---------------------------------------------------------------------------
// Prompt library tab: unified 8-category SlidingTabs + immediate 2-col visual cards.
// ---------------------------------------------------------------------------

const CanvasPromptsTab = memo(function CanvasPromptsTab({
    onInsert,
    theme,
    isDark,
    panelWidth,
}: {
    onInsert: (payload: InsertAssetPayload) => void;
    theme: CanvasTheme;
    isDark: boolean;
    panelWidth: number;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [keyword, setKeyword] = useState("");
    const [selectedCategory, setSelectedCategory] = useState<PromptCategoryKey | typeof ALL_PROMPTS_OPTION>(
        ALL_PROMPTS_OPTION,
    );
    const [visibleCount, setVisibleCount] = useState(PROMPT_BATCH_SIZE);
    const [detail, setDetail] = useState<Prompt | null>(null);
    const [hideSensitive, setHideSensitive] = useState(() => localStorage.getItem(PROMPTS_HIDE_SENSITIVE_KEY) !== "0");

    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === PROMPTS_HIDE_SENSITIVE_KEY) setHideSensitive(event.newValue !== "0");
        };
        const onLocalChange = (event: Event) => {
            setHideSensitive((event as CustomEvent<string>).detail !== "0");
        };
        window.addEventListener("storage", onStorage);
        window.addEventListener(PROMPTS_HIDE_SENSITIVE_EVENT, onLocalChange);
        return () => {
            window.removeEventListener("storage", onStorage);
            window.removeEventListener(PROMPTS_HIDE_SENSITIVE_EVENT, onLocalChange);
        };
    }, []);

    const query = useQuery({
        queryKey: ["side-panel-all-prompts"],
        queryFn: getAllPrompts,
        staleTime: 1000 * 60 * 60,
    });

    const safePrompts = useMemo(() => {
        const all = query.data || [];
        if (!hideSensitive) return all;
        return all.filter(
            (item) => !isSensitivePromptText([item.title, item.description || "", (item.tags || []).join(" ")]),
        );
    }, [query.data, hideSensitive]);

    const categoryCounts = useMemo(() => {
        const counts = new Map<PromptCategoryKey, number>();
        for (const item of safePrompts) {
            const cat = derivePromptCategory(item);
            counts.set(cat, (counts.get(cat) || 0) + 1);
        }
        return counts;
    }, [safePrompts]);

    const categoryTabItems = useMemo<SlidingTabItem<PromptCategoryKey | typeof ALL_PROMPTS_OPTION>[]>(() => {
        const loaded = categoryCounts.size > 0;
        const cats = PROMPT_CATEGORY_DISPLAY_ORDER.filter((key) => !loaded || (categoryCounts.get(key) || 0) > 0).map(
            (key) => ({
                key,
                label: t(`prompts.cats.${key}`),
            }),
        );
        return [{ key: ALL_PROMPTS_OPTION, label: t("common.all") }, ...cats];
    }, [categoryCounts, t]);

    // 根据侧栏实际拖拽宽度决定直接露出几个分类，其余进「更多 ▾」下拉，绝不横向滚动裁切
    const maxVisibleCategories = panelWidth < 290 ? 2 : panelWidth < 360 ? 3 : panelWidth < 430 ? 4 : 5;

    const filtered = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        return safePrompts.filter((item) => {
            if (selectedCategory !== ALL_PROMPTS_OPTION && derivePromptCategory(item) !== selectedCategory) {
                return false;
            }
            if (!q) return true;
            const localizedTags = (item.tags || []).map((tag) => TAG_ZH_MAP[tag.toLowerCase()] || "");
            return [item.title, item.prompt, item.description, ...item.tags, ...localizedTags]
                .join(" ")
                .toLowerCase()
                .includes(q);
        });
    }, [safePrompts, selectedCategory, keyword]);

    useEffect(() => {
        setVisibleCount(PROMPT_BATCH_SIZE);
    }, [selectedCategory, keyword]);

    const visibleItems = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);

    const handleScroll = (event: UIEvent<HTMLDivElement>) => {
        const target = event.currentTarget;
        if (visibleCount < filtered.length && target.scrollTop + target.clientHeight >= target.scrollHeight - 160) {
            setVisibleCount((prev) => Math.min(filtered.length, prev + PROMPT_BATCH_SIZE));
        }
    };

    const copyPrompt = async (prompt: string) => {
        try {
            await navigator.clipboard.writeText(prompt);
            message.success(t("canvas.sidePanel.promptCopied"));
        } catch {
            message.error(t("canvas.sidePanel.copyFailed"));
        }
    };

    const insertPrompt = (item: Prompt) => {
        onInsert({ kind: "text", content: item.prompt, title: item.title });
    };

    return (
        <div className="flex h-full flex-col">
            <div className="space-y-2 px-3 pb-2.5">
                <ToolbarSearchInput
                    size="sm"
                    placeholder={t("canvas.sidePanel.searchPrompts")}
                    value={keyword}
                    onChange={setKeyword}
                />
                <OverflowCategoryBar
                    size="sm"
                    items={categoryTabItems}
                    value={selectedCategory}
                    onChange={setSelectedCategory}
                    maxVisible={maxVisibleCategories}
                />
            </div>

            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-2.5 pb-3" onScroll={handleScroll}>
                {query.isLoading ? (
                    <div className="flex justify-center py-12">
                        <Spin size="small" />
                    </div>
                ) : query.isError ? (
                    <button
                        type="button"
                        onClick={() => void query.refetch()}
                        className="block w-full cursor-pointer py-8 text-center text-xs text-red-500 opacity-80 transition hover:opacity-100"
                    >
                        {t("canvas.sidePanel.loadFailedRetry")}
                    </button>
                ) : visibleItems.length ? (
                    <div className="grid grid-cols-2 gap-2">
                        {visibleItems.map((item) => (
                            <PromptRow
                                key={`${item.sourceId}:${item.id}`}
                                item={item}
                                theme={theme}
                                isDark={isDark}
                                onInsert={() => insertPrompt(item)}
                                onView={() => setDetail(item)}
                            />
                        ))}
                    </div>
                ) : (
                    <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                            keyword.trim() ? t("canvas.sidePanel.noMatchingPrompts") : t("canvas.sidePanel.noPrompts")
                        }
                        className="pt-12"
                    />
                )}
            </div>
            <PromptDetailDialog
                prompt={detail}
                onClose={() => setDetail(null)}
                onCopy={(prompt) => void copyPrompt(prompt)}
            />
        </div>
    );
});

function PromptRow({
    item,
    theme,
    isDark,
    onInsert,
    onView,
}: {
    item: Prompt;
    theme: CanvasTheme;
    isDark: boolean;
    onInsert: () => void;
    onView: () => void;
}) {
    const { t } = useTranslation();
    const viewLabel = t("canvas.sidePanel.viewDetails");
    const insertLabel = t("canvas.sidePanel.inserted");
    const [coverBroken, setCoverBroken] = useState(false);

    useEffect(() => {
        setCoverBroken(false);
    }, [item.coverUrl]);

    if (item.coverUrl && coverBroken) return null;

    return (
        <div
            className="min-w-0 overflow-hidden rounded-[10px] border transition"
            style={{
                backgroundColor: isDark ? "#18191e" : "#ffffff",
                borderColor: isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.08)",
            }}
        >
            <div className="group relative aspect-[16/10] overflow-hidden">
                {item.coverUrl ? (
                    <img
                        src={item.coverUrl}
                        alt=""
                        className="size-full object-cover transition duration-300 group-hover:scale-[1.03]"
                        loading="lazy"
                        decoding="async"
                        onError={() => setCoverBroken(true)}
                    />
                ) : (
                    <span
                        className="grid size-full place-items-center"
                        style={{ backgroundColor: isDark ? "#202229" : "#f5f5f5" }}
                    >
                        <FileText className="size-4" style={{ color: theme.node.placeholder }} />
                    </span>
                )}
                <button type="button" onClick={onView} className="absolute inset-0 cursor-pointer" aria-label={viewLabel} />
                <div className="absolute right-1.5 top-1.5 z-10 flex gap-1 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100">
                    <Tooltip title={viewLabel} color="rgba(20,20,20,0.95)">
                        <button
                            type="button"
                            onClick={onView}
                            className="grid size-6 cursor-pointer place-items-center rounded-[6px] border shadow-xs backdrop-blur-md transition hover:scale-105"
                            style={{ backgroundColor: "rgba(18,18,20,0.76)", borderColor: "rgba(255,255,255,0.16)", color: "#f5f5f5" }}
                            aria-label={viewLabel}
                        >
                            <Eye className="size-3.5" />
                        </button>
                    </Tooltip>
                    <Tooltip title={insertLabel} color="rgba(20,20,20,0.95)">
                        <button
                            type="button"
                            onClick={onInsert}
                            className="grid size-6 cursor-pointer place-items-center rounded-[6px] border shadow-xs backdrop-blur-md transition hover:scale-105"
                            style={{ backgroundColor: "rgba(18,18,20,0.76)", borderColor: "rgba(255,255,255,0.16)", color: "#f5f5f5" }}
                            aria-label={insertLabel}
                        >
                            <Plus className="size-3.5" />
                        </button>
                    </Tooltip>
                </div>
            </div>
            <button
                type="button"
                onClick={onView}
                className="block w-full cursor-pointer px-2 py-1.5 text-left text-xs"
                style={{ color: isDark ? "#e5e5e5" : "#262626" }}
                title={item.title}
            >
                <span className="block truncate">{item.title}</span>
            </button>
        </div>
    );
}
