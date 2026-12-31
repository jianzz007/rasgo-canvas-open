import {
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ChevronUp,
    Copy,
    Download,
    FileText,
    Film,
    Folder,
    FolderInput,
    FolderPlus,
    History,
    Image as ImageIcon,
    MoreHorizontal,
    PencilLine,
    Plus,
    RefreshCw,
    Square,
    Tag,
    Trash2,
    Upload,
    Video,
    Wand2,
    X,
} from "lucide-react";
import { type DragEvent, type ReactNode, type UIEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Dropdown, Empty, Form, Image, Input, Modal, Select, Tooltip } from "antd";
import type { MenuProps } from "antd";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";

import {
    GenerationHistoryView,
    useUnifiedGenerationHistory,
    type HistoryKindFilter,
    type HistorySourceFilter,
} from "@/components/assets/generation-history-view";

import { SlidingTabs, ToolbarSearchInput, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { CountBadge } from "@/components/ui/surface-controls";
import { useCopyText } from "@/hooks/use-copy-text";
import { downloadAssetsZip } from "@/lib/asset-archive";
import { mapWithConcurrency } from "@/lib/async-pool";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { formatBytes, readFileAsDataUrl } from "@/lib/image-utils";
import { MEDIA_CARD_GRID_CLASS } from "@/lib/card-grid";
import { cn } from "@/lib/utils";
import {
    resolveAssetDisplayImageUrl,
    resolveAssetDisplayVideoUrl,
    resolveAssetOriginalUrl,
    sendImageAssetToWorkbench,
    sendPromptToImageWorkbench,
} from "@/lib/workbench-handoff";
import { uploadMediaFile } from "@/services/file-storage";
import { uploadImage } from "@/services/image-storage";
import {
    assetGroupKey,
    useAssetStore,
    type Asset,
    type AssetGroup,
    type AssetKind,
    type ImageAsset,
} from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { exportAssets, readAssetPackage } from "./asset-transfer";

type AssetFormValues = {
    kind: AssetKind;
    title: string;
    coverUrl: string;
    tags: string[];
    groupId?: string;
    customType?: string;
    source?: string;
    note?: string;
    content?: string;
};

type ImageDraft = ImageAsset["data"] | null;

const UPLOAD_CONCURRENCY = 3;
const CARD_TOOLTIP_COLOR = "rgba(20,20,20,0.95)";
const CARD_ICON_BTN_CLASS = "shadow-sm backdrop-blur-md !size-[26px] !min-w-[26px] !rounded-[7px] !p-0";
const CARD_ICON_BTN_STYLE = {
    background: "rgba(18,18,20,0.74)",
    color: "#f5f5f5",
    borderColor: "rgba(255,255,255,0.16)",
} as const;

const CUSTOM_TYPES_STORAGE_KEY = "rasgo:asset-custom-types";

function readCustomTypes(): string[] {
    try {
        const raw = localStorage.getItem(CUSTOM_TYPES_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
    } catch {
        return [];
    }
}

function writeCustomTypes(list: string[]) {
    try {
        localStorage.setItem(CUSTOM_TYPES_STORAGE_KEY, JSON.stringify(list));
    } catch {
        // ignore
    }
}

const kindOptions = ["all", "image", "video", "text", "character"] as const;
type BuiltInKindFilter = (typeof kindOptions)[number];
type AssetsKindFilter = BuiltInKindFilter | `custom:${string}`;

function stripExtension(name: string): string {
    return name.replace(/\.[^.]+$/, "").trim();
}

function isEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export default function AssetsPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const copyText = useCopyText();
    const isDark = useThemeStore((state) => state.theme) === "dark";
    const activeSpace: "assets" | "history" = searchParams.get("tab") === "history" ? "history" : "assets";
    const setActiveSpace = useCallback(
        (space: "assets" | "history") => {
            setSearchParams(
                (prev) => {
                    const next = new URLSearchParams(prev);
                    if (space === "history") next.set("tab", "history");
                    else next.delete("tab");
                    return next;
                },
                { replace: true },
            );
        },
        [setSearchParams],
    );
    const [historySourceFilter, setHistorySourceFilter] = useState<HistorySourceFilter>("all");
    const [historyKindFilter, setHistoryKindFilter] = useState<HistoryKindFilter>("all");
    const [historyKeyword, setHistoryKeyword] = useState("");
    const {
        items: historyItems,
        sourceCounts: historySourceCounts,
        refresh: refreshHistory,
        removeItem: removeHistoryItem,
        hasMore: historyHasMore,
        loadingMore: historyLoadingMore,
        loadMore: loadMoreHistory,
    } = useUnifiedGenerationHistory(activeSpace === "history", {
        source: historySourceFilter,
        kind: historyKindFilter,
        q: historyKeyword,
    });
    const [historyRefreshing, setHistoryRefreshing] = useState(false);
    const handleRefreshHistory = useCallback(async () => {
        setHistoryRefreshing(true);
        try {
            await refreshHistory();
        } finally {
            setHistoryRefreshing(false);
        }
    }, [refreshHistory]);

    const [form] = Form.useForm<AssetFormValues>();
    const coverInputRef = useRef<HTMLInputElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const assetInputRef = useRef<HTMLInputElement>(null);
    const videoInputRef = useRef<HTMLInputElement>(null);

    const assets = useAssetStore((state) => state.assets);
    const groups = useAssetStore((state) => state.groups);
    const addAsset = useAssetStore((state) => state.addAsset);
    const updateAsset = useAssetStore((state) => state.updateAsset);
    const removeAsset = useAssetStore((state) => state.removeAsset);
    const createGroup = useAssetStore((state) => state.createGroup);
    const renameGroup = useAssetStore((state) => state.renameGroup);
    const deleteGroup = useAssetStore((state) => state.deleteGroup);
    const moveAssetsToGroup = useAssetStore((state) => state.moveAssetsToGroup);

    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<AssetsKindFilter>("all");
    const [groupFilter, setGroupFilter] = useState("all");
    const [savedCustomTypes, setSavedCustomTypes] = useState<string[]>(() => readCustomTypes());
    const [customTypeDialog, setCustomTypeDialog] = useState<{ mode: "create" } | { mode: "rename"; name: string } | null>(null);
    const [customTypeNameInput, setCustomTypeNameInput] = useState("");
    const [deletingCustomType, setDeletingCustomType] = useState<string | null>(null);

    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const lastSelectedIdRef = useRef<string | null>(null);
    const [draggingIds, setDraggingIds] = useState<string[]>([]);
    const [dropTarget, setDropTarget] = useState<string | null>(null);

    const [fileDragActive, setFileDragActive] = useState(false);
    const fileDragDepthRef = useRef(0);

    const [groupDialog, setGroupDialog] = useState<{ mode: "create" } | { mode: "rename"; id: string; name: string } | null>(null);
    const [groupNameInput, setGroupNameInput] = useState("");
    const [deletingGroup, setDeletingGroup] = useState<AssetGroup | null>(null);

    const [showBackTop, setShowBackTop] = useState(false);
    const [scrolled, setScrolled] = useState(false);
    const mainScrollRef = useRef<HTMLDivElement>(null);

    const [editingAsset, setEditingAsset] = useState<Asset | null>(null);
    const [isAssetOpen, setIsAssetOpen] = useState(false);
    const [showAdvancedFields, setShowAdvancedFields] = useState(false);
    const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
    const [deletingAsset, setDeletingAsset] = useState<Asset | null>(null);
    const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

    const [formKind, setFormKind] = useState<AssetKind>("image");
    const [imageDraft, setImageDraft] = useState<ImageDraft>(null);
    const [videoDraft, setVideoDraft] = useState<{
        url: string;
        storageKey?: string;
        width?: number;
        height?: number;
        bytes: number;
        mimeType: string;
    } | null>(null);
    const [batchFiles, setBatchFiles] = useState<File[]>([]);
    const [savingModal, setSavingModal] = useState(false);

    const handleMainScroll = (event: UIEvent<HTMLDivElement>) => {
        const top = event.currentTarget.scrollTop;
        setScrolled(top > 8);
        setShowBackTop(top > 400);
    };

    const backToTop = () => {
        mainScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    };

    const validAssets = useMemo(
        () => assets.filter((asset) => asset.kind === "text" || asset.kind === "image" || asset.kind === "video"),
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

    const allCustomTypes = useMemo(() => {
        const set = new Set<string>(savedCustomTypes);
        for (const asset of validAssets) {
            const ct = typeof asset.metadata?.customType === "string" ? asset.metadata.customType.trim() : "";
            if (ct) set.add(ct);
        }
        return Array.from(set);
    }, [savedCustomTypes, validAssets]);

    const filteredAssets = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        const isCustom = kindFilter.startsWith("custom:");
        const customName = isCustom ? kindFilter.slice("custom:".length) : "";
        return validAssets.filter((asset) => {
            if (isCustom) {
                const ct = typeof asset.metadata?.customType === "string" ? asset.metadata.customType.trim() : "";
                if (ct !== customName) return false;
            } else if (kindFilter === "character") {
                if (!asset.metadata?.characterProfile) return false;
            } else if (kindFilter !== "all" && asset.kind !== kindFilter) {
                return false;
            }
            if (groupFilter !== "all" && assetGroupKey(asset, groupIds) !== groupFilter) return false;
            if (!query) return true;
            return assetSearchText(asset).includes(query);
        });
    }, [validAssets, keyword, kindFilter, groupFilter, groupIds]);

    const activeCustomType = kindFilter.startsWith("custom:") ? kindFilter.slice("custom:".length) : undefined;
    const orderedVisibleAssets = filteredAssets;
    const orderedVisibleIds = useMemo(() => orderedVisibleAssets.map((a) => a.id), [orderedVisibleAssets]);

    const activeGroup = useMemo(
        () => (groupFilter !== "all" && groupFilter !== "ungrouped" ? groupMap.get(groupFilter) ?? null : null),
        [groupFilter, groupMap],
    );

    const targetGroupForQuickAdd = activeGroup?.id;

    const kindTabItems = useMemo<SlidingTabItem<BuiltInKindFilter>[]>(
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

    const modalKindTabItems = useMemo<SlidingTabItem<AssetKind>[]>(
        () =>
            (["image", "video", "text"] as const).map((k) => ({
                key: k,
                label: t(`assets.kinds.${k}`),
                disabled: Boolean(editingAsset),
            })),
        [editingAsset, t],
    );

    // ── 批量快速入库（拖放 / 粘贴） ──
    const ingestMediaFiles = useCallback(
        async (
            rawFiles: File[],
            targetGroupId?: string,
            fixedKind?: "image" | "video",
            overrides?: { tags?: string[]; source?: string; note?: string; customType?: string },
        ) => {
            const mediaFiles = rawFiles.filter((file) => {
                if (fixedKind === "image") return file.type.startsWith("image/");
                if (fixedKind === "video") return file.type.startsWith("video/");
                return file.type.startsWith("image/") || file.type.startsWith("video/");
            });
            if (!mediaFiles.length) return { added: 0, failed: 0 };

            const hide = message.loading(
                t("assets.uploadingBatch", { count: mediaFiles.length, defaultValue: `正在上传 ${mediaFiles.length} 个文件…` }),
                0,
            );
            let added = 0;
            let failed = 0;
            try {
                await mapWithConcurrency(mediaFiles, UPLOAD_CONCURRENCY, async (file) => {
                    try {
                        if (file.type.startsWith("image/")) {
                            const image = await uploadImage(file);
                            addAsset({
                                kind: "image",
                                title: stripExtension(file.name) || t("assets.kinds.image"),
                                coverUrl: image.url,
                                tags: overrides?.tags || [],
                                groupId: targetGroupId,
                                source: overrides?.source || t("assets.manual"),
                                note: overrides?.note,
                                data: {
                                    dataUrl: image.url,
                                    storageKey: image.storageKey,
                                    width: image.width,
                                    height: image.height,
                                    bytes: image.bytes,
                                    mimeType: image.mimeType,
                                },
                                metadata: overrides?.customType
                                    ? { source: "manual", customType: overrides.customType }
                                    : { source: "manual" },
                            });
                            added += 1;
                        } else if (file.type.startsWith("video/")) {
                            const uploaded = await uploadMediaFile(file, "asset-video");
                            addAsset({
                                kind: "video",
                                title: stripExtension(file.name) || t("assets.kinds.video"),
                                coverUrl: "",
                                tags: overrides?.tags || [],
                                groupId: targetGroupId,
                                source: overrides?.source || t("assets.manual"),
                                note: overrides?.note,
                                data: {
                                    url: uploaded.url,
                                    storageKey: uploaded.storageKey,
                                    width: uploaded.width || 0,
                                    height: uploaded.height || 0,
                                    bytes: file.size,
                                    mimeType: file.type || uploaded.mimeType || "video/mp4",
                                },
                                metadata: overrides?.customType
                                    ? { source: "manual", customType: overrides.customType }
                                    : { source: "manual" },
                            });
                            added += 1;
                        }
                    } catch (err) {
                        console.error(err);
                        failed += 1;
                    }
                });
            } finally {
                hide();
            }

            if (added && !failed) {
                message.success(t("assets.batchAdded", { count: added, defaultValue: `已加入 ${added} 个资产` }));
            } else if (added && failed) {
                message.warning(
                    t("assets.batchPartial", {
                        added,
                        failed,
                        defaultValue: `已加入 ${added} 个，${failed} 个上传失败`,
                    }),
                );
            } else if (failed) {
                message.error(t("assets.batchFailed", { defaultValue: "上传失败，请重试" }));
            }
            return { added, failed };
        },
        [addAsset, message, t],
    );

    // 全局剪贴板粘贴（Ctrl+V）：支持直接粘贴图片、视频或文本入库
    useEffect(() => {
        const hasOpenModal =
            activeSpace === "history" ||
            isAssetOpen ||
            Boolean(previewAsset) ||
            Boolean(deletingAsset) ||
            Boolean(groupDialog) ||
            Boolean(deletingGroup) ||
            bulkDeleteOpen;
        if (hasOpenModal) return;

        const onPaste = (event: ClipboardEvent) => {
            if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;
            const clipboard = event.clipboardData;
            if (!clipboard) return;

            const files = Array.from(clipboard.files || []).filter(
                (file) => file.type.startsWith("image/") || file.type.startsWith("video/"),
            );
            if (!files.length && clipboard.items?.length) {
                for (const item of Array.from(clipboard.items)) {
                    if (item.kind === "file" && (item.type.startsWith("image/") || item.type.startsWith("video/"))) {
                        const f = item.getAsFile();
                        if (f) files.push(f);
                    }
                }
            }
            if (files.length > 0) {
                event.preventDefault();
                void ingestMediaFiles(
                    files,
                    targetGroupForQuickAdd,
                    undefined,
                    activeCustomType ? { customType: activeCustomType } : undefined,
                );
                return;
            }

            const plainText = clipboard.getData("text/plain")?.trim();
            if (plainText) {
                event.preventDefault();
                const firstLine = plainText.split(/\r?\n/).find((line) => line.trim())?.trim() || plainText;
                const autoTitle = firstLine.length > 28 ? `${firstLine.slice(0, 28)}…` : firstLine;
                addAsset({
                    kind: "text",
                    title: autoTitle,
                    coverUrl: "",
                    tags: [],
                    groupId: targetGroupForQuickAdd,
                    source: t("assets.manual"),
                    data: { content: plainText },
                    metadata: activeCustomType
                        ? { source: "manual", customType: activeCustomType }
                        : { source: "manual" },
                });
                message.success(t("assets.saved"));
            }
        };

        window.addEventListener("paste", onPaste);
        return () => window.removeEventListener("paste", onPaste);
    }, [
        activeSpace,
        addAsset,
        bulkDeleteOpen,
        deletingAsset,
        deletingGroup,
        groupDialog,
        ingestMediaFiles,
        isAssetOpen,
        message,
        previewAsset,
        t,
        targetGroupForQuickAdd,
    ]);

    const isExternalFileDrag = (event: DragEvent<HTMLDivElement>) =>
        !isAssetOpen &&
        !previewAsset &&
        draggingIds.length === 0 &&
        Array.from(event.dataTransfer.types || []).includes("Files");

    const handlePageDragEnter = (event: DragEvent<HTMLDivElement>) => {
        if (!isExternalFileDrag(event)) return;
        event.preventDefault();
        fileDragDepthRef.current += 1;
        setFileDragActive(true);
    };

    const handlePageDragOver = (event: DragEvent<HTMLDivElement>) => {
        if (!isExternalFileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
    };

    const handlePageDragLeave = (event: DragEvent<HTMLDivElement>) => {
        if (!isExternalFileDrag(event)) return;
        fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
        if (fileDragDepthRef.current === 0) setFileDragActive(false);
    };

    const handlePageDrop = (event: DragEvent<HTMLDivElement>) => {
        if (!isExternalFileDrag(event)) return;
        event.preventDefault();
        fileDragDepthRef.current = 0;
        setFileDragActive(false);
        const files = Array.from(event.dataTransfer.files || []);
        if (!files.length) return;
        const supported = files.filter((f) => f.type.startsWith("image/") || f.type.startsWith("video/"));
        if (!supported.length) {
            message.warning(t("assets.unsupportedDropFiles", { defaultValue: "请拖入图片或视频文件" }));
            return;
        }
        void ingestMediaFiles(supported, targetGroupForQuickAdd);
    };

    // ── CRUD & 动作 ──
    const openCreate = () => {
        setEditingAsset(null);
        setImageDraft(null);
        setVideoDraft(null);
        setBatchFiles([]);
        setShowAdvancedFields(false);
        const defaultKind: AssetKind = kindFilter === "image" || kindFilter === "video" || kindFilter === "text" ? kindFilter : "image";
        setFormKind(defaultKind);
        form.setFieldsValue({
            kind: defaultKind,
            title: "",
            coverUrl: "",
            tags: [],
            groupId: targetGroupForQuickAdd,
            customType: activeCustomType,
            source: t("assets.manual"),
            note: "",
            content: "",
        });
        setIsAssetOpen(true);
    };

    const openEdit = (asset: Asset) => {
        setEditingAsset(asset);
        setFormKind(asset.kind);
        setBatchFiles([]);
        setImageDraft(asset.kind === "image" ? asset.data : null);
        setVideoDraft(
            asset.kind === "video"
                ? {
                      url: asset.data.url,
                      storageKey: asset.data.storageKey,
                      width: asset.data.width,
                      height: asset.data.height,
                      bytes: asset.data.bytes,
                      mimeType: asset.data.mimeType,
                  }
                : null,
        );
        setShowAdvancedFields(
            Boolean(
                asset.note ||
                    (asset.coverUrl && asset.kind !== "image") ||
                    (asset.source && asset.source !== t("assets.manual")),
            ),
        );
        form.setFieldsValue({
            kind: asset.kind,
            title: asset.title,
            coverUrl: asset.coverUrl,
            tags: asset.tags || [],
            groupId: asset.groupId,
            customType: typeof asset.metadata?.customType === "string" ? asset.metadata.customType : undefined,
            source: asset.source,
            note: asset.note,
            content: asset.kind === "text" ? asset.data.content : "",
        });
        setIsAssetOpen(true);
    };

    const saveAsset = async () => {
        if (!editingAsset && formKind !== "text" && batchFiles.length > 1) {
            const values = form.getFieldsValue();
            setSavingModal(true);
            try {
                await ingestMediaFiles(batchFiles, values.groupId || undefined, formKind, {
                    tags: values.tags || [],
                    source: values.source?.trim() || t("assets.manual"),
                    note: values.note?.trim(),
                    customType: values.customType?.trim() || undefined,
                });
                setIsAssetOpen(false);
                setBatchFiles([]);
            } finally {
                setSavingModal(false);
            }
            return;
        }

        const values = await form.validateFields();
        const nextMeta: Record<string, unknown> = { ...(editingAsset?.metadata || { source: "manual" }) };
        const chosenCustomType = values.customType?.trim();
        if (chosenCustomType) nextMeta.customType = chosenCustomType;
        else delete nextMeta.customType;
        const base = {
            title: values.title.trim(),
            coverUrl: values.coverUrl?.trim() || (values.kind === "image" && imageDraft ? imageDraft.dataUrl : ""),
            tags: values.tags || [],
            groupId: values.groupId || undefined,
            source: values.source?.trim(),
            note: values.note?.trim(),
            metadata: nextMeta,
        };

        if (values.kind === "text") {
            const asset = { ...base, kind: "text" as const, data: { content: (values.content || "").trim() } };
            editingAsset ? updateAsset(editingAsset.id, asset) : addAsset(asset);
        } else if (values.kind === "video") {
            if (!videoDraft) {
                message.error(t("assets.selectVideoFile"));
                return;
            }
            const asset = {
                ...base,
                kind: "video" as const,
                data: {
                    url: videoDraft.url,
                    storageKey: videoDraft.storageKey,
                    width: videoDraft.width || 0,
                    height: videoDraft.height || 0,
                    bytes: videoDraft.bytes,
                    mimeType: videoDraft.mimeType,
                },
            };
            editingAsset ? updateAsset(editingAsset.id, asset) : addAsset(asset);
        } else {
            if (!imageDraft) {
                message.error(t("assets.selectImage"));
                return;
            }
            const asset = { ...base, kind: "image" as const, data: imageDraft };
            editingAsset ? updateAsset(editingAsset.id, asset) : addAsset(asset);
        }

        message.success(editingAsset ? t("assets.updated") : t("assets.saved"));
        setIsAssetOpen(false);
    };

    const readCoverFile = async (file?: File) => {
        if (!file) return;
        const dataUrl = await readFileAsDataUrl(file);
        form.setFieldValue("coverUrl", dataUrl);
    };

    const handleFormMediaFiles = async (fileList: FileList | null, targetKind: "image" | "video") => {
        const files = Array.from(fileList || []).filter((f) =>
            targetKind === "image" ? f.type.startsWith("image/") : f.type.startsWith("video/"),
        );
        if (!files.length) return;
        if (!editingAsset && files.length > 1) {
            setBatchFiles(files);
            setImageDraft(null);
            setVideoDraft(null);
            return;
        }
        setBatchFiles([]);
        const file = files[0];
        if (targetKind === "image") {
            const image = await uploadImage(file);
            const draft = {
                dataUrl: image.url,
                storageKey: image.storageKey,
                width: image.width,
                height: image.height,
                bytes: image.bytes,
                mimeType: image.mimeType,
            };
            setImageDraft(draft);
            if (!form.getFieldValue("coverUrl")) form.setFieldValue("coverUrl", draft.dataUrl);
            if (!form.getFieldValue("title")) form.setFieldValue("title", stripExtension(file.name));
        } else {
            const uploaded = await uploadMediaFile(file, "asset-video");
            setVideoDraft({
                url: uploaded.url,
                storageKey: uploaded.storageKey,
                width: uploaded.width || 0,
                height: uploaded.height || 0,
                bytes: file.size,
                mimeType: file.type || uploaded.mimeType || "video/mp4",
            });
            if (!form.getFieldValue("title")) form.setFieldValue("title", stripExtension(file.name));
        }
    };

    const copyAssetText = async (asset: Asset) => {
        if (asset.kind !== "text") return;
        copyText(asset.data.content, t("assets.textCopied"));
    };

    const downloadMediaAsset = async (asset: Asset) => {
        if (asset.kind !== "image" && asset.kind !== "video") return;
        const url = await resolveAssetOriginalUrl(asset);
        if (!url) {
            message.error(t("assets.downloadUnavailable"));
            return;
        }
        saveAs(
            url,
            `${asset.title || "asset"}.${asset.data.mimeType.split("/")[1] || (asset.kind === "video" ? "mp4" : "png")}`,
        );
    };

    const handleSendToWorkbench = async (asset: Asset) => {
        if (asset.kind === "text") {
            if (sendPromptToImageWorkbench(asset.data.content, navigate)) {
                setPreviewAsset(null);
            }
            return;
        }
        if (asset.kind === "image") {
            const ok = await sendImageAssetToWorkbench(asset, navigate);
            if (ok) {
                setPreviewAsset(null);
            } else {
                message.error(t("assets.downloadUnavailable"));
            }
        }
    };

    const exportAllAssets = async () => {
        if (!validAssets.length) {
            message.warning(t("assets.noneToExport"));
            return;
        }
        await exportAssets(validAssets, t("assets.packageName"));
    };

    const downloadAssetsGroupOrBatch = async (items: Asset[], archiveName: string) => {
        if (!items.length) {
            message.warning(t("assets.noneToExport"));
            return;
        }
        const hide = message.loading(t("assets.groupDownloading", { count: items.length }), 0);
        try {
            const { packed, failed } = await downloadAssetsZip(items, archiveName);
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

    const downloadGroup = async (group: AssetGroup) => {
        const items = validAssets.filter((asset) => asset.groupId === group.id);
        await downloadAssetsGroupOrBatch(items, group.name);
    };

    const importAssetZip = async (file?: File) => {
        if (!file) return;
        try {
            const importedAssets = await readAssetPackage(file);
            importedAssets.forEach((asset) => {
                const payload = { ...asset } as Record<string, unknown>;
                delete payload.id;
                delete payload.createdAt;
                delete payload.updatedAt;
                addAsset(payload as Parameters<typeof addAsset>[0]);
            });
            message.success(t("assets.imported", { count: importedAssets.length }));
        } catch {
            message.error(t("assets.importFailed"));
        } finally {
            if (assetInputRef.current) assetInputRef.current.value = "";
        }
    };

    const confirmDelete = () => {
        if (!deletingAsset) return;
        removeAsset(deletingAsset.id);
        setSelectedIds((prev) => {
            if (!prev.has(deletingAsset.id)) return prev;
            const next = new Set(prev);
            next.delete(deletingAsset.id);
            return next;
        });
        if (previewAsset?.id === deletingAsset.id) setPreviewAsset(null);
        message.success(t("assets.deleted"));
        setDeletingAsset(null);
    };

    const confirmBulkDelete = () => {
        const ids = [...selectedIds];
        if (!ids.length) {
            setBulkDeleteOpen(false);
            return;
        }
        ids.forEach((id) => removeAsset(id));
        setSelectedIds(new Set());
        lastSelectedIdRef.current = null;
        setBulkDeleteOpen(false);
        message.success(t("assets.bulkDeleted", { count: ids.length, defaultValue: `已删除 ${ids.length} 项资产` }));
    };

    // ── 分组与多选 ──
    const moveIds = (ids: string[], target: string) => {
        if (!ids.length) return;
        const groupId = target === "ungrouped" ? null : target;
        const moved = moveAssetsToGroup(ids, groupId);
        const group = groups.find((item) => item.id === target);
        message.success(
            group ? t("assets.movedToGroup", { count: moved, name: group.name }) : t("assets.movedOut", { count: moved }),
        );
    };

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

    const handleCardOpen = (asset: Asset, shiftKey: boolean) => {
        if (selectedIds.size > 0 || shiftKey) {
            toggleSelect(asset.id, shiftKey);
        } else {
            setPreviewAsset(asset);
        }
    };

    const handleCardDragStart = (asset: Asset, event: DragEvent<HTMLDivElement>) => {
        const ids = selectedIds.size && selectedIds.has(asset.id) ? [...selectedIds] : [asset.id];
        setDraggingIds(ids);
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", ids.join(","));
    };

    const handleGroupDrop = (target: string) => {
        if (draggingIds.length) moveIds(draggingIds, target);
        setDraggingIds([]);
        setDropTarget(null);
    };

    const groupDropHandlers = (target: string) => ({
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
            if (draggingIds.length) {
                event.preventDefault();
                setDropTarget(target);
            }
        },
        onDragLeave: () => setDropTarget((value) => (value === target ? null : value)),
        onDropItem: (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            handleGroupDrop(target);
        },
    });

    const openGroupDialog = (dialog: { mode: "create" } | { mode: "rename"; id: string; name: string }) => {
        setGroupDialog(dialog);
        setGroupNameInput(dialog.mode === "rename" ? dialog.name : "");
    };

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
        if (groupFilter === deletingGroup.id) setGroupFilter("all");
        message.success(t("assets.groupDeleted"));
        setDeletingGroup(null);
    };

    const openCustomTypeDialog = (dialog: { mode: "create" } | { mode: "rename"; name: string }) => {
        setCustomTypeDialog(dialog);
        setCustomTypeNameInput(dialog.mode === "rename" ? dialog.name : "");
    };

    const confirmCustomTypeDialog = () => {
        const name = customTypeNameInput.trim();
        if (!name) {
            message.warning("请输入类型名称");
            return;
        }
        if (customTypeDialog?.mode === "create") {
            if (allCustomTypes.includes(name)) {
                message.warning("该类型已存在");
                return;
            }
            const next = [...savedCustomTypes, name];
            setSavedCustomTypes(next);
            writeCustomTypes(next);
            message.success("已创建类型");
        } else if (customTypeDialog?.mode === "rename") {
            const oldName = customTypeDialog.name;
            if (oldName !== name) {
                const next = Array.from(new Set(savedCustomTypes.map((v) => (v === oldName ? name : v))));
                if (!next.includes(name)) next.push(name);
                setSavedCustomTypes(next);
                writeCustomTypes(next);
                for (const asset of validAssets) {
                    if (asset.metadata?.customType === oldName) {
                        updateAsset(asset.id, { metadata: { ...asset.metadata, customType: name } });
                    }
                }
                if (kindFilter === `custom:${oldName}`) setKindFilter(`custom:${name}`);
                message.success("已重命名类型");
            }
        }
        setCustomTypeDialog(null);
    };

    const confirmDeleteCustomType = () => {
        if (!deletingCustomType) return;
        const target = deletingCustomType;
        const next = savedCustomTypes.filter((v) => v !== target);
        setSavedCustomTypes(next);
        writeCustomTypes(next);
        for (const asset of validAssets) {
            if (asset.metadata?.customType === target) {
                const nextMeta = { ...asset.metadata };
                delete nextMeta.customType;
                updateAsset(asset.id, { metadata: nextMeta });
            }
        }
        if (kindFilter === `custom:${target}`) setKindFilter("all");
        message.success("已删除类型");
        setDeletingCustomType(null);
    };

    const handleCustomTypeDrop = (typeName: string) => {
        const ids = draggingIds;
        setDropTarget(null);
        setDraggingIds([]);
        if (!ids.length) return;
        let updated = 0;
        for (const id of ids) {
            const asset = validAssets.find((a) => a.id === id);
            if (!asset || asset.metadata?.customType === typeName) continue;
            updateAsset(id, { metadata: { ...asset.metadata, customType: typeName } });
            updated += 1;
        }
        if (updated) message.success(`已归入「${typeName}」（${updated} 项）`);
    };

    const customTypeDropHandlers = (typeName: string) => ({
        onDragOver: (event: DragEvent) => {
            if (!draggingIds.length) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            if (dropTarget !== `custom:${typeName}`) setDropTarget(`custom:${typeName}`);
        },
        onDragLeave: (event: DragEvent) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDropTarget((cur) => (cur === `custom:${typeName}` ? null : cur));
            }
        },
        onDrop: (event: DragEvent) => {
            if (!draggingIds.length) return;
            event.preventDefault();
            event.stopPropagation();
            handleCustomTypeDrop(typeName);
        },
    });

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

    const selectedAssetsList = useMemo(
        () => validAssets.filter((asset) => selectedIds.has(asset.id)),
        [validAssets, selectedIds],
    );

    const previewIndex = useMemo(() => {
        if (!previewAsset) return -1;
        return orderedVisibleAssets.findIndex((a) => a.id === previewAsset.id);
    }, [previewAsset, orderedVisibleAssets]);

    const handlePrevAsset =
        previewIndex > 0 ? () => setPreviewAsset(orderedVisibleAssets[previewIndex - 1]) : undefined;
    const handleNextAsset =
        previewIndex >= 0 && previewIndex < orderedVisibleAssets.length - 1
            ? () => setPreviewAsset(orderedVisibleAssets[previewIndex + 1])
            : undefined;

    const assignCustomType = useCallback(
        (asset: Asset, typeName: string | null) => {
            const nextMeta: Record<string, unknown> = { ...(asset.metadata || { source: "manual" }) };
            if (typeName) nextMeta.customType = typeName;
            else delete nextMeta.customType;
            updateAsset(asset.id, { metadata: nextMeta });
            message.success(typeName ? `已归入「${typeName}」` : "已取消自定义类型");
        },
        [message, updateAsset],
    );

    const renderCard = (asset: Asset) => (
        <AssetCard
            key={asset.id}
            isDark={isDark}
            asset={asset}
            groupName={groupFilter === "all" && asset.groupId ? groupMap.get(asset.groupId)?.name : undefined}
            groups={groups}
            customTypes={allCustomTypes}
            onAssignCustomType={(typeName) => assignCustomType(asset, typeName)}
            selected={selectedIds.has(asset.id)}
            selectionMode={selectedIds.size > 0}
            onToggleSelect={(shiftKey) => toggleSelect(asset.id, shiftKey)}
            onOpen={(shiftKey) => handleCardOpen(asset, shiftKey)}
            onDragStart={(event) => handleCardDragStart(asset, event)}
            onDragEnd={() => {
                setDraggingIds([]);
                setDropTarget(null);
            }}
            onUse={() => void handleSendToWorkbench(asset)}
            onEdit={() => openEdit(asset)}
            onCopy={() => void copyAssetText(asset)}
            onDownload={() => void downloadMediaAsset(asset)}
            onMoveToGroup={(target) => moveIds([asset.id], target)}
            onDelete={() => setDeletingAsset(asset)}
        />
    );

    const headerMoreMenu: MenuProps["items"] = [
        {
            key: "import",
            icon: <Upload className="size-3.5" />,
            label: t("assets.import"),
            onClick: () => assetInputRef.current?.click(),
        },
        {
            key: "export",
            icon: <Download className="size-3.5" />,
            label: t("assets.export"),
            disabled: validAssets.length === 0,
            onClick: () => void exportAllAssets(),
        },
    ];

    const iconSurfaceStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.055)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.09)" : "1px solid rgba(0, 0, 0, 0.08)",
        color: isDark ? "#d4d4d4" : "#525252",
        boxShadow: isDark ? "none" : "0 1px 2px rgba(0, 0, 0, 0.02)",
    } as const;

    const filteredHistoryCount = useMemo(() => {
        const kw = historyKeyword.trim().toLowerCase();
        return historyItems.filter((item) => {
            if (historySourceFilter !== "all" && item.source !== historySourceFilter) return false;
            if (historyKindFilter !== "all" && item.kind !== historyKindFilter) return false;
            if (kw) {
                const hay = `${item.title} ${item.prompt} ${item.model} ${item.sourceLabel}`.toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        }).length;
    }, [historyItems, historyKeyword, historyKindFilter, historySourceFilter]);

    const dirItemClass = (active: boolean) =>
        cn(
            "group flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors",
            active
                ? "bg-black/[0.06] font-medium text-[#171717] dark:bg-white/[0.1] dark:text-[#f5f5f5]"
                : "text-neutral-600 hover:bg-black/[0.04] hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/[0.05] dark:hover:text-neutral-100",
        );

    return (
        <div
            className="@container/wb relative flex h-full min-h-0 flex-col overflow-hidden bg-[#f7f7f7] text-[#171717] dark:bg-[#101114] dark:text-[#f5f5f5]"
            onDragEnter={activeSpace === "assets" ? handlePageDragEnter : undefined}
            onDragOver={activeSpace === "assets" ? handlePageDragOver : undefined}
            onDragLeave={activeSpace === "assets" ? handlePageDragLeave : undefined}
            onDrop={activeSpace === "assets" ? handlePageDrop : undefined}
        >
            <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 @[640px]/wb:gap-4 @[640px]/wb:p-4 @[820px]/wb:flex-row @[820px]/wb:overflow-hidden">
                {/* ── 左侧目录栏（方案 B）：统一承接空间切换、分组/来源与类型筛选，彻底消除顶部三层堆叠 ── */}
                <aside className="flex shrink-0 flex-col rounded-[12px] border border-black/[0.07] bg-white p-2.5 @[820px]/wb:min-h-0 @[820px]/wb:w-[216px] @[820px]/wb:overflow-y-auto @[1480px]/wb:w-[236px] dark:border-white/[0.08] dark:bg-[#18191e]">
                    {/* 空间切换：我的资产 / 生成历史 */}
                    <div className="space-y-0.5">
                        <button type="button" onClick={() => setActiveSpace("assets")} className={dirItemClass(activeSpace === "assets")}>
                            <span className="flex min-w-0 items-center gap-2">
                                <Folder className="size-3.5 shrink-0 opacity-75" />
                                <span className="truncate">{t("assets.title")}</span>
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums opacity-65">{validAssets.length}</span>
                        </button>
                        <button type="button" onClick={() => setActiveSpace("history")} className={dirItemClass(activeSpace === "history")}>
                            <span className="flex min-w-0 items-center gap-2">
                                <History className="size-3.5 shrink-0 opacity-75" />
                                <span className="truncate">{t("workbench.logs", { defaultValue: "生成历史" })}</span>
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums opacity-65">{historySourceCounts.all}</span>
                        </button>
                    </div>

                    <div className="my-2.5 h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                    {activeSpace === "assets" ? (
                        <>
                            {/* 分组目录 */}
                            <div className="space-y-0.5">
                                <div className="flex items-center justify-between pb-1 pl-2.5 pr-[7px] pt-0.5">
                                    <span className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                                        {t("assets.groups", { defaultValue: "分组" })}
                                    </span>
                                    <Tooltip title={t("assets.newGroup")}>
                                        <button
                                            type="button"
                                            aria-label={t("assets.newGroup")}
                                            onClick={() => openGroupDialog({ mode: "create" })}
                                            className="grid size-5 cursor-pointer place-items-center rounded-[5px] text-neutral-500 transition hover:bg-black/[0.06] hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/[0.08] dark:hover:text-neutral-100"
                                        >
                                            <Plus className="size-3.5" />
                                        </button>
                                    </Tooltip>
                                </div>
                                <button type="button" onClick={() => setGroupFilter("all")} className={dirItemClass(groupFilter === "all")}>
                                    <span className="truncate">{t("assets.groupAll")}</span>
                                    <span className="shrink-0 text-[11px] tabular-nums opacity-65">{validAssets.length}</span>
                                </button>
                                <div {...groupDropHandlers("ungrouped")}>
                                    <button
                                        type="button"
                                        onClick={() => setGroupFilter("ungrouped")}
                                        className={cn(
                                            dirItemClass(groupFilter === "ungrouped"),
                                            dropTarget === "ungrouped" && "ring-1 ring-neutral-900 dark:ring-neutral-100",
                                        )}
                                    >
                                        <span className="truncate">{t("assets.groupUngrouped")}</span>
                                        <span className="shrink-0 text-[11px] tabular-nums opacity-65">{groupCounts["ungrouped"] || 0}</span>
                                    </button>
                                </div>
                                {groups.map((group) => {
                                    const menuItems: MenuProps["items"] = [
                                        {
                                            key: "download",
                                            icon: <Download className="size-3.5" />,
                                            label: t("assets.downloadGroup"),
                                            disabled: !(groupCounts[group.id] || 0),
                                            onClick: () => void downloadGroup(group),
                                        },
                                        {
                                            key: "rename",
                                            icon: <PencilLine className="size-3.5" />,
                                            label: t("assets.renameGroup"),
                                            onClick: () => openGroupDialog({ mode: "rename", id: group.id, name: group.name }),
                                        },
                                        { type: "divider" },
                                        {
                                            key: "delete",
                                            icon: <Trash2 className="size-3.5" />,
                                            label: t("common.delete"),
                                            danger: true,
                                            onClick: () => setDeletingGroup(group),
                                        },
                                    ];
                                    return (
                                        <div
                                            key={group.id}
                                            className={cn(
                                                dirItemClass(groupFilter === group.id),
                                                dropTarget === group.id && "ring-1 ring-neutral-900 dark:ring-neutral-100",
                                            )}
                                            onClick={() => setGroupFilter(group.id)}
                                            {...groupDropHandlers(group.id)}
                                        >
                                            <span className="flex min-w-0 flex-1 items-center gap-2">
                                                <Folder className="size-3.5 shrink-0 opacity-65" />
                                                <span className="truncate">{group.name}</span>
                                            </span>
                                            <span className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                                <span className="text-[11px] tabular-nums opacity-65 group-hover:hidden">
                                                    {groupCounts[group.id] || 0}
                                                </span>
                                                <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: menuItems }}>
                                                    <button
                                                        type="button"
                                                        aria-label={t("assets.groupMenu")}
                                                        className="hidden size-5 cursor-pointer place-items-center rounded-[5px] text-neutral-500 hover:bg-black/[0.08] hover:text-neutral-900 group-hover:grid dark:text-neutral-400 dark:hover:bg-white/[0.1] dark:hover:text-neutral-100"
                                                    >
                                                        <MoreHorizontal className="size-3.5" />
                                                    </button>
                                                </Dropdown>
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>

                            <div className="my-2.5 h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                            {/* 类型筛选（支持自定义新增，可拖放资产卡片归类） */}
                            <div className="space-y-0.5">
                                <div className="flex items-center justify-between pb-1 pl-2.5 pr-[7px] pt-0.5">
                                    <span className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                                        {t("assets.typeFilter", { defaultValue: "类型" })}
                                    </span>
                                    <Tooltip title="新建类型">
                                        <button
                                            type="button"
                                            aria-label="新建类型"
                                            onClick={() => openCustomTypeDialog({ mode: "create" })}
                                            className="grid size-5 cursor-pointer place-items-center rounded-[5px] text-neutral-500 transition hover:bg-black/[0.06] hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/[0.08] dark:hover:text-neutral-100"
                                        >
                                            <Plus className="size-3.5" />
                                        </button>
                                    </Tooltip>
                                </div>
                                {kindTabItems.map((item) => (
                                    <button
                                        key={item.key}
                                        type="button"
                                        onClick={() => setKindFilter(item.key)}
                                        className={dirItemClass(kindFilter === item.key)}
                                    >
                                        <span className="truncate">{item.label}</span>
                                    </button>
                                ))}
                                {allCustomTypes.map((typeName) => {
                                    const filterKey = `custom:${typeName}` as AssetsKindFilter;
                                    const count = validAssets.filter((a) => a.metadata?.customType === typeName).length;
                                    const menuItems: MenuProps["items"] = [
                                        {
                                            key: "rename",
                                            icon: <PencilLine className="size-3.5" />,
                                            label: "重命名",
                                            onClick: () => openCustomTypeDialog({ mode: "rename", name: typeName }),
                                        },
                                        { type: "divider" },
                                        {
                                            key: "delete",
                                            icon: <Trash2 className="size-3.5" />,
                                            label: t("common.delete"),
                                            danger: true,
                                            onClick: () => setDeletingCustomType(typeName),
                                        },
                                    ];
                                    return (
                                        <div
                                            key={filterKey}
                                            className={cn(
                                                dirItemClass(kindFilter === filterKey),
                                                dropTarget === filterKey && "ring-1 ring-neutral-900 dark:ring-neutral-100",
                                            )}
                                            onClick={() => setKindFilter(filterKey)}
                                            {...customTypeDropHandlers(typeName)}
                                        >
                                            <span className="min-w-0 flex-1 truncate">{typeName}</span>
                                            <span className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                                <span className="text-[11px] tabular-nums opacity-65 group-hover:hidden">{count}</span>
                                                <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: menuItems }}>
                                                    <button
                                                        type="button"
                                                        aria-label="类型操作"
                                                        className="hidden size-5 cursor-pointer place-items-center rounded-[5px] text-neutral-500 hover:bg-black/[0.08] hover:text-neutral-900 group-hover:grid dark:text-neutral-400 dark:hover:bg-white/[0.1] dark:hover:text-neutral-100"
                                                    >
                                                        <MoreHorizontal className="size-3.5" />
                                                    </button>
                                                </Dropdown>
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        </>
                    ) : (
                        <>
                            {/* 生成历史来源 */}
                            <div className="space-y-0.5">
                                <div className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                                    来源
                                </div>
                                {(
                                    [
                                        { key: "all", label: "全部来源", count: historySourceCounts.all },
                                        { key: "canvas", label: "画布", count: historySourceCounts.canvas },
                                        { key: "studio", label: "成片工坊", count: historySourceCounts.studio },
                                        { key: "image", label: "生图工作台", count: historySourceCounts.image },
                                        { key: "video", label: "视频工作台", count: historySourceCounts.video },
                                        { key: "tools", label: "智能工具", count: historySourceCounts.tools },
                                    ] as Array<{ key: HistorySourceFilter; label: string; count: number }>
                                ).map((item) => (
                                    <button
                                        key={item.key}
                                        type="button"
                                        onClick={() => setHistorySourceFilter(item.key)}
                                        className={dirItemClass(historySourceFilter === item.key)}
                                    >
                                        <span className="truncate">{item.label}</span>
                                        <span className="shrink-0 text-[11px] tabular-nums opacity-65">{item.count}</span>
                                    </button>
                                ))}
                            </div>

                            <div className="my-2.5 h-px bg-black/[0.06] dark:bg-white/[0.07]" />

                            {/* 生成历史类型 */}
                            <div className="space-y-0.5">
                                <div className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                                    类型
                                </div>
                                {(
                                    [
                                        { key: "all", label: t("common.all") },
                                        { key: "image", label: t("assets.kinds.image") },
                                        { key: "video", label: t("assets.kinds.video") },
                                        { key: "tool", label: "智能工具" },
                                    ] as Array<{ key: HistoryKindFilter; label: string }>
                                ).map((item) => (
                                    <button
                                        key={item.key}
                                        type="button"
                                        onClick={() => setHistoryKindFilter(item.key)}
                                        className={dirItemClass(historyKindFilter === item.key)}
                                    >
                                        <span className="truncate">{item.label}</span>
                                    </button>
                                ))}
                            </div>
                        </>
                    )}
                </aside>

                {/* ── 右侧画廊大卡：固定单行清爽工具栏 + 独立滚动内容区 ── */}
                <section className="flex min-w-0 flex-1 flex-col rounded-[12px] border border-black/[0.07] bg-white @[820px]/wb:min-h-0 @[820px]/wb:overflow-hidden dark:border-white/[0.08] dark:bg-[#18191e]">
                    {/* 单行工具栏 */}
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-black/[0.06] px-4 py-3 dark:border-white/[0.07]">
                        <div className="flex min-w-0 items-center gap-2">
                            <h1
                                className="truncate text-[15px] font-semibold tracking-tight text-neutral-900 dark:text-neutral-100"
                                style={{ margin: 0, lineHeight: "20px" }}
                            >
                                {activeSpace === "assets"
                                    ? activeGroup
                                        ? activeGroup.name
                                        : groupFilter === "ungrouped"
                                          ? t("assets.groupUngrouped")
                                          : t("assets.title")
                                    : t("workbench.logs", { defaultValue: "生成历史" })}
                            </h1>
                            <CountBadge
                                count={activeSpace === "assets" ? filteredAssets.length : filteredHistoryCount}
                                className="translate-y-0"
                            />
                        </div>

                        {activeSpace === "assets" ? (
                            <div className="flex flex-wrap items-center gap-2">
                                <ToolbarSearchInput
                                    value={keyword}
                                    onChange={setKeyword}
                                    placeholder={t("assets.search")}
                                    className="w-48 sm:w-60"
                                />
                                <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: headerMoreMenu }}>
                                    <button
                                        type="button"
                                        aria-label={t("assets.moreActions", { defaultValue: "更多操作" })}
                                        className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-[8px] transition hover:opacity-85 active:scale-[0.97]"
                                        style={iconSurfaceStyle}
                                    >
                                        <MoreHorizontal className="size-4" />
                                    </button>
                                </Dropdown>
                                <button
                                    type="button"
                                    onClick={openCreate}
                                    className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] px-3.5 text-[13px] font-medium transition hover:opacity-90 active:scale-[0.98]"
                                    style={{
                                        backgroundColor: isDark ? "#f5f5f5" : "#171717",
                                        color: isDark ? "#171717" : "#fafafa",
                                    }}
                                >
                                    <Plus className="size-4" />
                                    <span>{t("assets.add")}</span>
                                </button>
                            </div>
                        ) : (
                            <div className="flex flex-wrap items-center gap-2">
                                <ToolbarSearchInput
                                    value={historyKeyword}
                                    onChange={setHistoryKeyword}
                                    placeholder="搜索提示词 / 模型"
                                    className="w-48 sm:w-60"
                                />
                                <Tooltip title="刷新记录">
                                    <button
                                        type="button"
                                        aria-label="刷新记录"
                                        onClick={() => void handleRefreshHistory()}
                                        className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-[8px] transition hover:opacity-85 active:scale-[0.97]"
                                        style={iconSurfaceStyle}
                                    >
                                        <RefreshCw className={cn("size-4", historyRefreshing && "animate-spin")} />
                                    </button>
                                </Tooltip>
                            </div>
                        )}
                    </div>

                    {/* 主内容画廊 */}
                    <main
                        ref={mainScrollRef}
                        className="thin-scrollbar @container min-h-0 flex-1 overflow-y-auto px-4 pb-20 pt-4"
                        onScroll={handleMainScroll}
                    >
                        {activeSpace === "history" ? (
                            <GenerationHistoryView
                                items={historyItems}
                                sourceFilter={historySourceFilter}
                                kindFilter={historyKindFilter}
                                keyword={historyKeyword}
                                onRemove={removeHistoryItem}
                                hasMore={historyHasMore}
                                loadingMore={historyLoadingMore}
                                onLoadMore={() => void loadMoreHistory()}
                            />
                        ) : filteredAssets.length ? (
                            <AssetSection
                                key={`flat-${kindFilter}-${groupFilter}-${keyword.trim()}`}
                                isDark={isDark}
                                assets={filteredAssets}
                                renderCard={renderCard}
                            />
                        ) : (
                            <div className="flex h-full min-h-[300px] items-center justify-center">
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("assets.empty")} />
                            </div>
                        )}
                    </main>
                </section>
            </div>

            {/* 全页拖入文件遮罩 */}
            {fileDragActive ? (
                <div
                    className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center backdrop-blur-sm"
                    style={{ backgroundColor: isDark ? "rgba(0, 0, 0, 0.72)" : "rgba(255, 255, 255, 0.78)" }}
                >
                    <div
                        className="flex flex-col items-center gap-2.5 rounded-2xl px-10 py-8 shadow-lg"
                        style={{
                            backgroundColor: isDark ? "rgba(28, 28, 32, 0.96)" : "rgba(255, 255, 255, 0.96)",
                            border: isDark ? "2px dashed rgba(255, 255, 255, 0.25)" : "2px dashed rgba(0, 0, 0, 0.25)",
                        }}
                    >
                        <Upload className="size-8" style={{ color: isDark ? "#e5e5e5" : "#262626" }} />
                        <span className="text-sm font-medium" style={{ color: isDark ? "#f5f5f5" : "#171717" }}>
                            {t("assets.dropToUpload", { defaultValue: "松开即可上传到我的资产" })}
                        </span>
                    </div>
                </div>
            ) : null}

            {/* 底部多选悬浮 Dock（显式深浅色，统一 10px 圆角） */}
            {selectedIds.size > 0 ? (
                <div className="pointer-events-none absolute inset-x-0 bottom-6 z-40 flex justify-center px-4">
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
                        <Dropdown
                            trigger={["click"]}
                            placement="top"
                            menu={{
                                items: [
                                    ...groups.map((group) => ({ key: group.id, label: group.name })),
                                    ...(groups.length ? [{ type: "divider" as const }] : []),
                                    { key: "ungrouped", label: t("assets.moveOut") },
                                ],
                                onClick: ({ key }) => moveIds([...selectedIds], key),
                            }}
                        >
                            <Button size="small" icon={<FolderInput className="size-3.5" />}>
                                {t("assets.moveToGroup")}
                            </Button>
                        </Dropdown>
                        <Button
                            size="small"
                            icon={<Download className="size-3.5" />}
                            onClick={() => void downloadAssetsGroupOrBatch(selectedAssetsList, "selected-assets")}
                        >
                            {t("common.download")}
                        </Button>
                        <Button
                            size="small"
                            danger
                            icon={<Trash2 className="size-3.5" />}
                            onClick={() => setBulkDeleteOpen(true)}
                        >
                            {t("common.delete")}
                        </Button>
                        <Tooltip title={t("assets.clearSelection")}>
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

            {/* 返回顶部 */}
            <button
                type="button"
                aria-label={t("common.backToTop")}
                title={t("common.backToTop")}
                onClick={backToTop}
                className={cn(
                    "absolute right-6 z-40 grid size-9 cursor-pointer place-items-center rounded-[8px] transition-all duration-200 hover:scale-105",
                    selectedIds.size > 0 ? "bottom-20" : "bottom-6",
                    showBackTop ? "opacity-100" : "pointer-events-none translate-y-2 opacity-0",
                )}
                style={{
                    backgroundColor: isDark ? "rgba(38, 38, 42, 0.94)" : "rgba(255, 255, 255, 0.95)",
                    border: isDark ? "1px solid rgba(255, 255, 255, 0.12)" : "1px solid rgba(0, 0, 0, 0.08)",
                    color: isDark ? "#e5e5e5" : "#404040",
                    boxShadow: isDark ? "0 6px 18px rgba(0, 0, 0, 0.45)" : "0 4px 14px rgba(0, 0, 0, 0.08)",
                }}
            >
                <ChevronUp className="size-5" />
            </button>

            {/* 精简版新增 / 编辑弹窗 */}
            <Modal
                title={editingAsset ? t("assets.edit") : t("assets.add")}
                open={isAssetOpen}
                width={540}
                centered
                onCancel={() => setIsAssetOpen(false)}
                onOk={() => void saveAsset()}
                confirmLoading={savingModal}
                okText={t("common.save")}
                cancelText={t("common.cancel")}
                destroyOnHidden
                styles={{ body: { maxHeight: "min(calc(86vh - 110px), 600px)", overflowY: "auto", paddingRight: 4 } }}
            >
                <Form
                    form={form}
                    layout="vertical"
                    requiredMark={false}
                    initialValues={{ kind: "image", tags: [] }}
                    className="pt-1 [&_.ant-form-item]:mb-3!"
                >
                    <Form.Item name="kind" label={t("assets.type")}>
                        <SlidingTabs
                            size="sm"
                            items={modalKindTabItems}
                            value={formKind}
                            onChange={(k) => {
                                setFormKind(k);
                                setBatchFiles([]);
                                form.setFieldValue("kind", k);
                            }}
                        />
                    </Form.Item>

                    {formKind === "image" ? (
                        <Form.Item label={t("assets.fields.imageContent")} required={!editingAsset}>
                            <div
                                onClick={() => imageInputRef.current?.click()}
                                className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl p-4 text-center transition hover:opacity-90"
                                style={{
                                    backgroundColor: isDark ? "rgba(255, 255, 255, 0.03)" : "rgba(0, 0, 0, 0.02)",
                                    border: isDark ? "1px dashed rgba(255, 255, 255, 0.18)" : "1px dashed rgba(0, 0, 0, 0.16)",
                                }}
                            >
                                {batchFiles.length > 1 ? (
                                    <div className="w-full space-y-1 text-left">
                                        <div
                                            className="text-xs font-medium"
                                            style={{ color: isDark ? "#e5e5e5" : "#262626" }}
                                        >
                                            {t("assets.selectedCount", { count: batchFiles.length })}
                                        </div>
                                        <div className="flex flex-wrap gap-1.5">
                                            {batchFiles.slice(0, 6).map((f) => (
                                                <span
                                                    key={f.name + f.size}
                                                    className="max-w-[160px] truncate rounded px-2 py-0.5 text-[11px]"
                                                    style={{
                                                        backgroundColor: isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.06)",
                                                    }}
                                                >
                                                    {f.name}
                                                </span>
                                            ))}
                                            {batchFiles.length > 6 ? (
                                                <span className="text-[11px] opacity-60">+{batchFiles.length - 6}</span>
                                            ) : null}
                                        </div>
                                    </div>
                                ) : imageDraft?.dataUrl || imageDraft?.storageKey ? (
                                    <div className="flex w-full items-center gap-3 text-left">
                                        <img
                                            src={thumbnailUrl(
                                                imageDraft.dataUrl ||
                                                    (imageDraft.storageKey?.startsWith("image:")
                                                        ? `/api/fs/raw/${imageDraft.storageKey.slice(6)}`
                                                        : ""),
                                                imageDraft.storageKey,
                                            )}
                                            alt=""
                                            className="size-16 shrink-0 rounded-lg object-cover"
                                        />
                                        <div
                                            className="min-w-0 flex-1 text-xs"
                                            style={{ color: isDark ? "#a3a3a3" : "#737373" }}
                                        >
                                            {imageDraft.width}×{imageDraft.height} · {formatBytes(imageDraft.bytes)}
                                        </div>
                                        <Button size="small" icon={<Upload className="size-3.5" />}>
                                            {t("common.upload")}
                                        </Button>
                                    </div>
                                ) : (
                                    <>
                                        <ImageIcon className="size-6" style={{ color: isDark ? "#737373" : "#a3a3a3" }} />
                                        <span className="text-xs" style={{ color: isDark ? "#a3a3a3" : "#737373" }}>
                                            {t("assets.selectImageFile")}
                                        </span>
                                    </>
                                )}
                            </div>
                        </Form.Item>
                    ) : formKind === "video" ? (
                        <Form.Item label={t("assets.fields.videoContent")} required={!editingAsset}>
                            <div
                                onClick={() => videoInputRef.current?.click()}
                                className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl p-4 text-center transition hover:opacity-90"
                                style={{
                                    backgroundColor: isDark ? "rgba(255, 255, 255, 0.03)" : "rgba(0, 0, 0, 0.02)",
                                    border: isDark ? "1px dashed rgba(255, 255, 255, 0.18)" : "1px dashed rgba(0, 0, 0, 0.16)",
                                }}
                            >
                                {batchFiles.length > 1 ? (
                                    <div
                                        className="text-xs font-medium"
                                        style={{ color: isDark ? "#e5e5e5" : "#262626" }}
                                    >
                                        {t("assets.selectedCount", { count: batchFiles.length })}
                                    </div>
                                ) : videoDraft ? (
                                    <div className="flex w-full items-center gap-3 text-left">
                                        <video
                                            src={`${videoDraft.url}#t=0.1`}
                                            muted
                                            playsInline
                                            preload="metadata"
                                            className="aspect-video w-24 shrink-0 rounded-lg bg-black object-cover"
                                        />
                                        <div
                                            className="min-w-0 flex-1 text-xs"
                                            style={{ color: isDark ? "#a3a3a3" : "#737373" }}
                                        >
                                            {formatBytes(videoDraft.bytes)}
                                        </div>
                                        <Button size="small" icon={<Upload className="size-3.5" />}>
                                            {t("common.upload")}
                                        </Button>
                                    </div>
                                ) : (
                                    <>
                                        <Video className="size-6" style={{ color: isDark ? "#737373" : "#a3a3a3" }} />
                                        <span className="text-xs" style={{ color: isDark ? "#a3a3a3" : "#737373" }}>
                                            {t("assets.selectVideoFile")}
                                        </span>
                                    </>
                                )}
                            </div>
                        </Form.Item>
                    ) : null}

                    {batchFiles.length <= 1 ? (
                        <Form.Item
                            name="title"
                            label={t("assets.fields.title")}
                            rules={[{ required: true, message: t("assets.fields.titleRequired") }]}
                        >
                            <Input placeholder={t("assets.fields.titlePlaceholder")} />
                        </Form.Item>
                    ) : null}

                    {formKind === "text" ? (
                        <Form.Item
                            name="content"
                            label={t("assets.fields.textContent")}
                            rules={[{ required: true, message: t("assets.fields.textRequired") }]}
                        >
                            <Input.TextArea rows={5} placeholder={t("assets.fields.textPlaceholder")} />
                        </Form.Item>
                    ) : null}

                    <div className="grid gap-3 sm:grid-cols-2">
                        <Form.Item name="groupId" label={t("assets.groupLabel")}>
                            <Select
                                allowClear
                                placeholder={t("assets.groupUngrouped")}
                                options={groups.map((group) => ({ label: group.name, value: group.id }))}
                            />
                        </Form.Item>
                        {allCustomTypes.length ? (
                            <Form.Item name="customType" label="自定义类型">
                                <Select
                                    allowClear
                                    placeholder="未分类"
                                    options={allCustomTypes.map((name) => ({ label: name, value: name }))}
                                />
                            </Form.Item>
                        ) : (
                            <Form.Item name="tags" label={t("assets.fields.tags")}>
                                <Select mode="tags" tokenSeparators={[",", "，"]} placeholder={t("assets.fields.tagsPlaceholder")} />
                            </Form.Item>
                        )}
                    </div>
                    {allCustomTypes.length ? (
                        <Form.Item name="tags" label={t("assets.fields.tags")}>
                            <Select mode="tags" tokenSeparators={[",", "，"]} placeholder={t("assets.fields.tagsPlaceholder")} />
                        </Form.Item>
                    ) : null}

                    <button
                        type="button"
                        onClick={() => setShowAdvancedFields((v) => !v)}
                        className="mb-2 inline-flex cursor-pointer items-center gap-1 text-xs font-medium transition hover:opacity-80"
                        style={{ color: isDark ? "#a3a3a3" : "#737373" }}
                    >
                        <ChevronDown className={cn("size-3.5 transition-transform", showAdvancedFields && "rotate-180")} />
                        <span>{t("assets.moreOptions", { defaultValue: "更多信息" })}</span>
                    </button>

                    {showAdvancedFields ? (
                        <div className="space-y-1 pt-1">
                            {formKind !== "video" ? (
                                <Form.Item name="coverUrl" label={t("assets.fields.coverUrl")}>
                                    <Input
                                        placeholder={t("assets.fields.coverPlaceholder")}
                                        suffix={
                                            <button
                                                type="button"
                                                onClick={() => coverInputRef.current?.click()}
                                                className="cursor-pointer transition hover:opacity-80"
                                                style={{ color: isDark ? "#a3a3a3" : "#737373" }}
                                            >
                                                <Upload className="size-3.5" />
                                            </button>
                                        }
                                    />
                                </Form.Item>
                            ) : null}
                            <div className="grid gap-3 sm:grid-cols-2">
                                <Form.Item name="source" label={t("assets.fields.source")}>
                                    <Input placeholder={t("assets.fields.sourcePlaceholder")} />
                                </Form.Item>
                                <Form.Item name="note" label={t("assets.fields.note")}>
                                    <Input placeholder={t("assets.fields.optional")} />
                                </Form.Item>
                            </div>
                        </div>
                    ) : null}
                </Form>
                <input
                    ref={coverInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => {
                        void readCoverFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
                <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    multiple={!editingAsset}
                    className="hidden"
                    onChange={(event) => {
                        void handleFormMediaFiles(event.target.files, "image");
                        event.target.value = "";
                    }}
                />
                <input
                    ref={videoInputRef}
                    type="file"
                    accept="video/*"
                    multiple={!editingAsset}
                    className="hidden"
                    onChange={(event) => {
                        void handleFormMediaFiles(event.target.files, "video");
                        event.target.value = "";
                    }}
                />
            </Modal>

            <AssetDetailDialog
                asset={previewAsset}
                groupName={previewAsset?.groupId ? groupMap.get(previewAsset.groupId)?.name : undefined}
                isDark={isDark}
                onClose={() => setPreviewAsset(null)}
                onCopy={(asset) => void copyAssetText(asset)}
                onDownload={(asset) => void downloadMediaAsset(asset)}
                onUse={(asset) => void handleSendToWorkbench(asset)}
                onEdit={(asset) => {
                    setPreviewAsset(null);
                    openEdit(asset);
                }}
                onPrev={handlePrevAsset}
                onNext={handleNextAsset}
            />

            <input
                ref={assetInputRef}
                type="file"
                accept="application/zip,.zip"
                className="hidden"
                onChange={(event) => void importAssetZip(event.target.files?.[0])}
            />

            <Modal
                title={t("assets.deleteTitle")}
                open={Boolean(deletingAsset)}
                onCancel={() => setDeletingAsset(null)}
                onOk={confirmDelete}
                okText={t("common.delete")}
                okButtonProps={{ danger: true }}
                cancelText={t("common.cancel")}
                centered
            >
                {t("assets.deleteConfirm", { name: deletingAsset?.title })}
            </Modal>

            <Modal
                title={t("assets.deleteTitle")}
                open={bulkDeleteOpen}
                onCancel={() => setBulkDeleteOpen(false)}
                onOk={confirmBulkDelete}
                okText={t("common.delete")}
                okButtonProps={{ danger: true }}
                cancelText={t("common.cancel")}
                centered
            >
                {t("assets.bulkDeleteConfirm", {
                    count: selectedIds.size,
                    defaultValue: `确定删除选中的 ${selectedIds.size} 个资产吗？删除后会从我的资产中移除。`,
                })}
            </Modal>

            <Modal
                title={groupDialog?.mode === "rename" ? t("assets.renameGroup") : t("assets.newGroup")}
                open={Boolean(groupDialog)}
                onCancel={() => setGroupDialog(null)}
                onOk={confirmGroupDialog}
                okText={t("common.save")}
                cancelText={t("common.cancel")}
                destroyOnHidden
                centered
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
                onCancel={() => setDeletingGroup(null)}
                onOk={confirmDeleteGroup}
                okText={t("common.delete")}
                okButtonProps={{ danger: true }}
                cancelText={t("common.cancel")}
                centered
            >
                {t("assets.deleteGroupConfirm", { name: deletingGroup?.name })}
            </Modal>

            <Modal
                title={customTypeDialog?.mode === "rename" ? "重命名类型" : "新建类型"}
                open={Boolean(customTypeDialog)}
                onCancel={() => setCustomTypeDialog(null)}
                onOk={confirmCustomTypeDialog}
                okText={t("common.save")}
                cancelText={t("common.cancel")}
                destroyOnHidden
                centered
            >
                <Input
                    autoFocus
                    value={customTypeNameInput}
                    maxLength={24}
                    placeholder="输入类型名称（如：海报、参考图、Logo）"
                    onChange={(event) => setCustomTypeNameInput(event.target.value)}
                    onPressEnter={confirmCustomTypeDialog}
                />
            </Modal>

            <Modal
                title="删除类型"
                open={Boolean(deletingCustomType)}
                onCancel={() => setDeletingCustomType(null)}
                onOk={confirmDeleteCustomType}
                okText={t("common.delete")}
                okButtonProps={{ danger: true }}
                cancelText={t("common.cancel")}
                centered
            >
                确定删除类型「{deletingCustomType}」？该类型下的资产不会被删除。
            </Modal>
        </div>
    );
}

/** 轻量级文件夹分组胶囊（显式深浅色，内嵌 ⋯ 就近操作菜单，支持拖拽投放与右键菜单）。 */
function GroupChip({
    active,
    isDark,
    icon,
    dropping,
    label,
    count,
    menuAriaLabel,
    onSelect,
    onDragOver,
    onDragLeave,
    onDropItem,
    menu,
}: {
    active: boolean;
    isDark: boolean;
    icon?: ReactNode;
    dropping?: boolean;
    label: string;
    count: number;
    menuAriaLabel?: string;
    onSelect: () => void;
    onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
    onDragLeave?: () => void;
    onDropItem?: (event: DragEvent<HTMLDivElement>) => void;
    menu?: MenuProps["items"];
}) {
    const hasMenu = Boolean(menu?.length);
    const pillSurface = {
        backgroundColor: active
            ? isDark
                ? "rgba(255, 255, 255, 0.13)"
                : "rgba(23, 23, 23, 0.085)"
            : isDark
              ? "rgba(255, 255, 255, 0.035)"
              : "rgba(255, 255, 255, 0.75)",
        border: dropping
            ? isDark
                ? "1.5px solid rgba(255, 255, 255, 0.7)"
                : "1.5px solid rgba(23, 23, 23, 0.7)"
            : active
              ? isDark
                  ? "1px solid rgba(255, 255, 255, 0.26)"
                  : "1px solid rgba(23, 23, 23, 0.22)"
              : isDark
                ? "1px solid rgba(255, 255, 255, 0.08)"
                : "1px solid rgba(0, 0, 0, 0.07)",
        color: active ? (isDark ? "#fafafa" : "#171717") : isDark ? "#a3a3a3" : "#525252",
        fontWeight: active ? 600 : 500,
    };

    const chipContent = (
        <div
            className={cn(
                "group/chip inline-flex h-7 items-center rounded-[7px] text-xs whitespace-nowrap transition-all duration-150",
                hasMenu ? "pl-2.5 pr-1" : "px-2.5",
                dropping && "scale-[1.04]",
            )}
            style={pillSurface}
        >
            <button
                type="button"
                onClick={onSelect}
                className="inline-flex h-full cursor-pointer items-center gap-1.5 bg-transparent p-0"
                style={{ color: "inherit", fontWeight: "inherit" }}
            >
                {icon}
                <span>{label}</span>
                <span className="tabular-nums opacity-60">{count}</span>
            </button>
            {hasMenu ? (
                <Dropdown trigger={["click"]} placement="bottomLeft" menu={{ items: menu }}>
                    <button
                        type="button"
                        aria-label={menuAriaLabel}
                        onClick={(event) => event.stopPropagation()}
                        className={cn(
                            "ml-1 grid size-5 cursor-pointer place-items-center rounded-[5px] transition",
                            active
                                ? "opacity-75 hover:opacity-100"
                                : "opacity-40 group-hover/chip:opacity-85 hover:!opacity-100",
                            isDark ? "hover:bg-white/10" : "hover:bg-black/[0.06]",
                        )}
                        style={{ color: "inherit" }}
                    >
                        <MoreHorizontal className="size-3.5" />
                    </button>
                </Dropdown>
            ) : null}
        </div>
    );

    return (
        <div className="shrink-0" onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDropItem}>
            {hasMenu ? (
                <Dropdown trigger={["contextMenu"]} menu={{ items: menu }}>
                    {chipContent}
                </Dropdown>
            ) : (
                chipContent
            )}
        </div>
    );
}

function AssetCard({
    isDark,
    asset,
    groupName,
    groups,
    customTypes,
    onAssignCustomType,
    selected,
    selectionMode,
    onToggleSelect,
    onOpen,
    onDragStart,
    onDragEnd,
    onUse,
    onEdit,
    onCopy,
    onDownload,
    onMoveToGroup,
    onDelete,
}: {
    isDark: boolean;
    asset: Asset;
    groupName?: string;
    groups: AssetGroup[];
    customTypes: string[];
    onAssignCustomType: (typeName: string | null) => void;
    selected: boolean;
    selectionMode: boolean;
    onToggleSelect: (shiftKey: boolean) => void;
    onOpen: (shiftKey: boolean) => void;
    onDragStart: (event: DragEvent<HTMLDivElement>) => void;
    onDragEnd: () => void;
    onUse: () => void;
    onEdit: () => void;
    onCopy: () => void;
    onDownload: () => void;
    onMoveToGroup: (target: string) => void;
    onDelete: () => void;
}) {
    const { t } = useTranslation();
    const videoRef = useRef<HTMLVideoElement>(null);
    const [menuOpen, setMenuOpen] = useState(false);

    const coverImageUrl = resolveAssetDisplayImageUrl(asset);
    const videoUrl = asset.kind === "video" ? resolveAssetDisplayVideoUrl(asset) : "";
    const isMediaSurface = Boolean(coverImageUrl) || asset.kind === "video";

    const moreMenuItems: MenuProps["items"] = [
        {
            key: "edit",
            icon: <PencilLine className="size-3.5" />,
            label: t("common.edit"),
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                onEdit();
            },
        },
        ...(groups.length || asset.groupId
            ? [
                  {
                      key: "move",
                      icon: <FolderInput className="size-3.5" />,
                      label: t("assets.moveToGroup"),
                      children: [
                          ...groups.map((g) => ({
                              key: `move:${g.id}`,
                              label: (
                                  <span className="flex min-w-[92px] items-center justify-between gap-4">
                                      <span>{g.name}</span>
                                      {asset.groupId === g.id ? <Check className="size-3.5 shrink-0" /> : null}
                                  </span>
                              ),
                              onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                  domEvent.stopPropagation();
                                  onMoveToGroup(g.id);
                              },
                          })),
                          ...(groups.length ? [{ type: "divider" as const }] : []),
                          {
                              key: "move:ungrouped",
                              label: t("assets.moveOut"),
                              disabled: !asset.groupId,
                              onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                  domEvent.stopPropagation();
                                  onMoveToGroup("ungrouped");
                              },
                          },
                      ],
                  },
              ]
            : []),
        ...(customTypes.length || asset.metadata?.customType
            ? [
                  {
                      key: "customType",
                      icon: <Tag className="size-3.5" />,
                      label: "归入类型",
                      children: [
                          ...customTypes.map((typeName) => ({
                              key: `ct:${typeName}`,
                              label: (
                                  <span className="flex min-w-[92px] items-center justify-between gap-4">
                                      <span>{typeName}</span>
                                      {asset.metadata?.customType === typeName ? <Check className="size-3.5 shrink-0" /> : null}
                                  </span>
                              ),
                              onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                  domEvent.stopPropagation();
                                  onAssignCustomType(typeName);
                              },
                          })),
                          ...(customTypes.length ? [{ type: "divider" as const }] : []),
                          {
                              key: "ct:clear",
                              label: "取消类型",
                              disabled: !asset.metadata?.customType,
                              onClick: ({ domEvent }: { domEvent: { stopPropagation: () => void } }) => {
                                  domEvent.stopPropagation();
                                  onAssignCustomType(null);
                              },
                          },
                      ],
                  },
              ]
            : []),
        { type: "divider" },
        {
            key: "delete",
            icon: <Trash2 className="size-3.5" />,
            label: t("common.delete"),
            danger: true,
            onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                onDelete();
            },
        },
    ];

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

    const overlayVisibleClass = menuOpen
        ? "opacity-100 pointer-events-auto"
        : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto";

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
            draggable
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onClick={(event) => onOpen(event.shiftKey)}
            className="group relative aspect-square cursor-grab select-none overflow-hidden rounded-[12px] transition-all duration-200 active:cursor-grabbing"
            style={{
                border: selected
                    ? isDark
                        ? "2px solid #fafafa"
                        : "2px solid #171717"
                    : isDark
                      ? "1px solid rgba(255, 255, 255, 0.08)"
                      : "1px solid rgba(0, 0, 0, 0.07)",
                backgroundColor: isDark ? "#1c1c1f" : "#ffffff",
            }}
        >
            {/* 左上角多选框（显式深浅色，消除深色不可见问题） */}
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
                    style={{ backgroundColor: isDark ? "#1c1c1f" : "#ffffff" }}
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
                        backgroundColor: isDark ? "#1c1c1f" : "#f5f5f5",
                        color: isDark ? "#525252" : "#a3a3a3",
                    }}
                >
                    <ImageIcon className="size-7" />
                </div>
            )}

            {/* 底部悬浮操作条 */}
            <div
                className={cn(
                    "absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 p-2.5 transition-opacity duration-200",
                    isMediaSurface ? "bg-gradient-to-t from-black/80 via-black/40 to-transparent pt-10" : "pt-6",
                    overlayVisibleClass,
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

                <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                    {asset.kind === "text" || asset.kind === "image" ? (
                        <Tooltip
                            title={
                                asset.kind === "image"
                                    ? t("assets.sendToReference", { defaultValue: "作为参考图去生图" })
                                    : t("prompts.useToGenerate", { defaultValue: "去生图" })
                            }
                            color={CARD_TOOLTIP_COLOR}
                        >
                            <Button
                                size="small"
                                className={CARD_ICON_BTN_CLASS}
                                style={CARD_ICON_BTN_STYLE}
                                icon={<Wand2 className="size-3.5" />}
                                onClick={onUse}
                            />
                        </Tooltip>
                    ) : null}
                    {asset.kind === "text" ? (
                        <Tooltip title={t("common.copy")} color={CARD_TOOLTIP_COLOR}>
                            <Button
                                size="small"
                                className={CARD_ICON_BTN_CLASS}
                                style={CARD_ICON_BTN_STYLE}
                                icon={<Copy className="size-3.5" />}
                                onClick={onCopy}
                            />
                        </Tooltip>
                    ) : (
                        <Tooltip title={t("common.download")} color={CARD_TOOLTIP_COLOR}>
                            <Button
                                size="small"
                                className={CARD_ICON_BTN_CLASS}
                                style={CARD_ICON_BTN_STYLE}
                                icon={<Download className="size-3.5" />}
                                onClick={onDownload}
                            />
                        </Tooltip>
                    )}
                    <Dropdown
                        trigger={["click"]}
                        placement="topRight"
                        open={menuOpen}
                        onOpenChange={setMenuOpen}
                        menu={{ items: moreMenuItems }}
                    >
                        <Button
                            size="small"
                            className={CARD_ICON_BTN_CLASS}
                            style={CARD_ICON_BTN_STYLE}
                            icon={<MoreHorizontal className="size-3.5" />}
                            aria-label={t("assets.moreActions", { defaultValue: "更多操作" })}
                        />
                    </Dropdown>
                </div>
            </div>
        </div>
    );
}

/** 资产详情灯箱（左图/视频右信息，纯文本自适应单栏，全显式深浅色适配）。 */
function AssetDetailDialog({
    asset,
    groupName,
    isDark,
    onClose,
    onCopy,
    onDownload,
    onUse,
    onEdit,
    onPrev,
    onNext,
}: {
    asset: Asset | null;
    groupName?: string;
    isDark: boolean;
    onClose: () => void;
    onCopy: (asset: Asset) => void;
    onDownload: (asset: Asset) => void;
    onUse: (asset: Asset) => void;
    onEdit: (asset: Asset) => void;
    onPrev?: () => void;
    onNext?: () => void;
}) {
    const { t } = useTranslation();
    const [resolvedMediaUrl, setResolvedMediaUrl] = useState("");

    useEffect(() => {
        if (!asset || asset.kind === "text") {
            setResolvedMediaUrl("");
            return;
        }
        let canceled = false;
        setResolvedMediaUrl(
            asset.kind === "video" ? resolveAssetDisplayVideoUrl(asset) : resolveAssetDisplayImageUrl(asset),
        );
        void resolveAssetOriginalUrl(asset).then((url) => {
            if (!canceled && url) setResolvedMediaUrl(url);
        });
        return () => {
            canceled = true;
        };
    }, [asset]);

    useEffect(() => {
        if (!asset || (!onPrev && !onNext)) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (isEditableElement(event.target)) return;
            if (event.key === "ArrowLeft" && onPrev) {
                event.preventDefault();
                onPrev();
            } else if (event.key === "ArrowRight" && onNext) {
                event.preventDefault();
                onNext();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [asset, onPrev, onNext]);

    const displayCover = asset ? resolveAssetDisplayImageUrl(asset) : "";
    const hasVisualStage = Boolean(asset && (asset.kind === "video" || displayCover || asset.kind === "image"));
    const mediaSrc = resolvedMediaUrl || displayCover;
    const savedPromptText =
        asset && asset.kind !== "text" && typeof asset.metadata?.prompt === "string" ? asset.metadata.prompt.trim() : "";

    const primaryBtnStyle = {
        backgroundColor: isDark ? "#f5f5f5" : "#171717",
        color: isDark ? "#171717" : "#fafafa",
    } as const;

    const secondaryBtnStyle = {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "#ffffff",
        border: isDark ? "1px solid rgba(255, 255, 255, 0.12)" : "1px solid rgba(0, 0, 0, 0.12)",
        color: isDark ? "#e5e5e5" : "#262626",
    } as const;

    return (
        <Modal
            title={null}
            open={Boolean(asset)}
            onCancel={onClose}
            footer={null}
            closable={false}
            width={hasVisualStage ? 880 : 560}
            centered
            destroyOnHidden
            styles={{
                container: { padding: 0, overflow: "hidden" },
                body: { padding: 0, overflow: "hidden" },
            }}
        >
            {asset ? (
                <div
                    className={cn(
                        "relative flex flex-col",
                        hasVisualStage ? "md:h-[min(82vh,600px)] md:flex-row" : "max-h-[82vh]",
                    )}
                >
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t("common.close")}
                        className="absolute right-3.5 top-3.5 z-20 grid size-8 cursor-pointer place-items-center rounded-[8px] backdrop-blur transition hover:opacity-85"
                        style={{
                            backgroundColor: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.06)",
                            color: isDark ? "#e5e5e5" : "#525252",
                        }}
                    >
                        <X className="size-4" />
                    </button>

                    {hasVisualStage ? (
                        <div
                            className="relative flex items-center justify-center p-4 md:w-[52%] md:shrink-0"
                            style={{
                                backgroundColor: isDark ? "#141416" : "#f2f2f3",
                                borderRight: isDark ? "1px solid rgba(255, 255, 255, 0.07)" : "1px solid rgba(0, 0, 0, 0.06)",
                            }}
                        >
                            {asset.kind === "video" ? (
                                mediaSrc ? (
                                    <video
                                        src={mediaSrc}
                                        controls
                                        className="max-h-[46vh] w-full rounded-xl bg-black md:max-h-[calc(min(82vh,600px)-48px)]"
                                    />
                                ) : (
                                    <div className="grid aspect-video w-full place-items-center rounded-xl bg-neutral-900 text-neutral-500">
                                        <Video className="size-10" />
                                    </div>
                                )
                            ) : mediaSrc ? (
                                <Image
                                    src={mediaSrc}
                                    alt={asset.title}
                                    className="max-h-[46vh] w-auto max-w-full rounded-xl object-contain md:max-h-[calc(min(82vh,600px)-48px)]"
                                    preview={{ mask: null }}
                                />
                            ) : (
                                <div
                                    className="grid aspect-square w-full max-w-xs place-items-center rounded-xl"
                                    style={{
                                        backgroundColor: isDark ? "#1c1c1f" : "#e5e5e5",
                                        color: isDark ? "#525252" : "#a3a3a3",
                                    }}
                                >
                                    <ImageIcon className="size-10" />
                                </div>
                            )}

                            {onPrev ? (
                                <button
                                    type="button"
                                    onClick={onPrev}
                                    aria-label={t("prompts.prevPrompt", { defaultValue: "上一条" })}
                                    className="absolute left-2 top-1/2 z-10 grid size-8 -translate-y-1/2 cursor-pointer place-items-center rounded-full bg-black/40 text-white backdrop-blur-sm transition hover:bg-black/65"
                                >
                                    <ChevronLeft className="size-4" />
                                </button>
                            ) : null}
                            {onNext ? (
                                <button
                                    type="button"
                                    onClick={onNext}
                                    aria-label={t("prompts.nextPrompt", { defaultValue: "下一条" })}
                                    className="absolute right-2 top-1/2 z-10 grid size-8 -translate-y-1/2 cursor-pointer place-items-center rounded-full bg-black/40 text-white backdrop-blur-sm transition hover:bg-black/65"
                                >
                                    <ChevronRight className="size-4" />
                                </button>
                            ) : null}
                        </div>
                    ) : null}

                    <div className="flex min-h-0 min-w-0 flex-1 flex-col p-6">
                        <div className="shrink-0 pr-8">
                            <h2
                                className="text-base font-semibold leading-snug"
                                style={{ color: isDark ? "#fafafa" : "#141414" }}
                            >
                                {asset.title || t("assets.untitled")}
                            </h2>
                            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                                <span
                                    className="rounded-md px-2 py-0.5 text-[11.5px] font-medium"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255, 255, 255, 0.09)" : "#efefef",
                                        color: isDark ? "#e5e5e5" : "#262626",
                                    }}
                                >
                                    {t(`assets.kinds.${asset.kind}`)}
                                </span>
                                {groupName ? (
                                    <span
                                        className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium"
                                        style={{
                                            backgroundColor: isDark ? "rgba(255, 255, 255, 0.07)" : "#f3f3f4",
                                            color: isDark ? "#d4d4d4" : "#525252",
                                        }}
                                    >
                                        <Folder className="size-3" />
                                        {groupName}
                                    </span>
                                ) : null}
                                {(asset.tags || []).map((tag) => (
                                    <span
                                        key={tag}
                                        className="rounded-md px-2 py-0.5 text-[11.5px]"
                                        style={{
                                            backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "#f5f5f6",
                                            color: isDark ? "#d4d4d4" : "#525252",
                                        }}
                                    >
                                        {tag}
                                    </span>
                                ))}
                            </div>
                        </div>

                        <div className="thin-scrollbar mt-4 min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
                            {asset.kind === "text" ? (
                                <div
                                    className="relative rounded-[8px] p-3.5"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255, 255, 255, 0.04)" : "#f8f8f9",
                                        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
                                    }}
                                >
                                    <Tooltip title={t("common.copy")}>
                                        <button
                                            type="button"
                                            onClick={() => onCopy(asset)}
                                            aria-label={t("common.copy")}
                                            className="absolute right-2.5 top-2.5 grid size-7 cursor-pointer place-items-center rounded-md transition hover:opacity-80"
                                            style={{ color: isDark ? "#a3a3a3" : "#737373" }}
                                        >
                                            <Copy className="size-3.5" />
                                        </button>
                                    </Tooltip>
                                    <p
                                        className="select-text whitespace-pre-wrap pr-8 text-[13.5px] leading-6"
                                        style={{ color: isDark ? "#e5e5e5" : "#262626" }}
                                    >
                                        {asset.data.content}
                                    </p>
                                </div>
                            ) : null}

                            {savedPromptText ? (
                                <div
                                    className="rounded-xl p-3 text-xs leading-5"
                                    style={{
                                        backgroundColor: isDark ? "rgba(255, 255, 255, 0.04)" : "#f8f8f9",
                                        border: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
                                        color: isDark ? "#d4d4d4" : "#525252",
                                    }}
                                >
                                    {savedPromptText}
                                </div>
                            ) : null}

                            {asset.kind === "image" && (asset.data.width || asset.data.bytes) ? (
                                <div className="text-xs tabular-nums" style={{ color: isDark ? "#737373" : "#a3a3a3" }}>
                                    {[
                                        asset.data.width && asset.data.height
                                            ? `${asset.data.width} × ${asset.data.height}`
                                            : "",
                                        formatBytes(asset.data.bytes),
                                        asset.data.mimeType,
                                    ]
                                        .filter(Boolean)
                                        .join(" · ")}
                                </div>
                            ) : asset.kind === "video" && asset.data.bytes ? (
                                <div className="text-xs tabular-nums" style={{ color: isDark ? "#737373" : "#a3a3a3" }}>
                                    {[formatBytes(asset.data.bytes), asset.data.mimeType].filter(Boolean).join(" · ")}
                                </div>
                            ) : null}

                            {asset.note ? (
                                <p className="text-[13px] leading-6" style={{ color: isDark ? "#a3a3a3" : "#666666" }}>
                                    {asset.note}
                                </p>
                            ) : null}
                        </div>

                        <div
                            className="mt-4 flex shrink-0 flex-wrap items-center gap-2 pt-4"
                            style={{
                                borderTop: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid rgba(0, 0, 0, 0.07)",
                            }}
                        >
                            {asset.kind === "text" || asset.kind === "image" ? (
                                <button
                                    type="button"
                                    onClick={() => onUse(asset)}
                                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition hover:opacity-90 active:scale-[0.98]"
                                    style={primaryBtnStyle}
                                >
                                    <Wand2 className="size-3.5" />
                                    <span>
                                        {asset.kind === "image"
                                            ? t("assets.sendToReference", { defaultValue: "作为参考图去生图" })
                                            : t("prompts.useToGenerate", { defaultValue: "去生图" })}
                                    </span>
                                </button>
                            ) : null}
                            {asset.kind === "text" ? (
                                <button
                                    type="button"
                                    onClick={() => onCopy(asset)}
                                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition hover:opacity-85 active:scale-[0.98]"
                                    style={secondaryBtnStyle}
                                >
                                    <Copy className="size-3.5" />
                                    <span>{t("assets.copyText")}</span>
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => onDownload(asset)}
                                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition hover:opacity-85 active:scale-[0.98]"
                                    style={asset.kind === "video" ? primaryBtnStyle : secondaryBtnStyle}
                                >
                                    <Download className="size-3.5" />
                                    <span>
                                        {asset.kind === "video" ? t("assets.downloadVideo") : t("assets.downloadImage")}
                                    </span>
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => onEdit(asset)}
                                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition hover:opacity-85 active:scale-[0.98]"
                                style={secondaryBtnStyle}
                            >
                                <PencilLine className="size-3.5" />
                                <span>{t("common.edit")}</span>
                            </button>
                        </div>
                    </div>
                </div>
            ) : null}
        </Modal>
    );
}

function assetSearchText(asset: Asset) {
    return [
        asset.title,
        asset.source || "",
        asset.note || "",
        (asset.tags || []).join(" "),
        asset.kind === "text" ? asset.data.content : asset.data.mimeType,
    ]
        .join(" ")
        .toLowerCase();
}

function AssetSection({
    isDark,
    title,
    count,
    collapsed = false,
    dropping = false,
    onToggleCollapse,
    onDragOver,
    onDragLeave,
    onDropItem,
    assets,
    renderCard,
}: {
    isDark: boolean;
    title?: string;
    count?: number;
    collapsed?: boolean;
    dropping?: boolean;
    onToggleCollapse?: () => void;
    onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
    onDragLeave?: () => void;
    onDropItem?: (event: DragEvent<HTMLDivElement>) => void;
    assets: Asset[];
    renderCard: (asset: Asset) => ReactNode;
}) {
    const [renderLimit, setRenderLimit] = useState(48);
    const loadMoreRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (collapsed || renderLimit >= assets.length) return;
        const sentinel = loadMoreRef.current;
        if (!sentinel || typeof IntersectionObserver !== "function") return;
        const io = new IntersectionObserver(
            (entries) => {
                if (entries.some((e) => e.isIntersecting)) {
                    setRenderLimit((prev) => Math.min(prev + 48, assets.length));
                }
            },
            { rootMargin: "0px 0px 400px 0px" },
        );
        io.observe(sentinel);
        return () => io.disconnect();
    }, [collapsed, renderLimit, assets.length]);

    const visibleAssets = assets.length > renderLimit ? assets.slice(0, renderLimit) : assets;

    return (
        <div className="mb-8" onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDropItem}>
            {title ? (
                <button
                    type="button"
                    onClick={onToggleCollapse}
                    className="-ml-2 mb-3 inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-semibold transition hover:opacity-85"
                    style={{
                        color: isDark ? "#f5f5f5" : "#171717",
                        boxShadow: dropping
                            ? isDark
                                ? "0 0 0 2px rgba(255,255,255,0.6)"
                                : "0 0 0 2px rgba(23,23,23,0.5)"
                            : undefined,
                    }}
                >
                    <ChevronRight
                        className={cn("size-3.5 transition-transform", !collapsed && "rotate-90")}
                        style={{ color: isDark ? "#737373" : "#a3a3a3" }}
                    />
                    <Folder className="size-3.5" style={{ color: isDark ? "#a3a3a3" : "#737373" }} />
                    <span>{title}</span>
                    {count !== undefined ? (
                        <span className="ml-0.5 text-xs font-medium tabular-nums opacity-55">{count}</span>
                    ) : null}
                </button>
            ) : null}
            {!collapsed ? (
                <>
                    <div className={MEDIA_CARD_GRID_CLASS}>
                        {visibleAssets.map((asset) => renderCard(asset))}
                    </div>
                    {renderLimit < assets.length ? <div ref={loadMoreRef} aria-hidden className="h-4" /> : null}
                </>
            ) : null}
        </div>
    );
}
