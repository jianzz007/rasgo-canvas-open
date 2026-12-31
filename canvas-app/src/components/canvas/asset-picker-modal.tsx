import {
    Check,
    ChevronDown,
    ChevronRight,
    FileText,
    Film,
    Folder,
    Image as ImageIcon,
    LayoutGrid,
    Plus,
    Rows3,
    Square,
    Video,
    X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Empty, Modal, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { SlidingTabs, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { cn } from "@/lib/utils";
import { resolveAssetDisplayImageUrl, resolveAssetDisplayVideoUrl } from "@/lib/workbench-handoff";
import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";
import { assetGroupKey, useAssetStore, type Asset, type AssetKind } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";

import type { CanvasCharacterProfile } from "@/types/canvas";

export type InsertAssetPayload =
    | { kind: "text"; content: string; title: string }
    | { kind: "image"; dataUrl: string; title: string; storageKey?: string }
    | { kind: "video"; url: string; title: string; storageKey?: string; width?: number; height?: number }
    | { kind: "character"; profile: CanvasCharacterProfile; title: string; dataUrl?: string; storageKey?: string };

/**
 * 把资产转成「插入用」payload —— **唯一的构造入口**（画布侧栏、画布弹窗、工作台弹窗都用它）。
 */
export async function buildInsertPayload(asset: Asset): Promise<InsertAssetPayload> {
    const rawProfile = asset.metadata?.characterProfile as CanvasCharacterProfile | undefined;
    if (rawProfile && typeof rawProfile === "object" && rawProfile.name) {
        const primaryUrl = rawProfile.images?.[0]?.url || (asset.kind === "image" ? asset.data.dataUrl : "");
        return {
            kind: "character",
            profile: rawProfile,
            title: asset.title || rawProfile.name,
            dataUrl: primaryUrl,
            storageKey: rawProfile.images?.[0]?.storageKey,
        };
    }
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title };
    if (asset.kind === "video") {
        const url = asset.data.url || (asset.data.storageKey ? await resolveMediaUrl(asset.data.storageKey, "") : "");
        return {
            kind: "video",
            url,
            storageKey: asset.data.storageKey,
            title: asset.title,
            width: asset.data.width,
            height: asset.data.height,
        };
    }
    const dataUrl =
        asset.data.dataUrl || (asset.data.storageKey ? await resolveImageUrl(asset.data.storageKey, "") : "");
    return { kind: "image", dataUrl, storageKey: asset.data.storageKey, title: asset.title };
}

type Props = {
    open: boolean;
    defaultTab?: string;
    onInsert: (payload: InsertAssetPayload) => void;
    onClose: () => void;
};

type AssetsViewMode = "flat" | "grouped";
const VIEW_MODE_STORAGE_KEY = "rasgo:assets-view-mode";
const CARD_TOOLTIP_COLOR = "rgba(20,20,20,0.95)";
const kindOptions = ["all", "image", "video", "text", "character"] as const;
type PickerKindFilter = (typeof kindOptions)[number];

export function AssetPickerModal({ open, onInsert, onClose }: Props) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const assets = useAssetStore((state) => state.assets);
    const totalCount = useMemo(
        () => assets.filter((a) => a.kind === "text" || a.kind === "image" || a.kind === "video").length,
        [assets],
    );

    return (
        <Modal
            title={
                <div className="flex items-center gap-2">
                    <span className="text-[16px] font-semibold leading-none tracking-tight">
                        {t("canvas.assetPicker.title")}
                    </span>
                    <span
                        className="inline-flex h-5 translate-y-[0.5px] items-center justify-center rounded-[6px] px-1.5 text-[11px] font-medium leading-none tabular-nums"
                        style={{
                            backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.055)",
                            color: isDark ? "#d4d4d4" : "#525252",
                        }}
                    >
                        {totalCount}
                    </span>
                </div>
            }
            open={open}
            onCancel={onClose}
            footer={null}
            width={900}
            centered
            destroyOnHidden
            styles={{ body: { paddingTop: 6 } }}
        >
            <MyAssetsTab open={open} onInsert={onInsert} />
        </Modal>
    );
}

function PickerCard({
    asset,
    groupName,
    isDark,
    selected,
    selectionMode,
    onToggleSelect,
    onClick,
}: {
    asset: Asset;
    groupName?: string;
    isDark: boolean;
    selected: boolean;
    selectionMode: boolean;
    onToggleSelect: (shiftKey: boolean) => void;
    onClick: (shiftKey: boolean) => void;
}) {
    const { t } = useTranslation();
    const videoRef = useRef<HTMLVideoElement>(null);
    const coverImageUrl = resolveAssetDisplayImageUrl(asset);
    const videoUrl = asset.kind === "video" ? resolveAssetDisplayVideoUrl(asset) : "";
    const isMediaSurface = Boolean(coverImageUrl) || asset.kind === "video";

    const handleMouseEnter = () => {
        if (asset.kind === "video" && !coverImageUrl && videoRef.current) {
            void videoRef.current.play().catch(() => {});
        }
    };

    const handleMouseLeave = () => {
        if (asset.kind === "video" && !coverImageUrl && videoRef.current) {
            videoRef.current.pause();
            try {
                videoRef.current.currentTime = 0.1;
            } catch {
                // ignore
            }
        }
    };

    const checkboxStyle = selected
        ? isDark
            ? {
                  backgroundColor: "#fafafa",
                  borderColor: "#fafafa",
                  color: "#171717",
              }
            : {
                  backgroundColor: "#171717",
                  borderColor: isMediaSurface ? "rgba(255, 255, 255, 0.28)" : "#171717",
                  color: "#ffffff",
              }
        : isMediaSurface
          ? {
                backgroundColor: "rgba(18, 18, 20, 0.62)",
                borderColor: "rgba(255, 255, 255, 0.26)",
                color: "rgba(255, 255, 255, 0.88)",
            }
          : {
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.05)",
                borderColor: isDark ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.20)",
                color: isDark ? "#d4d4d4" : "#525252",
            };

    return (
        <div
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onClick={(event) => onClick(event.shiftKey)}
            className="group relative aspect-square cursor-pointer select-none overflow-hidden rounded-[12px] transition-all duration-200"
            style={{
                border: selected
                    ? isDark
                        ? "2px solid #fafafa"
                        : "2px solid #171717"
                    : isDark
                      ? "1px solid rgba(255, 255, 255, 0.08)"
                      : "1px solid rgba(0, 0, 0, 0.07)",
                backgroundColor: isDark ? "#18191e" : "#ffffff",
            }}
        >
            {/* 左上角多选框（与菜单我的资产一致） */}
            <button
                type="button"
                aria-label={t("assets.toggleSelect")}
                onClick={(event) => {
                    event.stopPropagation();
                    onToggleSelect(event.shiftKey);
                }}
                className={cn(
                    "absolute left-2.5 top-2.5 z-20 grid size-6 cursor-pointer place-items-center rounded-md border shadow-[0_2px_6px_rgba(0,0,0,0.22)] backdrop-blur-md transition",
                    selected || selectionMode ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                )}
                style={checkboxStyle}
            >
                {selected ? <Check className="size-3.5" /> : <Square className="size-3" />}
            </button>

            {asset.kind === "video" ? (
                <span className="pointer-events-none absolute right-2.5 top-2.5 z-10 grid size-6 place-items-center rounded-full bg-black/50 text-white/90 backdrop-blur-sm">
                    <Film className="size-3" />
                </span>
            ) : asset.kind === "text" && coverImageUrl ? (
                <span className="pointer-events-none absolute right-2.5 top-2.5 z-10 grid size-6 place-items-center rounded-full bg-black/50 text-white/90 backdrop-blur-sm">
                    <FileText className="size-3" />
                </span>
            ) : null}

            {coverImageUrl ? (
                <img
                    src={thumbnailUrl(coverImageUrl, asset.kind === "image" ? asset.data.storageKey : undefined)}
                    alt={asset.title}
                    loading="lazy"
                    decoding="async"
                    className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                />
            ) : asset.kind === "video" && videoUrl ? (
                <video
                    ref={videoRef}
                    src={`${videoUrl}#t=0.1`}
                    muted
                    loop
                    playsInline
                    preload="metadata"
                    className="size-full bg-neutral-950 object-cover"
                />
            ) : asset.kind === "video" ? (
                <div className="grid size-full place-items-center bg-neutral-950 text-neutral-500">
                    <Video className="size-8" />
                </div>
            ) : asset.kind === "text" ? (
                <div
                    className="flex size-full flex-col justify-between p-3.5"
                    style={{ backgroundColor: isDark ? "#18191e" : "#ffffff" }}
                >
                    <div className="min-h-0 flex-1">
                        <div className="flex items-center gap-1.5">
                            <FileText
                                className={cn(
                                    "size-3.5 shrink-0 transition-opacity",
                                    selected || selectionMode ? "opacity-0" : "group-hover:opacity-0",
                                )}
                                style={{ color: isDark ? "#737373" : "#a3a3a3" }}
                            />
                            <h3
                                className="line-clamp-1 text-[13px] font-semibold"
                                style={{ color: isDark ? "#f5f5f5" : "#171717" }}
                            >
                                {asset.title}
                            </h3>
                        </div>
                        <p
                            className="mt-2 line-clamp-5 whitespace-pre-wrap text-xs leading-5"
                            style={{ color: isDark ? "#a3a3a3" : "#666666" }}
                        >
                            {asset.data.content || t("assets.noCover")}
                        </p>
                    </div>
                    {asset.tags?.length || groupName ? (
                        <div className="mt-2 flex items-center gap-1 overflow-hidden">
                            {groupName ? (
                                <span
                                    className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255, 255, 255, 0.08)" : "#f3f3f4",
                                        color: isDark ? "#d4d4d4" : "#525252",
                                    }}
                                >
                                    <Folder className="size-2.5" />
                                    {groupName}
                                </span>
                            ) : null}
                            {(asset.tags || []).slice(0, 2).map((tag) => (
                                <span
                                    key={tag}
                                    className="truncate rounded px-1.5 py-0.5 text-[10.5px]"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "#f5f5f5",
                                        color: isDark ? "#a3a3a3" : "#737373",
                                    }}
                                >
                                    {tag}
                                </span>
                            ))}
                        </div>
                    ) : null}
                </div>
            ) : (
                <div
                    className="grid size-full place-items-center"
                    style={{
                        backgroundColor: isDark ? "#18191e" : "#f5f5f5",
                        color: isDark ? "#525252" : "#a3a3a3",
                    }}
                >
                    <ImageIcon className="size-7" />
                </div>
            )}

            {/* 底部悬浮操作条（与菜单我的资产一致） */}
            <div
                className={cn(
                    "pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 p-2.5 opacity-0 transition-opacity duration-200 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
                    isMediaSurface ? "bg-gradient-to-t from-black/80 via-black/40 to-transparent pt-10" : "pt-6",
                )}
                style={
                    !isMediaSurface
                        ? {
                              background: isDark
                                  ? "linear-gradient(to top, rgba(28, 28, 31, 0.98) 45%, rgba(28, 28, 31, 0))"
                                  : "linear-gradient(to top, rgba(255, 255, 255, 0.98) 45%, rgba(255, 255, 255, 0))",
                          }
                        : undefined
                }
            >
                <div className="min-w-0 flex-1 pb-0.5">
                    {isMediaSurface ? (
                        <div className="flex items-center gap-1.5">
                            <span className="truncate text-[12px] font-medium text-white/95 drop-shadow-sm">
                                {asset.title}
                            </span>
                            {groupName ? (
                                <span className="shrink-0 rounded bg-white/20 px-1.5 py-0.5 text-[10px] text-white/90 backdrop-blur-xs">
                                    {groupName}
                                </span>
                            ) : null}
                        </div>
                    ) : null}
                </div>
                {!selectionMode ? (
                    <Tooltip title={t("canvas.assetPicker.insert")} color={CARD_TOOLTIP_COLOR}>
                        <button
                            type="button"
                            aria-label={t("canvas.assetPicker.insert")}
                            onClick={(event) => {
                                event.stopPropagation();
                                onClick(event.shiftKey);
                            }}
                            className="grid size-[26px] shrink-0 cursor-pointer place-items-center rounded-[7px] shadow-sm backdrop-blur-md transition hover:opacity-90"
                            style={{
                                backgroundColor: "rgba(18, 18, 20, 0.76)",
                                color: "#f5f5f5",
                                border: "1px solid rgba(255, 255, 255, 0.16)",
                            }}
                        >
                            <Plus className="size-3.5" />
                        </button>
                    </Tooltip>
                ) : null}
            </div>
        </div>
    );
}

function PickerSection({
    title,
    count,
    collapsed,
    onToggleCollapse,
    isDark,
    assets,
    renderCard,
}: {
    title?: string;
    count?: number;
    collapsed?: boolean;
    onToggleCollapse?: () => void;
    isDark: boolean;
    assets: Asset[];
    renderCard: (asset: Asset) => React.ReactNode;
}) {
    return (
        <div className="mb-5 last:mb-0">
            {title ? (
                <button
                    type="button"
                    onClick={onToggleCollapse}
                    className="mb-2.5 flex cursor-pointer items-center gap-1.5 bg-transparent p-0 text-xs font-medium transition hover:opacity-80"
                    style={{ color: isDark ? "#d4d4d4" : "#404040" }}
                >
                    {collapsed ? (
                        <ChevronRight className="size-3.5 opacity-60" />
                    ) : (
                        <ChevronDown className="size-3.5 opacity-60" />
                    )}
                    <Folder className="size-3.5 opacity-70" />
                    <span>{title}</span>
                    {count !== undefined ? (
                        <span className="tabular-nums opacity-50">{count}</span>
                    ) : null}
                </button>
            ) : null}
            {!collapsed ? (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                    {assets.map(renderCard)}
                </div>
            ) : null}
        </div>
    );
}

function MyAssetsTab({ open, onInsert }: { open: boolean; onInsert: (payload: InsertAssetPayload) => void }) {
    const { t } = useTranslation();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const assets = useAssetStore((state) => state.assets);
    const groups = useAssetStore((state) => state.groups);

    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<PickerKindFilter>("all");
    const [groupFilter, setGroupFilter] = useState("all");
    const [viewMode, setViewMode] = useState<AssetsViewMode>(() => {
        try {
            return localStorage.getItem(VIEW_MODE_STORAGE_KEY) === "grouped" ? "grouped" : "flat";
        } catch {
            return "flat";
        }
    });
    const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const lastSelectedIdRef = useRef<string | null>(null);
    const [inserting, setInserting] = useState(false);

    useEffect(() => {
        if (!open) {
            setSelectedIds(new Set());
            lastSelectedIdRef.current = null;
        }
    }, [open]);

    const toggleViewMode = () => {
        const next: AssetsViewMode = viewMode === "flat" ? "grouped" : "flat";
        setViewMode(next);
        try {
            localStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
        } catch {
            // ignore
        }
    };

    const validAssets = useMemo(
        () => assets.filter((a) => a.kind === "text" || a.kind === "image" || a.kind === "video"),
        [assets],
    );
    const groupIds = useMemo(() => new Set(groups.map((group) => group.id)), [groups]);
    const groupMap = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups]);

    const groupCounts = useMemo(() => {
        const counts: Record<string, number> = {};
        for (const asset of validAssets) {
            const key = assetGroupKey(asset, groupIds);
            counts[key] = (counts[key] || 0) + 1;
        }
        return counts;
    }, [validAssets, groupIds]);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return validAssets
            .filter((a) => {
                if (kindFilter === "all") return true;
                if (kindFilter === "character") return Boolean(a.metadata?.characterProfile);
                return a.kind === kindFilter;
            })
            .filter((a) => groupFilter === "all" || assetGroupKey(a, groupIds) === groupFilter)
            .filter(
                (a) =>
                    !query ||
                    [a.title, ...(a.tags || []), a.kind === "text" ? a.data.content : ""]
                        .join(" ")
                        .toLowerCase()
                        .includes(query),
            );
    }, [validAssets, keyword, kindFilter, groupFilter, groupIds]);

    const ungroupedAssets = useMemo(
        () => filtered.filter((a) => assetGroupKey(a, groupIds) === "ungrouped"),
        [filtered, groupIds],
    );
    const groupedSections = useMemo(
        () =>
            groups.map((group) => ({
                group,
                assets: filtered.filter((a) => assetGroupKey(a, groupIds) === group.id),
            })),
        [filtered, groups, groupIds],
    );

    const orderedVisibleAssets = useMemo(() => {
        if (groupFilter !== "all" || viewMode === "flat") return filtered;
        const list: Asset[] = [...ungroupedAssets];
        for (const section of groupedSections) {
            if (!collapsedSections[section.group.id]) list.push(...section.assets);
        }
        return list;
    }, [groupFilter, viewMode, filtered, ungroupedAssets, groupedSections, collapsedSections]);

    const orderedVisibleIds = useMemo(() => orderedVisibleAssets.map((a) => a.id), [orderedVisibleAssets]);

    const kindTabItems = useMemo<SlidingTabItem<PickerKindFilter>[]>(
        () =>
            kindOptions.map((option) => ({
                key: option,
                label:
                    option === "all"
                        ? t("common.all")
                        : option === "character"
                          ? "角色主体"
                          : t(`assets.kinds.${option}`),
            })),
        [t],
    );

    const toggleSelect = (id: string, shiftKey = false) => {
        if (shiftKey && lastSelectedIdRef.current) {
            const startIdx = orderedVisibleIds.indexOf(lastSelectedIdRef.current);
            const endIdx = orderedVisibleIds.indexOf(id);
            if (startIdx !== -1 && endIdx !== -1) {
                const [from, to] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
                const rangeIds = orderedVisibleIds.slice(from, to + 1);
                setSelectedIds((prev) => {
                    const next = new Set(prev);
                    rangeIds.forEach((itemId) => next.add(itemId));
                    return next;
                });
                lastSelectedIdRef.current = id;
                return;
            }
        }
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
        lastSelectedIdRef.current = id;
    };

    const handleInsertSingle = (asset: Asset, shiftKey: boolean) => {
        if (selectedIds.size > 0 || shiftKey) {
            toggleSelect(asset.id, shiftKey);
            return;
        }
        void buildInsertPayload(asset).then(onInsert);
    };

    const handleInsertSelected = async () => {
        const targets = orderedVisibleAssets.filter((a) => selectedIds.has(a.id));
        if (!targets.length || inserting) return;
        setInserting(true);
        try {
            for (const asset of targets) {
                const payload = await buildInsertPayload(asset);
                onInsert(payload);
            }
            setSelectedIds(new Set());
            lastSelectedIdRef.current = null;
        } finally {
            setInserting(false);
        }
    };

    const allVisibleSelected =
        orderedVisibleIds.length > 0 && orderedVisibleIds.every((id) => selectedIds.has(id));

    const toggleSelectAllVisible = () => {
        if (allVisibleSelected) {
            setSelectedIds(new Set());
            lastSelectedIdRef.current = null;
        } else {
            setSelectedIds(new Set(orderedVisibleIds));
        }
    };

    const chipStyle = (active: boolean) => ({
        backgroundColor: active
            ? isDark
                ? "rgba(255, 255, 255, 0.13)"
                : "rgba(23, 23, 23, 0.085)"
            : isDark
              ? "rgba(255, 255, 255, 0.035)"
              : "rgba(255, 255, 255, 0.75)",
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

    const iconSurfaceStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.055)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.09)" : "1px solid rgba(0, 0, 0, 0.08)",
        color: isDark ? "#d4d4d4" : "#525252",
    } as const;

    const renderCard = (asset: Asset) => (
        <PickerCard
            key={asset.id}
            asset={asset}
            groupName={viewMode === "flat" && groupFilter === "all" && asset.groupId ? groupMap.get(asset.groupId)?.name : undefined}
            isDark={isDark}
            selected={selectedIds.has(asset.id)}
            selectionMode={selectedIds.size > 0}
            onToggleSelect={(shiftKey) => toggleSelect(asset.id, shiftKey)}
            onClick={(shiftKey) => handleInsertSingle(asset, shiftKey)}
        />
    );

    return (
        <div
            className="relative flex h-[66dvh] min-h-0 flex-col gap-3"
            data-canvas-no-zoom
            onWheelCapture={(event) => event.stopPropagation()}
        >
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5">
                <SlidingTabs size="sm" items={kindTabItems} value={kindFilter} onChange={setKindFilter} />
                <div className="flex items-center gap-2">
                    <ToolbarSearchInput
                        size="sm"
                        value={keyword}
                        onChange={setKeyword}
                        placeholder={t("canvas.assetPicker.search")}
                        className="w-52 sm:w-60"
                    />
                    <Tooltip
                        title={
                            viewMode === "flat"
                                ? t("assets.switchGroupedView", { defaultValue: "按分组视图" })
                                : t("assets.switchFlatView", { defaultValue: "平铺视图" })
                        }
                        color={CARD_TOOLTIP_COLOR}
                    >
                        <button
                            type="button"
                            onClick={toggleViewMode}
                            aria-label={
                                viewMode === "flat"
                                    ? t("assets.switchGroupedView", { defaultValue: "按分组视图" })
                                    : t("assets.switchFlatView", { defaultValue: "平铺视图" })
                            }
                            className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-[7px] transition hover:opacity-85 active:scale-[0.97]"
                            style={iconSurfaceStyle}
                        >
                            {viewMode === "flat" ? (
                                <Rows3 className="size-3.5" />
                            ) : (
                                <LayoutGrid className="size-3.5" />
                            )}
                        </button>
                    </Tooltip>
                </div>
            </div>

            {groups.length > 0 ? (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 py-0.5">
                    <button
                        type="button"
                        onClick={() => setGroupFilter("all")}
                        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 text-xs transition"
                        style={chipStyle(groupFilter === "all")}
                    >
                        <span>{t("assets.groupAll")}</span>
                        <span className="tabular-nums opacity-60">{validAssets.length}</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => setGroupFilter("ungrouped")}
                        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 text-xs transition"
                        style={chipStyle(groupFilter === "ungrouped")}
                    >
                        <span>{t("assets.groupUngrouped")}</span>
                        <span className="tabular-nums opacity-60">{groupCounts["ungrouped"] || 0}</span>
                    </button>
                    {groups.map((group) => (
                        <button
                            key={group.id}
                            type="button"
                            onClick={() => setGroupFilter(group.id)}
                            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 text-xs transition"
                            style={chipStyle(groupFilter === group.id)}
                        >
                            <Folder className="size-3 opacity-75" />
                            <span>{group.name}</span>
                            <span className="tabular-nums opacity-60">{groupCounts[group.id] || 0}</span>
                        </button>
                    ))}
                </div>
            ) : null}

            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto pb-16 pr-1">
                {groupFilter !== "all" || viewMode === "flat" ? (
                    filtered.length > 0 ? (
                        <PickerSection isDark={isDark} assets={filtered} renderCard={renderCard} />
                    ) : (
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("canvas.assetPicker.empty")} className="py-16" />
                    )
                ) : (
                    <>
                        {ungroupedAssets.length > 0 ? (
                            <PickerSection isDark={isDark} assets={ungroupedAssets} renderCard={renderCard} />
                        ) : null}
                        {groupedSections
                            .filter((s) => s.assets.length > 0)
                            .map((s) => (
                                <PickerSection
                                    key={s.group.id}
                                    isDark={isDark}
                                    title={s.group.name}
                                    count={s.assets.length}
                                    collapsed={Boolean(collapsedSections[s.group.id])}
                                    onToggleCollapse={() =>
                                        setCollapsedSections((prev) => ({
                                            ...prev,
                                            [s.group.id]: !prev[s.group.id],
                                        }))
                                    }
                                    assets={s.assets}
                                    renderCard={renderCard}
                                />
                            ))}
                        {!ungroupedAssets.length && !groupedSections.some((s) => s.assets.length > 0) ? (
                            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("canvas.assetPicker.empty")} className="py-16" />
                        ) : null}
                    </>
                )}
            </div>

            {/* 底部悬浮多选 Dock（与菜单我的资产一致） */}
            {selectedIds.size > 0 ? (
                <div className="pointer-events-none absolute inset-x-0 bottom-2 z-30 flex justify-center px-4">
                    <div
                        className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-[10px] px-3.5 py-2 backdrop-blur-xl"
                        style={{
                            backgroundColor: isDark ? "rgba(28, 28, 32, 0.94)" : "rgba(255, 255, 255, 0.94)",
                            border: isDark ? "1px solid rgba(255, 255, 255, 0.14)" : "1px solid rgba(0, 0, 0, 0.09)",
                            boxShadow: isDark ? "0 12px 32px rgba(0, 0, 0, 0.5)" : "0 12px 32px rgba(0, 0, 0, 0.12)",
                        }}
                    >
                        <span
                            className="px-1.5 text-xs font-semibold tabular-nums"
                            style={{ color: isDark ? "#fafafa" : "#171717" }}
                        >
                            {t("assets.selectedCount", { count: selectedIds.size })}
                        </span>
                        <div
                            className="h-3.5 w-px"
                            style={{ backgroundColor: isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.10)" }}
                        />
                        <Button size="small" type="text" onClick={toggleSelectAllVisible}>
                            {allVisibleSelected
                                ? t("assets.clearSelection")
                                : t("workbench.selectAll", { defaultValue: "全选" })}
                        </Button>
                        <button
                            type="button"
                            disabled={inserting}
                            onClick={() => void handleInsertSelected()}
                            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[6px] px-3 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
                            style={{
                                backgroundColor: isDark ? "#f5f5f5" : "#171717",
                                color: isDark ? "#171717" : "#fafafa",
                            }}
                        >
                            <span>{t("canvas.assetPicker.insert")}</span>
                            <span className="tabular-nums opacity-75">{selectedIds.size}</span>
                        </button>
                        <Tooltip title={t("assets.clearSelection")} color={CARD_TOOLTIP_COLOR}>
                            <button
                                type="button"
                                onClick={() => {
                                    setSelectedIds(new Set());
                                    lastSelectedIdRef.current = null;
                                }}
                                aria-label={t("assets.clearSelection")}
                                className="grid size-6 cursor-pointer place-items-center rounded-full transition hover:opacity-80"
                                style={{ color: isDark ? "#a3a3a3" : "#737373" }}
                            >
                                <X className="size-3.5" />
                            </button>
                        </Tooltip>
                    </div>
                </div>
            ) : null}
        </div>
    );
}
