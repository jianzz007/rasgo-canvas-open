import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Input, Modal, Popconfirm, Popover, Tooltip } from "antd";
import {
    AlertTriangle,
    Check,
    ChevronDown,
    ChevronRight,
    Clapperboard,
    Copy,
    Film,
    GripVertical,
    LayoutGrid,
    LayoutList,
    LoaderCircle,
    LocateFixed,
    Lock,
    Maximize2,
    MessageSquareQuote,
    Play,
    Plus,
    RefreshCw,
    ScrollText,
    SlidersHorizontal,
    Sparkles,
    Square,
    Trash2,
    User,
    UserPlus,
    Video,
    Volume2,
    X,
} from "lucide-react";
import { nanoid } from "nanoid";

import { CreditSymbol } from "@/constant/credits";
import { StoryboardSplitView } from "@/components/canvas/storyboard-split-view";
import { getImageModelAspectItems, getImageModelResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import {
    SettingsAspectTile,
    SettingsNumberBox,
    SettingsOptionTile,
    SettingsSection,
    SettingsSegmented,
    SettingsSwitchRow,
    useSettingsPalette,
} from "@/components/settings-panel-primitives";
import { SlidingTabs } from "@/components/ui/sliding-tabs";
import { canvasThemes } from "@/lib/canvas-theme";
import { resolveEffectiveStoryboardVideoMode, type StoryboardVideoRefMode } from "@/lib/canvas/storyboard-video-mode";
import { thumbnailUrl } from "@/lib/canvas/thumbnail-url";
import { readSmartToolPrefs, sanitizeResolutionPref, writeSmartToolPrefs } from "@/lib/tools/smart-tools-prefs";
import { findCustomVideoModelSpec } from "@/lib/video/video-model-spec";
import { estimatePoints, estimateTextPoints, estimateVideoPoints, fetchPriceRules, type PriceRule } from "@/services/api/credits";
import { parseUserFeatures } from "@/services/api/auth";
import { buildApiUrl, effectiveImageResolution, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import type { CanvasNodeData, CanvasNodeMetadata, CanvasStoryboardRow } from "@/types/canvas";

const SHOT_SIZES = ["远景", "全景", "中景", "近景", "特写"] as const;
const CAMERA_MOVES = ["固定", "推", "拉", "摇", "移", "跟", "环绕"] as const;
const DURATIONS = [5, 10, 15] as const;
const FALLBACK_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4"] as const;
const FALLBACK_VIDEO_RESOLUTIONS = ["480p", "720p", "1080p"] as const;

function parseRatioPreview(ratio: string): { width: number; height: number } {
    const clean = ratio.trim().toLowerCase();
    if (clean === "auto" || clean === "adaptive") return { width: 12, height: 12 };
    const m = clean.match(/^(\d+)\s*[:x]\s*(\d+)$/);
    if (m) return { width: Math.max(1, Number(m[1])), height: Math.max(1, Number(m[2])) };
    return { width: 16, height: 9 };
}

function formatRatioLabel(ratio: string): string {
    const clean = ratio.trim().toLowerCase();
    if (clean === "auto" || clean === "adaptive") return "自动";
    return ratio;
}

type StoryboardView = "list" | "grid" | "screenplay";
type ParamTab = "image" | "video";

export type StoryboardFrameOverrides = { model?: string; resolution?: string; size?: string };
export type StoryboardVideoOverrides = {
    model?: string;
    vquality?: string;
    size?: string;
    videoRefMode?: StoryboardVideoRefMode;
    videoSeed?: string;
    videoMartialArts?: boolean;
    videoMotionSpeed?: string;
};

function rowHasContent(row: CanvasStoryboardRow): boolean {
    return Boolean(row.prompt?.trim() || row.dialogue?.trim() || row.frameUrl || row.videoUrl);
}

function renumberRows(rows: CanvasStoryboardRow[]): CanvasStoryboardRow[] {
    return rows.map((row, idx) => ({
        ...row,
        shotNumber: `S${String(idx + 1).padStart(2, "0")}`,
    }));
}

function estimateDialogueSec(dialogue: string | undefined): number {
    const clean = (dialogue || "").replace(/\s+/g, "").replace(/[，。！？、；：“”‘’（）()…—,.!?;:"'-]/g, "");
    if (!clean.length) return 0;
    return Math.ceil(clean.length / 3.5);
}

function nextFitDuration(estSec: number): (typeof DURATIONS)[number] {
    for (const d of DURATIONS) {
        if (d >= estSec) return d;
    }
    return 15;
}

function parseSplitShots(rawText: string): CanvasStoryboardRow[] {
    const stripped = rawText
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
    const start = stripped.indexOf("[");
    const end = stripped.lastIndexOf("]");
    if (start < 0 || end <= start) return [];
    const parsed = JSON.parse(stripped.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    const result: CanvasStoryboardRow[] = [];
    for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
        if (!prompt) continue;
        const rawSize = typeof item.shotSize === "string" ? item.shotSize.trim() : "";
        const shotSize = (SHOT_SIZES as readonly string[]).includes(rawSize) ? rawSize : "中景";
        const rawMove = typeof item.cameraMove === "string" ? item.cameraMove.trim() : "";
        const cameraMove = (CAMERA_MOVES as readonly string[]).includes(rawMove) ? rawMove : "固定";
        const rawDur = Number(item.durationSec);
        const durationSec = rawDur >= 13 ? 15 : rawDur >= 8 ? 10 : 5;
        result.push({
            id: `shot-${nanoid(6)}`,
            shotNumber: "S01",
            shotSize,
            cameraMove,
            durationSec,
            prompt,
            dialogue: typeof item.dialogue === "string" ? item.dialogue.trim() : "",
            characterNodeIds: [],
            frameStatus: "idle",
        });
    }
    return result;
}

export function StoryboardNodeContent({
    node,
    config,
    characterNodes,
    onMissingConfig,
    onConfigChange,
    onRunFrames,
    onRunVideos,
    onOpenShortFilm,
    onFocusNode,
    onPreviewImages,
    hideHeaderActions = false,
    layout = "table",
}: {
    node: CanvasNodeData;
    config?: AiConfig;
    characterNodes: CanvasNodeData[];
    onMissingConfig?: () => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onRunFrames: (nodeId: string, rowIds?: string[], overrides?: StoryboardFrameOverrides, signal?: AbortSignal) => void;
    onRunVideos: (nodeId: string, rowIds?: string[], overrides?: StoryboardVideoOverrides, signal?: AbortSignal) => void;
    onOpenShortFilm: (storyboardNodeId: string) => void;
    onFocusNode?: (nodeId: string) => void;
    onPreviewImages?: (items: Array<{ src: string; alt?: string }>, current: number) => void;
    /** 在 /studio 内嵌使用时隐藏重复的「AI 拆镜 / 合成短片」按钮 */
    hideHeaderActions?: boolean;
    /** 分镜主视图形态：画布保持紧凑 table，成片工坊启用左右大视口 split */
    layout?: "table" | "split";
}) {
    const { message } = App.useApp();
    const p = useSettingsPalette();
    const colorTheme = useThemeStore((state) => state.theme);
    const isDark = colorTheme === "dark";
    const theme = canvasThemes[colorTheme];
    const creditsEnabled = useSettingsStore((state) => state.settings?.creditsEnabled !== false);
    const creditsBalance = useUserStore((state) => state.user?.credits ?? 0);
    const currentUser = useUserStore((state) => state.user);
    const userFeatures = useMemo(
        () => parseUserFeatures(currentUser?.features, currentUser?.serverRole),
        [currentUser?.features, currentUser?.serverRole],
    );

    const [viewMode, setViewMode] = useState<StoryboardView>("list");
    const [activeSplitRowId, setActiveSplitRowId] = useState<string>("");
    const [selectedRowIds, setSelectedRowIds] = useState<string[]>([]);
    const [dragRowId, setDragRowId] = useState<string | null>(null);
    const [dragOverRowId, setDragOverRowId] = useState<string | null>(null);
    const [mediaModeByRow, setMediaModeByRow] = useState<Record<string, "frame" | "video">>({});
    const [playingRowId, setPlayingRowId] = useState<string | null>(null);
    const [zoomVideo, setZoomVideo] = useState<{ url: string; title: string } | null>(null);
    const [priceRules, setPriceRules] = useState<PriceRule[]>([]);

    // 模型与参数（持久化于 smart_tools_prefs.storyboard；模型直接在底栏用官方 ModelPicker 切换，参数收进轻 Popover）
    const [paramsOpen, setParamsOpen] = useState(false);
    const [paramsTab, setParamsTab] = useState<ParamTab>("image");
    const [imgModel, setImgModel] = useState<string>(() => readSmartToolPrefs("storyboard").imageModel || config?.imageModel || config?.model || "");
    const [imgResolution, setImgResolution] = useState<string>(() => sanitizeResolutionPref(readSmartToolPrefs("storyboard").imageResolution) || "auto");
    const [imgRatio, setImgRatio] = useState<string>(() => readSmartToolPrefs("storyboard").imageRatio || node.metadata?.size || "16:9");
    const [vidModel, setVidModel] = useState<string>(() => readSmartToolPrefs("storyboard").videoModel || config?.videoModel || "");
    const [vidResolution, setVidResolution] = useState<string>(() => readSmartToolPrefs("storyboard").videoResolution || config?.vquality || "720p");
    const [vidRatio, setVidRatio] = useState<string>(() => readSmartToolPrefs("storyboard").videoRatio || "16:9");
    // 分镜生视频默认独立为「首帧锁定」(fl)，不继承画布多图参考的全局偏好
    const [vidRefMode, setVidRefMode] = useState<StoryboardVideoRefMode>(() => (readSmartToolPrefs("storyboard").videoRefMode === "ref" ? "ref" : "fl"));
    const [vidSeed, setVidSeed] = useState<string>(() => readSmartToolPrefs("storyboard").videoSeed || "-1");
    const [vidMartialArts, setVidMartialArts] = useState<boolean>(() => Boolean(readSmartToolPrefs("storyboard").videoMartialArts));
    const [vidMotionSpeed, setVidMotionSpeed] = useState<string>(() => readSmartToolPrefs("storyboard").videoMotionSpeed || "1");
    const [vidAdvancedOpen, setVidAdvancedOpen] = useState(false);

    // 可取消 AbortController（支持整批与单镜取消）
    const frameBatchAbortRef = useRef<AbortController | null>(null);
    const videoBatchAbortRef = useRef<AbortController | null>(null);
    const rowFrameAbortsRef = useRef<Map<string, AbortController>>(new Map());
    const rowVideoAbortsRef = useRef<Map<string, AbortController>>(new Map());

    // AI 剧本拆镜弹窗
    const [splitOpen, setSplitOpen] = useState(false);
    const [scriptDraft, setScriptDraft] = useState("");
    const [splitMode, setSplitMode] = useState<"append" | "replace">("append");
    const [splitModel, setSplitModel] = useState<string>(() => readSmartToolPrefs("storyboard").chatModel || config?.model || "");
    const [splitting, setSplitting] = useState(false);
    const [splitElapsedSec, setSplitElapsedSec] = useState(1);

    useEffect(() => {
        if (!splitting) {
            setSplitElapsedSec(1);
            return;
        }
        const startedAt = Date.now();
        setSplitElapsedSec(1);
        const timer = window.setInterval(() => {
            setSplitElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000) + 1));
        }, 500);
        return () => window.clearInterval(timer);
    }, [splitting]);
    const splitAbortRef = useRef<AbortController | null>(null);

    useEffect(() => {
        if (!creditsEnabled) return;
        let cancelled = false;
        void fetchPriceRules()
            .then((rules) => {
                if (!cancelled) setPriceRules(rules);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [creditsEnabled]);

    useEffect(() => {
        if (!splitOpen) return;
        const prefs = readSmartToolPrefs("storyboard");
        setSplitModel(prefs.chatModel || config?.model || "");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [splitOpen]);

    // 注意：组件卸载（如 /studio 切换步骤、画布节点虚拟化/关闭）绝不能自动 abort 正在跑的生图/生视频任务！
    // 否则上游已扣费但前端切断轮询丢结果。仅允许用户显式点击「取消」按钮触发 abort。

    const rows: CanvasStoryboardRow[] = node.metadata?.storyboardRows || [];
    const sceneTitle = node.metadata?.storyboardScene || "";
    const totalDuration = useMemo(() => rows.reduce((sum, r) => sum + (Number(r.durationSec) || 5), 0), [rows]);

    // 当前有效模型与参数
    const effectiveImgModel = imgModel || config?.imageModel || config?.model || "";
    const imgResOptions = useMemo(() => (config ? getImageModelResolutionOptions(config, effectiveImgModel) : null), [config, effectiveImgModel]);
    const activeImgRes = config ? effectiveImageResolution(config, effectiveImgModel, imgResolution) : imgResolution === "8k" ? "4k" : imgResolution;
    const imgAspectOptions = useMemo(() => {
        const items = config ? getImageModelAspectItems(config, effectiveImgModel) : [];
        return items.length ? items.map((i) => i.value) : [...FALLBACK_RATIOS];
    }, [config, effectiveImgModel]);
    const activeImgRatio = imgAspectOptions.includes(imgRatio) ? imgRatio : imgAspectOptions[0] || "16:9";

    const effectiveVidModel = vidModel || config?.videoModel || "";
    const vidSpec = useMemo(
        () => (effectiveVidModel ? findCustomVideoModelSpec(config?.channels, effectiveVidModel) : null),
        [config?.channels, effectiveVidModel],
    );
    const vidResOptions = useMemo(() => {
        if (vidSpec) return vidSpec.resolutions && vidSpec.resolutions.length ? vidSpec.resolutions : null;
        return [...FALLBACK_VIDEO_RESOLUTIONS];
    }, [vidSpec]);
    const activeVidRes = vidResOptions ? (vidResOptions.includes(vidResolution) ? vidResolution : vidResOptions[0]) : "";
    const vidRatioOptions = useMemo(() => (vidSpec?.ratios?.length ? vidSpec.ratios : [...FALLBACK_RATIOS]), [vidSpec]);
    const activeVidRatio = vidRatioOptions.includes(vidRatio) ? vidRatio : vidRatioOptions[0] || "16:9";

    // 目标镜次与积分预估
    const validSelected = useMemo(() => selectedRowIds.filter((id) => rows.some((r) => r.id === id)), [rows, selectedRowIds]);
    const targetFrameRows = useMemo(
        () => rows.filter((r) => (validSelected.length ? validSelected.includes(r.id) : true) && r.prompt.trim()),
        [rows, validSelected],
    );
    const targetVideoRows = useMemo(
        () => rows.filter((r) => (validSelected.length ? validSelected.includes(r.id) : true) && Boolean(r.frameNodeId && r.frameUrl)),
        [rows, validSelected],
    );
    const singleFramePoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveImgModel) return null;
        return estimatePoints(priceRules, effectiveImgModel, activeImgRes || "auto");
    }, [creditsEnabled, priceRules, effectiveImgModel, activeImgRes]);
    const totalFramePoints = singleFramePoints != null ? singleFramePoints * targetFrameRows.length : null;
    const frameInsufficient = totalFramePoints != null && totalFramePoints > 0 && creditsBalance < totalFramePoints;

    const totalVideoPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveVidModel || !targetVideoRows.length) return null;
        return targetVideoRows.reduce(
            (sum, r) => sum + estimateVideoPoints(priceRules, effectiveVidModel, activeVidRes || undefined, r.durationSec || 5),
            0,
        );
    }, [creditsEnabled, priceRules, effectiveVidModel, activeVidRes, targetVideoRows]);
    const videoInsufficient = totalVideoPoints != null && totalVideoPoints > 0 && creditsBalance < totalVideoPoints;

    const effectiveSplitModel = splitModel || config?.model || "";
    const splitPoints = useMemo(() => {
        if (!creditsEnabled || !priceRules.length || !effectiveSplitModel) return null;
        return estimateTextPoints(priceRules, effectiveSplitModel);
    }, [creditsEnabled, priceRules, effectiveSplitModel]);
    const splitInsufficient = splitPoints != null && splitPoints > 0 && creditsBalance < splitPoints;

    const readyFrameIds = rows.map((r) => r.frameNodeId).filter((id): id is string => Boolean(id));
    const composableCount = rows.filter((r) => Boolean(r.videoUrl || r.frameUrl)).length;
    const loadingFrames = rows.some((r) => r.frameStatus === "loading");
    const loadingVideos = rows.some((r) => r.videoStatus === "loading");
    // 严格区分：gateway::h3_video 是云端网关路由，绝不能按模型名子串误判为本地可取消！
    const normalizedVidModel = String(effectiveVidModel || "").trim().toLowerCase();
    const canCancelVideo =
        Boolean(normalizedVidModel) &&
        !normalizedVidModel.startsWith("gateway::") &&
        (normalizedVidModel.startsWith("local-comfyui::") || normalizedVidModel.startsWith("comfy-video-"));

    const panelBg = isDark ? "rgba(255,255,255,0.042)" : "#f6f7f9";
    const subtleBtnBg = isDark ? "rgba(255,255,255,0.08)" : "#eceef2";
    const inputBg = isDark ? "rgba(0,0,0,0.26)" : "#ffffff";

    // 仅挂在具体交互控件上，保留顶栏空白与节点边缘可拖拽
    const stopDrag = {
        "data-canvas-no-zoom": true,
        onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
        onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
    };

    const persistParams = (patch: Parameters<typeof writeSmartToolPrefs<"storyboard">>[1]) => {
        writeSmartToolPrefs("storyboard", patch);
    };

    const updateRows = (nextRows: CanvasStoryboardRow[]) => {
        onConfigChange(node.id, { storyboardRows: nextRows });
    };

    const addRow = () => {
        updateRows(
            renumberRows([
                ...rows,
                {
                    id: `shot-${nanoid(6)}`,
                    shotNumber: `S${String(rows.length + 1).padStart(2, "0")}`,
                    shotSize: "中景",
                    cameraMove: "固定",
                    durationSec: 5,
                    prompt: "",
                    dialogue: "",
                    characterNodeIds: [],
                    frameStatus: "idle",
                },
            ]),
        );
    };

    const duplicateRow = (rowId: string) => {
        const idx = rows.findIndex((r) => r.id === rowId);
        if (idx < 0) return;
        const src = rows[idx];
        const copy: CanvasStoryboardRow = {
            ...src,
            id: `shot-${nanoid(6)}`,
            frameStatus: "idle",
            frameNodeId: undefined,
            frameUrl: undefined,
            videoStatus: "idle",
            videoNodeId: undefined,
            videoUrl: undefined,
            videoStorageKey: undefined,
        };
        const next = [...rows];
        next.splice(idx + 1, 0, copy);
        updateRows(renumberRows(next));
    };

    const updateRow = (rowId: string, patch: Partial<CanvasStoryboardRow>) => {
        updateRows(rows.map((r) => (r.id === rowId ? { ...r, ...patch } : r)));
    };

    const removeRow = (rowId: string) => {
        if (rows.length <= 1) return;
        setSelectedRowIds((prev) => prev.filter((id) => id !== rowId));
        updateRows(renumberRows(rows.filter((r) => r.id !== rowId)));
    };

    const toggleSelectRow = (rowId: string) => {
        setSelectedRowIds((prev) => (prev.includes(rowId) ? prev.filter((id) => id !== rowId) : [...prev, rowId]));
    };

    const reorderRows = (sourceId: string, targetId: string) => {
        if (!sourceId || !targetId || sourceId === targetId) return;
        const fromIdx = rows.findIndex((r) => r.id === sourceId);
        const toIdx = rows.findIndex((r) => r.id === targetId);
        if (fromIdx < 0 || toIdx < 0) return;
        const next = [...rows];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        updateRows(renumberRows(next));
    };

    const toggleCharacter = (row: CanvasStoryboardRow, charId: string) => {
        const current = row.characterNodeIds || [];
        const next = current.includes(charId) ? current.filter((id) => id !== charId) : [...current, charId];
        updateRow(row.id, { characterNodeIds: next });
    };

    // 可取消的生首帧触发器
    const triggerRunFrames = (rowIds?: string[]) => {
        if (!effectiveImgModel) {
            message.warning("请先在底栏选择生图模型");
            return;
        }
        if (frameInsufficient && !rowIds?.length) {
            message.warning(`积分不足：本次需 ${totalFramePoints} 积分，可用 ${creditsBalance}`);
            return;
        }
        const overrides: StoryboardFrameOverrides = {
            model: effectiveImgModel,
            ...(activeImgRes ? { resolution: activeImgRes } : {}),
            size: activeImgRatio,
        };
        if (rowIds?.length === 1) {
            const rid = rowIds[0];
            rowFrameAbortsRef.current.get(rid)?.abort();
            const c = new AbortController();
            rowFrameAbortsRef.current.set(rid, c);
            onRunFrames(node.id, rowIds, overrides, c.signal);
        } else {
            frameBatchAbortRef.current?.abort();
            const c = new AbortController();
            frameBatchAbortRef.current = c;
            onRunFrames(node.id, rowIds, overrides, c.signal);
        }
    };

    const cancelFrames = (rowId?: string) => {
        if (rowId) {
            rowFrameAbortsRef.current.get(rowId)?.abort();
            rowFrameAbortsRef.current.delete(rowId);
            frameBatchAbortRef.current?.abort();
            const row = rows.find((r) => r.id === rowId);
            if (row?.frameStatus === "loading") {
                updateRow(rowId, { frameStatus: row.frameUrl ? "success" : "idle" });
            }
            message.info(`已取消 ${row?.shotNumber || ""} 首帧生成`);
            return;
        }
        frameBatchAbortRef.current?.abort();
        frameBatchAbortRef.current = null;
        rowFrameAbortsRef.current.forEach((c) => c.abort());
        rowFrameAbortsRef.current.clear();
        updateRows(rows.map((r) => (r.frameStatus === "loading" ? { ...r, frameStatus: r.frameUrl ? "success" : "idle" } : r)));
        message.info("已取消首帧生成");
    };

    // 可取消的生视频触发器
    const triggerRunVideos = (rowIds?: string[]) => {
        if (!effectiveVidModel) {
            message.warning("请先在底栏选择视频模型");
            return;
        }
        if (videoInsufficient && !rowIds?.length) {
            message.warning(`积分不足：本次需 ${totalVideoPoints} 积分，可用 ${creditsBalance}`);
            return;
        }
        const overrides: StoryboardVideoOverrides = {
            model: effectiveVidModel,
            ...(activeVidRes ? { vquality: activeVidRes } : {}),
            size: activeVidRatio,
            videoRefMode: vidRefMode,
            videoSeed: vidSeed,
            videoMartialArts: vidMartialArts,
            videoMotionSpeed: vidMotionSpeed,
        };
        if (rowIds?.length === 1) {
            const rid = rowIds[0];
            rowVideoAbortsRef.current.get(rid)?.abort();
            const c = new AbortController();
            rowVideoAbortsRef.current.set(rid, c);
            onRunVideos(node.id, rowIds, overrides, c.signal);
        } else {
            videoBatchAbortRef.current?.abort();
            const c = new AbortController();
            videoBatchAbortRef.current = c;
            onRunVideos(node.id, rowIds, overrides, c.signal);
        }
    };

    const cancelVideos = (rowId?: string) => {
        if (rowId) {
            rowVideoAbortsRef.current.get(rowId)?.abort();
            rowVideoAbortsRef.current.delete(rowId);
            videoBatchAbortRef.current?.abort();
            const row = rows.find((r) => r.id === rowId);
            if (row?.videoStatus === "loading") {
                updateRow(rowId, { videoStatus: row.videoUrl ? "success" : "idle" });
            }
            message.info(`已取消 ${row?.shotNumber || ""} 视频生成`);
            return;
        }
        videoBatchAbortRef.current?.abort();
        videoBatchAbortRef.current = null;
        rowVideoAbortsRef.current.forEach((c) => c.abort());
        rowVideoAbortsRef.current.clear();
        updateRows(rows.map((r) => (r.videoStatus === "loading" ? { ...r, videoStatus: r.videoUrl ? "success" : "idle" } : r)));
        message.info("已取消视频生成");
    };

    const previewItems = useMemo(
        () =>
            rows
                .filter((r) => Boolean(r.frameUrl))
                .map((r) => ({ src: r.frameUrl!, alt: `${r.shotNumber} · ${r.shotSize}` })),
        [rows],
    );

    const openFramePreview = (row: CanvasStoryboardRow) => {
        if (!row.frameUrl) return;
        if (onPreviewImages && previewItems.length) {
            const idx = previewItems.findIndex((i) => i.src === row.frameUrl);
            onPreviewImages(previewItems, idx >= 0 ? idx : 0);
        } else if (row.frameNodeId) {
            onFocusNode?.(row.frameNodeId);
        }
    };

    const handleSplitModelChange = (next: string) => {
        setSplitModel(next);
        persistParams({ chatModel: next });
    };

    const handleCancelSplit = () => {
        splitAbortRef.current?.abort();
        splitAbortRef.current = null;
        setSplitting(false);
    };

    const handleRunAiSplit = async () => {
        if (!config) {
            onMissingConfig?.();
            return;
        }
        const model = splitModel || config.model || "";
        if (!model) {
            onMissingConfig?.();
            return;
        }
        if (!scriptDraft.trim()) {
            message.warning("请先粘贴故事或脚本片段");
            return;
        }
        splitAbortRef.current?.abort();
        const controller = new AbortController();
        splitAbortRef.current = controller;
        setSplitting(true);
        try {
            const reqCfg = resolveModelRequestConfig(config, model);
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (reqCfg.apiKey) headers.Authorization = `Bearer ${reqCfg.apiKey}`;
            const resp = await fetch(buildApiUrl(reqCfg.baseUrl, "/chat/completions"), {
                method: "POST",
                headers,
                credentials: "include",
                signal: controller.signal,
                body: JSON.stringify({
                    model: reqCfg.model,
                    stream: false,
                    messages: [
                        {
                            role: "system",
                            content: [
                                "你是资深分镜导演。把用户的剧本/故事拆解为 3–8 个可执行镜头的 JSON 数组，仅输出纯 JSON 数组，不要任何解释或 markdown。",
                                `每个对象严格包含：shotSize（${SHOT_SIZES.join("/")}）、cameraMove（${CAMERA_MOVES.join("/")}）、durationSec（5/10/15）、prompt（中文画面描述，含主体动作/构图/光影）、dialogue（台词或旁白，无则空字符串）。`,
                            ].join("\n"),
                        },
                        { role: "user", content: scriptDraft.trim() },
                    ],
                }),
            });
            if (!resp.ok) throw new Error(`拆镜请求失败（${resp.status}）`);
            const data = await resp.json();
            const content: string = data?.choices?.[0]?.message?.content || "";
            const nextShots = parseSplitShots(content);
            if (!nextShots.length) throw new Error("未解析出有效分镜，请重试");
            const hasExistingContent = rows.some((r) => rowHasContent(r));
            const merged = splitMode === "replace" || !hasExistingContent ? nextShots : [...rows, ...nextShots];
            updateRows(renumberRows(merged));
            setSplitOpen(false);
            setScriptDraft("");
            message.success(`已拆出 ${nextShots.length} 个镜次`);
        } catch (err) {
            if (controller.signal.aborted || (err instanceof Error && /abort|cancel/i.test(`${err.name} ${err.message}`))) {
                return;
            }
            message.error(err instanceof Error ? err.message : "AI 拆镜失败");
        } finally {
            if (splitAbortRef.current === controller) {
                splitAbortRef.current = null;
                setSplitting(false);
            }
        }
    };

    const renderMediaSlot = (row: CanvasStoryboardRow, aspectClass: string, radius = 9) => {
        const isFrameBusy = row.frameStatus === "loading";
        const isVideoBusy = row.videoStatus === "loading";
        const hasVideo = Boolean(row.videoUrl);
        const mode = hasVideo ? mediaModeByRow[row.id] || "frame" : "frame";
        const isPlaying = playingRowId === row.id && hasVideo;

        return (
            <div
                className={`group/frame relative overflow-hidden ${aspectClass}`}
                style={{
                    borderRadius: radius,
                    clipPath: `inset(0 round ${radius}px)`,
                    background: isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.045)",
                    border: `1px solid ${isDark ? "rgba(255,255,255,0.065)" : "rgba(0,0,0,0.06)"}`,
                }}
            >
                {isFrameBusy ? (
                    <div
                        className="flex size-full flex-col items-center justify-center gap-2"
                        style={{ background: isDark ? "rgba(15,15,18,0.65)" : "rgba(244,244,246,0.92)" }}
                    >
                        <LoaderCircle className="size-4 animate-spin opacity-80" />
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                cancelFrames(row.id);
                            }}
                            className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[10px] font-medium transition hover:opacity-95"
                            style={{ backgroundColor: "rgba(220,38,38,0.88)", color: "#fff" }}
                        >
                            <Square className="size-2 fill-current" />
                            <span>取消</span>
                        </button>
                    </div>
                ) : mode === "video" && row.videoUrl ? (
                    isPlaying ? (
                        <video
                            src={row.videoUrl}
                            controls
                            autoPlay
                            playsInline
                            onEnded={() => setPlayingRowId(null)}
                            className="size-full object-cover"
                            style={{ borderRadius: radius - 1, colorScheme: isDark ? "dark" : "light" }}
                        />
                    ) : (
                        <button
                            type="button"
                            onClick={() => setPlayingRowId(row.id)}
                            className="relative flex size-full cursor-pointer items-center justify-center"
                        >
                            <video src={row.videoUrl} muted playsInline className="size-full object-cover" style={{ borderRadius: radius - 1 }} />
                            <span
                                className="absolute inset-0 flex items-center justify-center transition"
                                style={{ backgroundColor: "rgba(10,10,12,0.28)" }}
                            >
                                <span
                                    className="grid size-9 place-items-center rounded-full backdrop-blur-md"
                                    style={{ backgroundColor: "rgba(15,15,18,0.78)", color: "#fff", border: "1px solid rgba(255,255,255,0.2)" }}
                                >
                                    <Play className="ml-0.5 size-3.5 fill-current" />
                                </span>
                            </span>
                        </button>
                    )
                ) : row.frameUrl ? (
                    <button type="button" onClick={() => openFramePreview(row)} className="size-full cursor-zoom-in">
                        <img
                            src={thumbnailUrl(row.frameUrl)}
                            alt={row.shotNumber}
                            draggable={false}
                            className="size-full object-cover"
                            style={{ borderRadius: radius - 1 }}
                        />
                    </button>
                ) : (
                    <button
                        type="button"
                        disabled={!row.prompt.trim()}
                        onClick={() => triggerRunFrames([row.id])}
                        className="flex size-full cursor-pointer flex-col items-center justify-center gap-1 transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
                        style={{ color: isDark ? "rgba(255,255,255,0.58)" : "rgba(0,0,0,0.45)" }}
                    >
                        <Clapperboard className="size-4.5 stroke-[1.6]" />
                        <span className="text-[10.5px] font-medium">首帧</span>
                    </button>
                )}

                {/* 左上角镜号 */}
                <span
                    className="pointer-events-none absolute left-1.5 top-1.5 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none backdrop-blur-md"
                    style={{ backgroundColor: "rgba(15,15,18,0.72)", color: "#f5f5f5" }}
                >
                    {row.shotNumber}
                </span>

                {/* 右上角视频就绪切换 / 生成中状态（仅本地模型可取消） / 失败徽标 */}
                {isVideoBusy ? (
                    canCancelVideo ? (
                        <Tooltip title="取消本地视频生成">
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    cancelVideos(row.id);
                                }}
                                className="absolute right-1.5 top-1.5 inline-flex h-5 cursor-pointer items-center gap-1 rounded-full px-2 text-[10px] font-medium backdrop-blur-md transition hover:opacity-95"
                                style={{ backgroundColor: "rgba(220,38,38,0.88)", color: "#ffffff" }}
                            >
                                <LoaderCircle className="size-2.5 animate-spin" />
                                <span>取消</span>
                            </button>
                        </Tooltip>
                    ) : (
                        <Tooltip title="生成中无法取消，失败自动退积分">
                            <span
                                className="absolute right-1.5 top-1.5 inline-flex h-5 items-center gap-1 rounded-full px-2 text-[10px] font-medium backdrop-blur-md"
                                style={{ backgroundColor: "rgba(15,15,18,0.74)", color: "#ffffff" }}
                            >
                                <LoaderCircle className="size-2.5 animate-spin" />
                                <span>生成中</span>
                            </span>
                        </Tooltip>
                    )
                ) : hasVideo && !isFrameBusy ? (
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            setPlayingRowId(null);
                            setMediaModeByRow((prev) => ({ ...prev, [row.id]: mode === "video" ? "frame" : "video" }));
                        }}
                        className="absolute right-1.5 top-1.5 inline-flex h-5 cursor-pointer items-center gap-1 rounded-full px-2 text-[10px] font-medium backdrop-blur-md transition hover:opacity-95"
                        style={{
                            backgroundColor: mode === "video" ? "rgba(16,185,129,0.88)" : "rgba(15,15,18,0.72)",
                            border: "1px solid rgba(255,255,255,0.16)",
                            color: "#ffffff",
                        }}
                    >
                        <Play className="size-2.5 fill-current" />
                        <span>{mode === "video" ? "视频" : "看片"}</span>
                    </button>
                ) : !isFrameBusy && (row.videoStatus === "error" || row.frameStatus === "error") ? (
                    <span
                        className="pointer-events-none absolute right-1.5 top-1.5 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium backdrop-blur-md"
                        style={{ backgroundColor: "rgba(220,38,38,0.88)", color: "#ffffff" }}
                    >
                        失败
                    </span>
                ) : null}

                {/* 右下角悬浮放大视频 / 定位 / 重绘 */}
                {(row.frameUrl || row.videoUrl) && !isFrameBusy ? (
                    <div className={`absolute bottom-1.5 right-1.5 flex items-center gap-1 transition ${isPlaying ? "opacity-85 hover:opacity-100" : "opacity-0 group-hover/frame:opacity-100"}`}>
                        {row.videoUrl ? (
                            <button
                                type="button"
                                aria-label="放大查看视频"
                                title="放大播放"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setPlayingRowId(null);
                                    setZoomVideo({ url: row.videoUrl!, title: `${row.shotNumber} · ${row.shotSize}` });
                                }}
                                className="grid size-6 cursor-pointer place-items-center rounded-md backdrop-blur-md transition hover:opacity-95"
                                style={{ backgroundColor: "rgba(15,15,18,0.78)", color: "#f5f5f5" }}
                            >
                                <Maximize2 className="size-3" />
                            </button>
                        ) : null}
                        {onFocusNode && row.frameNodeId && !isPlaying ? (
                            <button
                                type="button"
                                aria-label="定位节点"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onFocusNode(mode === "video" && row.videoNodeId ? row.videoNodeId : row.frameNodeId!);
                                }}
                                className="grid size-6 cursor-pointer place-items-center rounded-md backdrop-blur-md transition hover:opacity-95"
                                style={{ backgroundColor: "rgba(15,15,18,0.76)", color: "#f5f5f5" }}
                            >
                                <LocateFixed className="size-3" />
                            </button>
                        ) : null}
                        {!isPlaying ? (
                            <button
                                type="button"
                                aria-label="重绘首帧"
                                disabled={!row.prompt.trim()}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    triggerRunFrames([row.id]);
                                }}
                                className="grid size-6 cursor-pointer place-items-center rounded-md backdrop-blur-md transition hover:opacity-95 disabled:opacity-30"
                                style={{ backgroundColor: "rgba(15,15,18,0.76)", color: "#f5f5f5" }}
                            >
                                <RefreshCw className="size-3" />
                            </button>
                        ) : null}
                    </div>
                ) : null}
            </div>
        );
    };

    const renderCharacterPicker = (row: CanvasStoryboardRow, compact = false) => {
        const boundIds = row.characterNodeIds || [];
        const boundNodes = characterNodes.filter((c) => boundIds.includes(c.id));

        const popoverContent = (
            <div {...stopDrag} className="w-[196px] space-y-1">
                {characterNodes.length === 0 ? (
                    <div className="px-2 py-2 text-center text-xs" style={{ color: p.muted }}>
                        画布暂无角色卡
                    </div>
                ) : (
                    characterNodes.map((c) => {
                        const active = boundIds.includes(c.id);
                        const profile = c.metadata?.characterProfile;
                        const charName = profile?.name || c.title || "角色";
                        const avatarUrl = profile?.images?.[0]?.url;
                        const roleText = profile?.roleType === "scene" ? "场景" : profile?.roleType === "prop" ? "道具" : "角色";
                        return (
                            <button
                                key={c.id}
                                type="button"
                                onClick={() => toggleCharacter(row, c.id)}
                                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-left transition hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                            >
                                <span className="flex min-w-0 items-center gap-2">
                                    {avatarUrl ? (
                                        <img src={thumbnailUrl(avatarUrl)} alt="" className="size-6 shrink-0 rounded-full object-cover object-top" />
                                    ) : (
                                        <span className="grid size-6 shrink-0 place-items-center rounded-full" style={{ backgroundColor: subtleBtnBg, color: p.muted }}>
                                            <User className="size-3.5" />
                                        </span>
                                    )}
                                    <span className="min-w-0">
                                        <span className="block truncate text-xs font-medium" style={{ color: p.text }}>
                                            {charName}
                                        </span>
                                        <span className="block text-[10px]" style={{ color: p.faint }}>
                                            {roleText}
                                            {profile?.voiceUrl ? " · 已配音" : ""}
                                        </span>
                                    </span>
                                </span>
                                <span
                                    className="grid size-4 shrink-0 place-items-center rounded-full transition"
                                    style={{
                                        backgroundColor: active ? (isDark ? "#fafafa" : "#171717") : "transparent",
                                        border: active ? "none" : `1px solid ${p.divider}`,
                                        color: active ? (isDark ? "#171717" : "#ffffff") : "transparent",
                                    }}
                                >
                                    <Check className="size-2.5 stroke-[3]" />
                                </span>
                            </button>
                        );
                    })
                )}
            </div>
        );

        if (compact) {
            return (
                <Popover trigger="click" placement="bottomRight" content={popoverContent}>
                    <button
                        type="button"
                        aria-label="选择角色"
                        className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-full px-1.5 transition hover:opacity-90"
                        style={{
                            backgroundColor: boundNodes.length ? (isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)") : "transparent",
                            border: boundNodes.length ? "none" : `1px dashed ${isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.18)"}`,
                            color: p.muted,
                        }}
                    >
                        {boundNodes.length ? (
                            <>
                                <span className="flex -space-x-1.5">
                                    {boundNodes.slice(0, 3).map((c) => {
                                        const avatarUrl = c.metadata?.characterProfile?.images?.[0]?.url;
                                        return avatarUrl ? (
                                            <img
                                                key={c.id}
                                                src={thumbnailUrl(avatarUrl)}
                                                alt=""
                                                className="size-4 rounded-full object-cover object-top ring-1 ring-black/40"
                                            />
                                        ) : (
                                            <span
                                                key={c.id}
                                                className="grid size-4 place-items-center rounded-full ring-1 ring-black/30"
                                                style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                            >
                                                <User className="size-2.5" />
                                            </span>
                                        );
                                    })}
                                </span>
                                <span className="max-w-[52px] truncate text-[10px] font-medium" style={{ color: p.text }}>
                                    {boundNodes.length === 1
                                        ? boundNodes[0].metadata?.characterProfile?.name || boundNodes[0].title || "角色"
                                        : `${boundNodes.length}人`}
                                </span>
                            </>
                        ) : (
                            <>
                                <UserPlus className="size-2.5" />
                                <span className="text-[10px] font-medium">角色</span>
                            </>
                        )}
                    </button>
                </Popover>
            );
        }

        return (
            <div className="flex flex-wrap items-center gap-1 pl-0.5">
                {boundNodes.map((c) => {
                    const charName = c.metadata?.characterProfile?.name || c.title || "角色";
                    const avatarUrl = c.metadata?.characterProfile?.images?.[0]?.url;
                    return (
                        <button
                            key={c.id}
                            type="button"
                            onClick={() => toggleCharacter(row, c.id)}
                            className="group/char inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-medium transition hover:opacity-85"
                            style={{
                                backgroundColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)",
                                color: p.text,
                            }}
                        >
                            {avatarUrl ? (
                                <img src={thumbnailUrl(avatarUrl)} alt="" className="size-3.5 rounded-full object-cover object-top" />
                            ) : (
                                <User className="size-3 opacity-60" />
                            )}
                            <span className="max-w-[72px] truncate">{charName}</span>
                            <X className="size-2.5 opacity-45 transition group-hover/char:opacity-100" />
                        </button>
                    );
                })}

                <Popover trigger="click" placement="bottomLeft" content={popoverContent}>
                    <button
                        type="button"
                        className="inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-full border border-dashed px-2 text-[11px] font-medium transition hover:opacity-100"
                        style={{
                            borderColor: isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.18)",
                            color: p.muted,
                        }}
                    >
                        <UserPlus className="size-3" />
                        <span>角色</span>
                    </button>
                </Popover>
            </div>
        );
    };

    const renderShotMetaPopover = (row: CanvasStoryboardRow, triggerEl: React.ReactNode) => (
        <Popover
            trigger="click"
            placement="bottomLeft"
            content={
                <div {...stopDrag} className="w-[276px] space-y-3 p-0.5">
                    <SettingsSection title="景别">
                        <div className="grid grid-cols-5 gap-[5px]">
                            {SHOT_SIZES.map((s) => (
                                <SettingsOptionTile
                                    key={s}
                                    selected={row.shotSize === s}
                                    onClick={() => updateRow(row.id, { shotSize: s })}
                                    className="!h-8 !px-0 !text-[11.5px]"
                                >
                                    {s}
                                </SettingsOptionTile>
                            ))}
                        </div>
                    </SettingsSection>
                    <SettingsSection title="运镜">
                        <div className="grid grid-cols-4 gap-[5px]">
                            {CAMERA_MOVES.map((m) => (
                                <SettingsOptionTile
                                    key={m}
                                    selected={(row.cameraMove || "固定") === m}
                                    onClick={() => updateRow(row.id, { cameraMove: m })}
                                    className="!h-8 !px-0 !text-[11.5px]"
                                >
                                    {m}
                                </SettingsOptionTile>
                            ))}
                        </div>
                    </SettingsSection>
                    <SettingsSection title="时长">
                        <SlidingTabs
                            size="sm"
                            fullWidth
                            value={String(row.durationSec)}
                            onChange={(v) => updateRow(row.id, { durationSec: Number(v) })}
                            items={DURATIONS.map((sec) => ({ key: String(sec), label: `${sec}s` }))}
                        />
                    </SettingsSection>
                </div>
            }
        >
            {triggerEl}
        </Popover>
    );

    const handleCopyScreenplay = async () => {
        const lines = [`# ${sceneTitle || "未命名场次"}（${rows.length} 镜 · ${totalDuration}s）`, ""];
        for (const r of rows) {
            const firstChar = characterNodes.find((c) => (r.characterNodeIds || []).includes(c.id));
            const speaker = firstChar?.metadata?.characterProfile?.name || firstChar?.title || "旁白";
            lines.push(`## ${r.shotNumber}  ${r.shotSize} · ${r.cameraMove || "固定"} · ${r.durationSec}s`);
            if (r.prompt.trim()) lines.push(r.prompt.trim());
            if (r.dialogue?.trim()) lines.push(`> **${speaker}**：${r.dialogue.trim()}`);
            lines.push("");
        }
        try {
            await navigator.clipboard.writeText(lines.join("\n"));
            message.success("已复制剧本");
        } catch {
            message.error("复制失败");
        }
    };

    const renderRowBadges = (row: CanvasStoryboardRow) => (
        <div className="flex flex-wrap items-center gap-1.5">
            {/* 景别 */}
            <Popover
                trigger="click"
                placement="bottomLeft"
                content={
                    <div {...stopDrag} className="flex items-center gap-1">
                        {SHOT_SIZES.map((s) => {
                            const active = row.shotSize === s;
                            return (
                                <button
                                    key={s}
                                    type="button"
                                    onClick={() => updateRow(row.id, { shotSize: s })}
                                    className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition"
                                    style={{
                                        backgroundColor: active ? (isDark ? "#fafafa" : "#171717") : "transparent",
                                        color: active ? (isDark ? "#171717" : "#ffffff") : theme.node.text,
                                    }}
                                >
                                    {s}
                                </button>
                            );
                        })}
                    </div>
                }
            >
                <button
                    type="button"
                    className="inline-flex h-[22px] cursor-pointer items-center rounded-md px-2 text-[11px] font-medium transition hover:opacity-85"
                    style={{ background: isDark ? "rgba(255,255,255,0.085)" : "rgba(0,0,0,0.06)", color: theme.node.text }}
                >
                    {row.shotSize}
                </button>
            </Popover>

            {/* 运镜 */}
            <Popover
                trigger="click"
                placement="bottomLeft"
                content={
                    <div {...stopDrag} className="flex items-center gap-1">
                        {CAMERA_MOVES.map((m) => {
                            const active = (row.cameraMove || "固定") === m;
                            return (
                                <button
                                    key={m}
                                    type="button"
                                    onClick={() => updateRow(row.id, { cameraMove: m })}
                                    className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition"
                                    style={{
                                        backgroundColor: active ? (isDark ? "#fafafa" : "#171717") : "transparent",
                                        color: active ? (isDark ? "#171717" : "#ffffff") : theme.node.text,
                                    }}
                                >
                                    {m}
                                </button>
                            );
                        })}
                    </div>
                }
            >
                <button
                    type="button"
                    className="inline-flex h-[22px] cursor-pointer items-center rounded-md px-2 text-[11px] font-medium transition hover:opacity-85"
                    style={{ background: isDark ? "rgba(255,255,255,0.065)" : "rgba(0,0,0,0.045)", color: theme.node.muted }}
                >
                    {row.cameraMove || "固定"}
                </button>
            </Popover>

            {/* 时长 */}
            <div className="flex h-[22px] items-center rounded-md p-0.5" style={{ background: isDark ? "rgba(255,255,255,0.055)" : "rgba(0,0,0,0.045)" }}>
                {DURATIONS.map((sec) => {
                    const active = row.durationSec === sec;
                    return (
                        <button
                            key={sec}
                            type="button"
                            onClick={() => updateRow(row.id, { durationSec: sec })}
                            className="cursor-pointer rounded px-1.5 py-px font-mono text-[10.5px] font-medium leading-none transition"
                            style={{
                                backgroundColor: active ? (isDark ? "#fafafa" : "#171717") : "transparent",
                                color: active ? (isDark ? "#171717" : "#ffffff") : theme.node.muted,
                            }}
                        >
                            {sec}s
                        </button>
                    );
                })}
            </div>

            {renderCharacterPicker(row)}

            {(() => {
                const hasVoiceRef = (row.characterNodeIds || []).some((cid) =>
                    Boolean(characterNodes.find((n) => n.id === cid)?.metadata?.characterProfile?.voiceUrl),
                );
                if (!hasVoiceRef || !vidSpec?.refs?.framesExclusive || vidSpec?.refs?.firstLastOnly) return null;
                const eff = resolveEffectiveStoryboardVideoMode({
                    preferredMode: vidRefMode,
                    hasRefAudio: true,
                    spec: vidSpec,
                    rowModeOverride: row.videoRefMode,
                });
                return (
                    <Tooltip
                        title={
                            eff.sendRefAudio
                                ? "已自动切为参考模式以保留音色（点击改回锁首帧并跳过参考音）"
                                : "已锁定首帧并跳过参考音（点击切回音色参考）"
                        }
                    >
                        <button
                            type="button"
                            onClick={() => updateRow(row.id, { videoRefMode: eff.sendRefAudio ? "fl" : "ref" })}
                            className="inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-md border px-1.5 text-[10.5px] font-medium transition hover:opacity-90"
                            style={{
                                borderColor: eff.sendRefAudio
                                    ? isDark
                                        ? "rgba(96,165,250,0.34)"
                                        : "rgba(37,99,235,0.28)"
                                    : isDark
                                      ? "rgba(255,255,255,0.12)"
                                      : "rgba(0,0,0,0.1)",
                                backgroundColor: eff.sendRefAudio
                                    ? isDark
                                        ? "rgba(59,130,246,0.14)"
                                        : "rgba(59,130,246,0.08)"
                                    : isDark
                                      ? "rgba(255,255,255,0.05)"
                                      : "rgba(0,0,0,0.04)",
                                color: eff.sendRefAudio ? (isDark ? "#93c5fd" : "#1d4ed8") : theme.node.muted,
                            }}
                        >
                            {eff.sendRefAudio ? <Volume2 className="size-2.5" /> : <Lock className="size-2.5" />}
                            <span>{eff.sendRefAudio ? "音色参考" : "锁首帧"}</span>
                        </button>
                    </Tooltip>
                );
            })()}
        </div>
    );

    const renderDeleteButton = (row: CanvasStoryboardRow, iconSize = "size-3.5", btnSize = "size-6") => {
        if (rows.length <= 1) return null;
        const btn = (
            <button
                type="button"
                onClick={rowHasContent(row) ? undefined : () => removeRow(row.id)}
                aria-label="删除镜次"
                className={`grid ${btnSize} cursor-pointer place-items-center rounded-md transition hover:text-red-500`}
            >
                <Trash2 className={iconSize} />
            </button>
        );
        if (!rowHasContent(row)) return btn;
        return (
            <Popconfirm
                title={`删除 ${row.shotNumber}？`}
                okText="删除"
                cancelText="取消"
                okButtonProps={{ danger: true, type: "primary", autoInsertSpace: false, style: { color: "#ffffff" } }}
                cancelButtonProps={{ autoInsertSpace: false }}
                onConfirm={() => removeRow(row.id)}
            >
                {btn}
            </Popconfirm>
        );
    };

    const renderDialogueCheck = (row: CanvasStoryboardRow) => {
        const est = estimateDialogueSec(row.dialogue);
        if (est <= row.durationSec) return null;
        const target = nextFitDuration(est);
        return (
            <Tooltip title={`按约 3.5 字/秒估算需 ${est}s，点击设为 ${target}s`}>
                <button
                    type="button"
                    onClick={() => updateRow(row.id, { durationSec: target })}
                    className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 font-mono text-[10px] font-medium transition hover:opacity-90"
                    style={{
                        backgroundColor: isDark ? "rgba(245,158,11,0.16)" : "rgba(245,158,11,0.14)",
                        color: isDark ? "#fbbf24" : "#b45309",
                    }}
                >
                    <AlertTriangle className="size-2.5" />
                    <span>≈{est}s</span>
                </button>
            </Tooltip>
        );
    };

    const dragProps = (rowId: string) => ({
        draggable: true,
        onDragStart: (e: React.DragEvent) => {
            setDragRowId(rowId);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", rowId);
        },
        onDragOver: (e: React.DragEvent) => {
            if (!dragRowId || dragRowId === rowId) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            setDragOverRowId(rowId);
        },
        onDragLeave: () => {
            if (dragOverRowId === rowId) setDragOverRowId(null);
        },
        onDrop: (e: React.DragEvent) => {
            e.preventDefault();
            const src = dragRowId || e.dataTransfer.getData("text/plain");
            reorderRows(src, rowId);
            setDragRowId(null);
            setDragOverRowId(null);
        },
        onDragEnd: () => {
            setDragRowId(null);
            setDragOverRowId(null);
        },
    });

    const renderSelectCheckbox = (rowId: string) => {
        const checked = validSelected.includes(rowId);
        return (
            <button
                type="button"
                aria-label={checked ? "取消选择" : "选择镜次"}
                onClick={(e) => {
                    e.stopPropagation();
                    toggleSelectRow(rowId);
                }}
                className={`grid size-4 shrink-0 cursor-pointer place-items-center rounded-[5px] border transition ${
                    checked ? "opacity-100" : "opacity-55 group-hover:opacity-95"
                }`}
                style={{
                    borderColor: checked ? (isDark ? "#fafafa" : "#171717") : isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.2)",
                    backgroundColor: checked ? (isDark ? "#fafafa" : "#171717") : "transparent",
                    color: checked ? (isDark ? "#171717" : "#ffffff") : "transparent",
                }}
            >
                <Check className="size-2.5 stroke-[3]" />
            </button>
        );
    };

    const paramsPopoverContent = (
        <div {...stopDrag} className="w-[308px] space-y-3 p-0.5" style={{ color: p.text }}>
            <SettingsSegmented<ParamTab>
                value={paramsTab}
                onChange={setParamsTab}
                items={[
                    { key: "image", label: "首帧参数" },
                    { key: "video", label: "视频参数" },
                ]}
            />
            {paramsTab === "image" ? (
                <div className="space-y-3">
                    {config ? (
                        <SettingsSection title="生图模型">
                            <ModelPicker
                                modelScope="builtin"
                                plainLabel
                                config={config}
                                value={effectiveImgModel}
                                onChange={(next) => {
                                    setImgModel(next);
                                    persistParams({ imageModel: next });
                                }}
                                capability="image"
                                onMissingConfig={onMissingConfig}
                                fullWidth
                            />
                        </SettingsSection>
                    ) : null}
                    <SettingsSection title="画面比例">
                        <div className="grid grid-cols-3 gap-[5px]">
                            {imgAspectOptions.map((ratio) => {
                                const box = parseRatioPreview(ratio);
                                return (
                                    <SettingsAspectTile
                                        key={ratio}
                                        selected={activeImgRatio === ratio}
                                        label={formatRatioLabel(ratio)}
                                        ratioWidth={box.width}
                                        ratioHeight={box.height}
                                        compact
                                        onClick={() => {
                                            setImgRatio(ratio);
                                            persistParams({ imageRatio: ratio });
                                        }}
                                    />
                                );
                            })}
                        </div>
                    </SettingsSection>
                    {imgResOptions && imgResOptions.length > 0 ? (
                        <SettingsSection title="分辨率">
                            <SlidingTabs
                                size="sm"
                                fullWidth
                                value={activeImgRes}
                                onChange={(next) => {
                                    setImgResolution(next);
                                    persistParams({ imageResolution: next });
                                }}
                                items={imgResOptions.map((item) => ({ key: item.value, label: item.label }))}
                            />
                        </SettingsSection>
                    ) : null}
                    {singleFramePoints != null ? (
                        <div className="flex items-center justify-between border-t pt-2 text-[11px]" style={{ borderColor: p.divider, color: p.muted }}>
                            <span>单镜首帧</span>
                            <span className="inline-flex items-center gap-1 font-medium tabular-nums" style={{ color: p.text }}>
                                <CreditSymbol className="text-[11px] leading-none" />
                                {singleFramePoints}
                            </span>
                        </div>
                    ) : null}
                </div>
            ) : (
                <div className="space-y-3">
                    {config ? (
                        <SettingsSection title="视频模型">
                            <ModelPicker
                                modelScope="builtin"
                                plainLabel
                                config={config}
                                value={effectiveVidModel}
                                onChange={(next) => {
                                    setVidModel(next);
                                    persistParams({ videoModel: next });
                                }}
                                capability="video"
                                onMissingConfig={onMissingConfig}
                                fullWidth
                            />
                        </SettingsSection>
                    ) : null}
                    <SettingsSection title="画面比例">
                        <div className="grid grid-cols-3 gap-[5px]">
                            {vidRatioOptions.map((ratio) => {
                                const box = parseRatioPreview(ratio);
                                return (
                                    <SettingsAspectTile
                                        key={ratio}
                                        selected={activeVidRatio === ratio}
                                        label={formatRatioLabel(ratio)}
                                        ratioWidth={box.width}
                                        ratioHeight={box.height}
                                        compact
                                        onClick={() => {
                                            setVidRatio(ratio);
                                            persistParams({ videoRatio: ratio });
                                        }}
                                    />
                                );
                            })}
                        </div>
                    </SettingsSection>
                    {vidResOptions && vidResOptions.length > 0 ? (
                        <SettingsSection title="分辨率">
                            <SlidingTabs
                                size="sm"
                                fullWidth
                                value={activeVidRes}
                                onChange={(next) => {
                                    setVidResolution(next);
                                    persistParams({ videoResolution: next });
                                }}
                                items={vidResOptions.map((r) => ({ key: r, label: r }))}
                            />
                        </SettingsSection>
                    ) : null}
                    {!vidSpec?.refs?.firstLastOnly ? (
                        <SettingsSection title="生成模式">
                            <SettingsSegmented<StoryboardVideoRefMode>
                                value={vidRefMode}
                                items={[
                                    { key: "fl", label: "首帧锁定" },
                                    { key: "ref", label: "参考生成" },
                                ]}
                                onChange={(next) => {
                                    setVidRefMode(next);
                                    persistParams({ videoRefMode: next });
                                }}
                            />
                        </SettingsSection>
                    ) : null}
                    {vidSpec?.advanced?.seed || vidSpec?.advanced?.martialArts || vidSpec?.advanced?.motionSpeed ? (
                        <div className="border-t pt-2" style={{ borderColor: p.divider }}>
                            <button
                                type="button"
                                onClick={() => setVidAdvancedOpen((prev) => !prev)}
                                className="flex w-full cursor-pointer items-center justify-between py-0.5 text-[11px] font-medium transition hover:opacity-90"
                                style={{ color: p.muted }}
                            >
                                <span>高级参数</span>
                                {vidAdvancedOpen ? <ChevronDown className="size-3.5 opacity-70" /> : <ChevronRight className="size-3.5 opacity-70" />}
                            </button>
                            {vidAdvancedOpen ? (
                                <div className="mt-2 space-y-1.5">
                                    {vidSpec?.advanced?.seed ? (() => {
                                        const seedNum = Math.floor(Number(vidSeed));
                                        const isRandom = !Number.isFinite(seedNum) || seedNum < 0;
                                        return (
                                            <>
                                                <SettingsSwitchRow
                                                    surface
                                                    label="随机种子"
                                                    checked={isRandom}
                                                    onChange={(checked) => {
                                                        const next = checked ? "-1" : String(Math.floor(Math.random() * 2147483647));
                                                        setVidSeed(next);
                                                        persistParams({ videoSeed: next });
                                                    }}
                                                />
                                                {!isRandom ? (
                                                    <SettingsNumberBox
                                                        value={seedNum}
                                                        min={0}
                                                        max={9007199254740991}
                                                        onChange={(val) => {
                                                            const next = String(Math.max(0, Math.min(9007199254740991, Math.floor(Number(val) || 0))));
                                                            setVidSeed(next);
                                                            persistParams({ videoSeed: next });
                                                        }}
                                                    />
                                                ) : null}
                                            </>
                                        );
                                    })() : null}
                                    {vidSpec?.advanced?.martialArts ? (
                                        <SettingsSwitchRow
                                            surface
                                            label="武打增强"
                                            checked={vidMartialArts}
                                            onChange={(checked) => {
                                                setVidMartialArts(checked);
                                                persistParams({ videoMartialArts: checked });
                                            }}
                                        />
                                    ) : null}
                                    {vidSpec?.advanced?.motionSpeed && vidMartialArts ? (
                                        <div className="flex items-center gap-2">
                                            <span className="shrink-0 text-[11px]" style={{ color: p.faint }}>
                                                运动速度
                                            </span>
                                            <SettingsNumberBox
                                                value={vidMotionSpeed}
                                                min={vidSpec.advanced.motionSpeed.min}
                                                max={vidSpec.advanced.motionSpeed.max}
                                                step={vidSpec.advanced.motionSpeed.step}
                                                onChange={(val) => {
                                                    setVidMotionSpeed(val);
                                                    persistParams({ videoMotionSpeed: val });
                                                }}
                                            />
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                    {creditsEnabled && priceRules.length > 0 && effectiveVidModel ? (
                        <div className="flex items-center justify-between border-t pt-2 text-[11px]" style={{ borderColor: p.divider, color: p.muted }}>
                            <span>单镜 5s / 10s</span>
                            <span className="inline-flex items-center gap-1 font-medium tabular-nums" style={{ color: p.text }}>
                                <CreditSymbol className="text-[11px] leading-none" />
                                {estimateVideoPoints(priceRules, effectiveVidModel, activeVidRes || undefined, 5)} /{" "}
                                {estimateVideoPoints(priceRules, effectiveVidModel, activeVidRes || undefined, 10)}
                            </span>
                        </div>
                    ) : null}
                </div>
            )}
        </div>
    );

    return (
        <>
            <div className="flex h-full w-full flex-col overflow-hidden rounded-[inherit]" style={{ background: theme.node.fill, color: theme.node.text }}>
                {/* ── 顶栏：/studio 下固定「剧本分镜」+ 时长胶囊在左、三视图切换在右 ── */}
                <div
                    className="flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4"
                    style={{ borderColor: theme.node.stroke, background: theme.node.panel }}
                >
                    <div className="flex min-w-0 items-center gap-2">
                        <LayoutList className="size-4 shrink-0 opacity-65" />
                        {hideHeaderActions ? (
                            <span className="shrink-0 text-[13.5px] font-semibold tracking-tight" style={{ color: theme.node.text }}>
                                剧本分镜
                            </span>
                        ) : (
                            <input
                                {...stopDrag}
                                type="text"
                                value={sceneTitle}
                                onChange={(e) => onConfigChange(node.id, { storyboardScene: e.target.value })}
                                placeholder="未命名场次"
                                className="w-36 min-w-0 bg-transparent text-[13.5px] font-semibold tracking-tight outline-none placeholder:opacity-45"
                                style={{ color: theme.node.text }}
                            />
                        )}
                        <span
                            className="shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums"
                            style={{ background: isDark ? "rgba(255,255,255,0.065)" : "rgba(0,0,0,0.05)", color: theme.node.muted }}
                        >
                            {rows.length}镜 · {totalDuration}s
                        </span>
                    </div>

                    <div {...stopDrag} className="shrink-0">
                        <SlidingTabs<StoryboardView>
                            size="sm"
                            value={viewMode}
                            onChange={setViewMode}
                            items={[
                                { key: "list", label: "分镜", icon: <LayoutList className="size-3" /> },
                                { key: "grid", label: "故事板", icon: <LayoutGrid className="size-3" /> },
                                { key: "screenplay", label: "剧本", icon: <ScrollText className="size-3" /> },
                            ]}
                        />
                    </div>

                    {hideHeaderActions || (!userFeatures.textGen && !userFeatures.shortFilm) ? null : (
                        <div {...stopDrag} className="flex shrink-0 items-center gap-1.5">
                            {userFeatures.textGen ? (
                                <button
                                    type="button"
                                    onClick={() => setSplitOpen(true)}
                                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-85"
                                    style={{ backgroundColor: subtleBtnBg, color: theme.node.text }}
                                >
                                    <Sparkles className="size-3" />
                                    <span>AI 拆镜</span>
                                </button>
                            ) : null}
                            {userFeatures.shortFilm ? (
                                <button
                                    type="button"
                                    disabled={composableCount < 1 && readyFrameIds.length < 1}
                                    onClick={() => onOpenShortFilm(node.id)}
                                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border px-2.5 text-xs font-medium transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-35"
                                    style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                                >
                                    <Film className="size-3.5" />
                                    <span>合成短片</span>
                                </button>
                            ) : null}
                        </div>
                    )}
                </div>

                {/* ── 主体区域 ── */}
                <div
                    data-canvas-no-zoom
                    className={`thin-scrollbar min-h-0 flex-1 ${layout === "split" && viewMode === "list" ? "overflow-hidden" : "overflow-y-auto"}`}
                    onMouseDown={(e) => e.stopPropagation()}
                    onPointerDown={(e) => e.stopPropagation()}
                    onWheel={(e) => e.stopPropagation()}
                >
                    {viewMode === "list" ? (
                        layout === "split" ? (
                            <StoryboardSplitView
                                rows={rows}
                                activeRowId={activeSplitRowId}
                                onActiveRowChange={setActiveSplitRowId}
                                validSelected={validSelected}
                                dragRowId={dragRowId}
                                dragOverRowId={dragOverRowId}
                                dragProps={dragProps}
                                renderSelectCheckbox={renderSelectCheckbox}
                                characterNodes={characterNodes}
                                mediaModeByRow={mediaModeByRow}
                                setMediaModeByRow={setMediaModeByRow}
                                canCancelVideo={canCancelVideo}
                                vidRefMode={vidRefMode}
                                vidSpec={vidSpec}
                                canGenImage={userFeatures.imageGen}
                                canGenVideo={userFeatures.videoGen}
                                onUpdateRow={updateRow}
                                onDuplicateRow={duplicateRow}
                                onRemoveRow={removeRow}
                                onRunSingleFrame={(rowId) => triggerRunFrames([rowId])}
                                onRunSingleVideo={(rowId) => triggerRunVideos([rowId])}
                                onCancelFrame={(rowId) => cancelFrames(rowId)}
                                onCancelVideo={(rowId) => cancelVideos(rowId)}
                                onOpenFramePreview={openFramePreview}
                                onZoomVideo={(url, title) => setZoomVideo({ url, title })}
                            />
                        ) : (
                        rows.map((row) => {
                            const isFrameBusy = row.frameStatus === "loading";
                            const isVideoBusy = row.videoStatus === "loading";
                            const isSelected = validSelected.includes(row.id);
                            const isDropTarget = dragOverRowId === row.id && dragRowId !== row.id;
                            return (
                                <div
                                    key={row.id}
                                    {...dragProps(row.id)}
                                    className="group flex items-center gap-3 border-b px-3.5 py-3 transition hover:bg-black/[0.02] dark:hover:bg-white/[0.025]"
                                    style={{
                                        borderColor: theme.node.stroke,
                                        backgroundColor: isSelected ? (isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.025)") : undefined,
                                        opacity: dragRowId === row.id ? 0.45 : 1,
                                        boxShadow: isDropTarget ? "inset 0 2px 0 0 #3b82f6" : undefined,
                                    }}
                                >
                                    {/* 勾选 + 拖拽手柄 */}
                                    <div className="flex w-5 shrink-0 flex-col items-center justify-center gap-2.5">
                                        {renderSelectCheckbox(row.id)}
                                        <span className="cursor-grab opacity-45 transition hover:opacity-90 active:cursor-grabbing">
                                            <GripVertical className="size-3.5" />
                                        </span>
                                    </div>

                                    {/* 16:9 大首帧（176×99px 与右侧三行内容上下齐平） */}
                                    <div className="w-[176px] shrink-0">{renderMediaSlot(row, "h-[99px] w-full", 9)}</div>

                                    {/* 右侧信息与编辑（min-h-[99px] 与左侧首帧严格对齐） */}
                                    <div className="flex min-h-[99px] min-w-0 flex-1 flex-col justify-between gap-1.5 py-0.5">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            {renderRowBadges(row)}
                                            <div className="flex items-center gap-0.5 opacity-65 transition group-hover:opacity-100">
                                                {!userFeatures.imageGen ? null : isFrameBusy ? (
                                                    <button
                                                        type="button"
                                                        onClick={() => cancelFrames(row.id)}
                                                        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-[#ef4444] transition hover:bg-red-500/10"
                                                    >
                                                        <Square className="size-2.5 fill-current" />
                                                        <span>取消</span>
                                                    </button>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        disabled={!row.prompt.trim()}
                                                        onClick={() => triggerRunFrames([row.id])}
                                                        aria-label="生成首帧"
                                                        title="生成首帧"
                                                        className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/5 disabled:opacity-25 dark:hover:bg-white/10"
                                                    >
                                                        <Clapperboard className="size-3.5" />
                                                    </button>
                                                )}
                                                {row.frameUrl && userFeatures.videoGen ? (
                                                    isVideoBusy ? (
                                                        canCancelVideo ? (
                                                            <button
                                                                type="button"
                                                                onClick={() => cancelVideos(row.id)}
                                                                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-[#ef4444] transition hover:bg-red-500/10"
                                                            >
                                                                <Square className="size-2.5 fill-current" />
                                                                <span>取消</span>
                                                            </button>
                                                        ) : (
                                                            <Tooltip title="生成中无法取消，失败自动退积分">
                                                                <span className="inline-flex h-6 items-center gap-1 px-1.5 text-[10.5px] opacity-60">
                                                                    <LoaderCircle className="size-3 animate-spin" />
                                                                </span>
                                                            </Tooltip>
                                                        )
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={() => triggerRunVideos([row.id])}
                                                            aria-label="生成视频"
                                                            title="生成视频"
                                                            className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/5 dark:hover:bg-white/10"
                                                        >
                                                            <Video className="size-3.5" />
                                                        </button>
                                                    )
                                                ) : null}
                                                <button
                                                    type="button"
                                                    onClick={() => duplicateRow(row.id)}
                                                    aria-label="复制镜次"
                                                    title="复制镜次"
                                                    className="grid size-6 cursor-pointer place-items-center rounded-md transition hover:bg-black/5 dark:hover:bg-white/10"
                                                >
                                                    <Copy className="size-3" />
                                                </button>
                                                {renderDeleteButton(row)}
                                            </div>
                                        </div>

                                        <textarea
                                            rows={1}
                                            value={row.prompt}
                                            onChange={(e) => updateRow(row.id, { prompt: e.target.value })}
                                            placeholder="画面描述：主体动作、机位构图、光影氛围…"
                                            className="min-h-[26px] w-full resize-none rounded-md bg-transparent px-1.5 py-1 text-[12.5px] leading-[1.55] outline-none transition placeholder:opacity-50 focus:bg-black/[0.03] dark:focus:bg-white/[0.045]"
                                            style={{ color: theme.node.text, fieldSizing: "content" } as React.CSSProperties}
                                        />

                                        <div className="flex items-start gap-1.5 px-1.5">
                                            <MessageSquareQuote className="mt-1 size-3 shrink-0 opacity-50" />
                                            <textarea
                                                rows={1}
                                                value={row.dialogue || ""}
                                                onChange={(e) => updateRow(row.id, { dialogue: e.target.value })}
                                                placeholder="台词 / 旁白（生视频时自动带入角色口型与语音）"
                                                className="min-h-[22px] min-w-0 flex-1 resize-none bg-transparent text-[11.5px] leading-[1.5] outline-none placeholder:opacity-45"
                                                style={{ color: theme.node.muted, fieldSizing: "content" } as React.CSSProperties}
                                            />
                                            {renderDialogueCheck(row)}
                                        </div>
                                    </div>
                                </div>
                            );
                        })
                        )
                    ) : viewMode === "grid" ? (
                        <div className="grid auto-rows-fr grid-cols-2 gap-3 p-3.5 lg:grid-cols-3">
                            {rows.map((row) => {
                                const isSelected = validSelected.includes(row.id);
                                const isDropTarget = dragOverRowId === row.id && dragRowId !== row.id;
                                return (
                                    <div
                                        key={row.id}
                                        {...dragProps(row.id)}
                                        className="group flex h-full flex-col gap-2 rounded-[12px] p-2.5 transition"
                                        style={{
                                            backgroundColor: panelBg,
                                            opacity: dragRowId === row.id ? 0.45 : 1,
                                            outline: isDropTarget
                                                ? "1.5px solid #3b82f6"
                                                : isSelected
                                                  ? `1.5px solid ${isDark ? "rgba(255,255,255,0.65)" : "#171717"}`
                                                  : undefined,
                                        }}
                                    >
                                        {renderMediaSlot(row, "aspect-video w-full", 8)}

                                        {/* 单行集成：勾选 + 可点击景别/运镜/时长 + 紧凑角色叠标 */}
                                        <div className="flex items-center justify-between gap-1.5">
                                            <div className="flex min-w-0 items-center gap-1.5">
                                                {renderSelectCheckbox(row.id)}
                                                {renderShotMetaPopover(
                                                    row,
                                                    <button
                                                        type="button"
                                                        className="inline-flex h-5 min-w-0 cursor-pointer items-center truncate rounded-md px-1.5 text-[10.5px] font-medium transition hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                                                        style={{ color: p.text }}
                                                    >
                                                        {row.shotSize} · {row.cameraMove || "固定"} · {row.durationSec}s
                                                    </button>,
                                                )}
                                            </div>
                                            {renderCharacterPicker(row, true)}
                                        </div>

                                        {/* 画面描述（自适应高度，完整阅读） */}
                                        <textarea
                                            rows={1}
                                            value={row.prompt}
                                            onChange={(e) => updateRow(row.id, { prompt: e.target.value })}
                                            placeholder="画面描述…"
                                            className="min-h-[34px] w-full resize-none rounded-[7px] bg-transparent px-1.5 py-0.5 text-[11.5px] leading-[1.5] outline-none transition placeholder:opacity-45 focus:bg-black/[0.04] dark:focus:bg-white/[0.05]"
                                            style={{ color: theme.node.text, fieldSizing: "content" } as React.CSSProperties}
                                        />

                                        {/* 底部对齐：多行完整可编辑台词 + 语速提醒 + 轻量操作 */}
                                        <div
                                            className="mt-auto space-y-1 border-t pt-1.5"
                                            style={{ borderColor: isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)" }}
                                        >
                                            <div className="flex items-start gap-1.5 px-0.5">
                                                <MessageSquareQuote className="mt-1 size-3 shrink-0 opacity-45" />
                                                <textarea
                                                    rows={1}
                                                    value={row.dialogue || ""}
                                                    onChange={(e) => updateRow(row.id, { dialogue: e.target.value })}
                                                    placeholder="台词…"
                                                    className="min-h-[20px] min-w-0 flex-1 resize-none bg-transparent text-[11px] italic leading-[1.45] outline-none placeholder:opacity-40"
                                                    style={{ color: p.muted, fieldSizing: "content" } as React.CSSProperties}
                                                />
                                            </div>
                                            <div className="flex items-center justify-between gap-1 px-0.5">
                                                <div>{renderDialogueCheck(row)}</div>
                                                <div className="flex shrink-0 items-center gap-0.5 opacity-45 transition group-hover:opacity-100">
                                                    <button
                                                        type="button"
                                                        onClick={() => duplicateRow(row.id)}
                                                        aria-label="复制"
                                                        title="复制镜次"
                                                        className="grid size-5 cursor-pointer place-items-center rounded transition hover:bg-black/5 dark:hover:bg-white/10"
                                                    >
                                                        <Copy className="size-3" />
                                                    </button>
                                                    {renderDeleteButton(row, "size-3", "size-5")}
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        /* 电影拍摄剧本纸视图：居中软底稿纸 + 场次标题与一键复制 + 左缘精准对齐的动作/对白 */
                        <div className="px-5 py-4">
                            <div
                                className="mx-auto max-w-[700px] rounded-[14px] px-7 py-5"
                                style={{
                                    backgroundColor: isDark ? "rgba(255,255,255,0.032)" : "#fafafb",
                                    border: `1px solid ${isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)"}`,
                                }}
                            >
                                <div
                                    className="mb-4 flex items-end justify-between gap-3 border-b pb-3"
                                    style={{ borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)" }}
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="font-mono text-[10px] tracking-[0.12em] uppercase" style={{ color: p.faint }}>
                                            SCENE · {rows.length} SHOTS · {totalDuration}S
                                        </div>
                                        <input
                                            type="text"
                                            value={sceneTitle}
                                            onChange={(e) => onConfigChange(node.id, { storyboardScene: e.target.value })}
                                            placeholder="未命名场次"
                                            className="mt-1 w-full bg-transparent text-[19px] font-semibold tracking-tight outline-none"
                                            style={{ color: p.text }}
                                        />
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => void handleCopyScreenplay()}
                                        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2.5 text-[11px] font-medium transition hover:opacity-90"
                                        style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                    >
                                        <Copy className="size-3" />
                                        <span>复制剧本</span>
                                    </button>
                                </div>

                                <div className="divide-y" style={{ borderColor: isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)" }}>
                                    {rows.map((row) => {
                                        const firstChar = characterNodes.find((c) => (row.characterNodeIds || []).includes(c.id));
                                        const speakerName = firstChar?.metadata?.characterProfile?.name || firstChar?.title || "旁白";
                                        return (
                                            <div key={row.id} className="group/script py-3.5 first:pt-1 last:pb-1">
                                                {/* 镜次 Slugline：镜号 + 可改景别运镜时长 + 悬停快捷操作 */}
                                                <div className="mb-2 flex items-center justify-between gap-2">
                                                    <div className="flex min-w-0 items-center gap-2">
                                                        <span
                                                            className="rounded px-1.5 py-0.5 font-mono text-[10.5px] font-semibold leading-none"
                                                            style={{ backgroundColor: subtleBtnBg, color: p.text }}
                                                        >
                                                            {row.shotNumber}
                                                        </span>
                                                        {renderShotMetaPopover(
                                                            row,
                                                            <button
                                                                type="button"
                                                                className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11.5px] font-medium transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                                                                style={{ color: p.muted }}
                                                            >
                                                                {row.shotSize} · {row.cameraMove || "固定"} · {row.durationSec}s
                                                            </button>,
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-1 opacity-0 transition group-hover/script:opacity-100">
                                                        {!row.frameUrl && row.prompt.trim() ? (
                                                            <button
                                                                type="button"
                                                                onClick={() => triggerRunFrames([row.id])}
                                                                className="inline-flex h-5 cursor-pointer items-center rounded px-1.5 text-[10.5px] font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                                                                style={{ color: p.muted }}
                                                            >
                                                                首帧
                                                            </button>
                                                        ) : null}
                                                        <button
                                                            type="button"
                                                            onClick={() => duplicateRow(row.id)}
                                                            aria-label="复制"
                                                            className="grid size-5 cursor-pointer place-items-center rounded transition hover:bg-black/5 dark:hover:bg-white/10"
                                                        >
                                                            <Copy className="size-3" />
                                                        </button>
                                                        {renderDeleteButton(row, "size-3", "size-5")}
                                                    </div>
                                                </div>

                                                {/* 正文与右侧精致缩略图 */}
                                                <div className="flex items-start gap-4">
                                                    <div className="min-w-0 flex-1 space-y-2.5">
                                                        <textarea
                                                            rows={1}
                                                            value={row.prompt}
                                                            onChange={(e) => updateRow(row.id, { prompt: e.target.value })}
                                                            placeholder="描写画面动作、环境光线与构图…"
                                                            className="min-h-[24px] w-full resize-none rounded-md bg-transparent px-0 py-0.5 text-[13px] leading-[1.7] outline-none transition placeholder:opacity-40 focus:bg-black/[0.025] focus:px-1.5 dark:focus:bg-white/[0.04]"
                                                            style={{ color: p.text, fieldSizing: "content" } as React.CSSProperties}
                                                        />

                                                        {/* 经典缩进对白块：说话人与台词严格同左缘对齐 */}
                                                        <div
                                                            className="ml-5 space-y-1 border-l-2 pl-3.5"
                                                            style={{ borderColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)" }}
                                                        >
                                                            <div className="flex items-center gap-2">
                                                                {renderCharacterPicker(row, true)}
                                                                {!firstChar ? null : (
                                                                    <span className="sr-only">{speakerName}</span>
                                                                )}
                                                                {renderDialogueCheck(row)}
                                                            </div>
                                                            <textarea
                                                                rows={1}
                                                                value={row.dialogue || ""}
                                                                onChange={(e) => updateRow(row.id, { dialogue: e.target.value })}
                                                                placeholder="输入台词或旁白…"
                                                                className="min-h-[22px] w-full resize-none rounded-md bg-transparent px-0 py-0.5 text-[12.5px] leading-[1.65] outline-none transition placeholder:opacity-40 focus:bg-black/[0.025] focus:px-1.5 dark:focus:bg-white/[0.04]"
                                                                style={{ color: p.muted, fieldSizing: "content" } as React.CSSProperties}
                                                            />
                                                        </div>
                                                    </div>

                                                    {row.frameUrl ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => openFramePreview(row)}
                                                            className="mt-0.5 block w-[112px] shrink-0 cursor-zoom-in overflow-hidden transition hover:opacity-90"
                                                            style={{ borderRadius: 7, clipPath: "inset(0 round 7px)" }}
                                                        >
                                                            <img
                                                                src={thumbnailUrl(row.frameUrl)}
                                                                alt={row.shotNumber}
                                                                className="aspect-video w-full object-cover"
                                                                style={{ borderRadius: 6 }}
                                                            />
                                                        </button>
                                                    ) : null}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* ── 影棚底栏：+镜次 + 官方内联 ModelPicker（后台自定义名，不显比例）+ 轻参数 Popover + 无图标主按钮 ── */}
                <div
                    {...stopDrag}
                    className="flex h-12 shrink-0 items-center justify-between gap-2 border-t px-3.5"
                    style={{ borderColor: theme.node.stroke, background: theme.node.panel }}
                >
                    <div className="flex min-w-0 items-center gap-1.5">
                        <button
                            type="button"
                            onClick={addRow}
                            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium transition hover:opacity-85"
                            style={{ backgroundColor: subtleBtnBg, color: theme.node.text }}
                        >
                            <Plus className="size-3.5" />
                            <span>镜次</span>
                        </button>

                        <span className="mx-0.5 h-4 w-px shrink-0" style={{ backgroundColor: theme.node.stroke }} />

                        {config ? (
                            <div className="max-w-[216px] min-w-[120px]">
                                <ModelPicker
                                    variant="ghost"
                                    plainLabel
                                    modelScope="builtin"
                                    config={config}
                                    value={effectiveImgModel}
                                    onChange={(next) => {
                                        setImgModel(next);
                                        persistParams({ imageModel: next });
                                    }}
                                    capability="image"
                                    onMissingConfig={onMissingConfig}
                                    className="!h-7 !text-xs"
                                />
                            </div>
                        ) : null}

                        {config ? (
                            <div className="max-w-[216px] min-w-[120px]">
                                <ModelPicker
                                    variant="ghost"
                                    plainLabel
                                    modelScope="builtin"
                                    config={config}
                                    value={effectiveVidModel}
                                    onChange={(next) => {
                                        setVidModel(next);
                                        persistParams({ videoModel: next });
                                    }}
                                    capability="video"
                                    onMissingConfig={onMissingConfig}
                                    className="!h-7 !text-xs"
                                />
                            </div>
                        ) : null}

                        <Popover
                            trigger="click"
                            placement="top"
                            open={paramsOpen}
                            onOpenChange={setParamsOpen}
                            content={paramsPopoverContent}
                        >
                            <button
                                type="button"
                                aria-label="生成参数"
                                title="分辨率与比例"
                                className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-[7px] transition hover:opacity-85"
                                style={{ backgroundColor: paramsOpen ? subtleBtnBg : panelBg, color: p.muted }}
                            >
                                <SlidersHorizontal className="size-3.5" />
                            </button>
                        </Popover>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                        {validSelected.length > 0 ? (
                            <button
                                type="button"
                                onClick={() => setSelectedRowIds([])}
                                className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-100"
                                style={{ color: p.muted }}
                            >
                                已选 {validSelected.length} · 清空
                            </button>
                        ) : null}

                        {/* 生首帧 / 取消生图（无多余图标） */}
                        {!userFeatures.imageGen ? null : loadingFrames ? (
                            <button
                                type="button"
                                onClick={() => cancelFrames()}
                                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[8px] px-3.5 text-xs font-medium text-white transition hover:opacity-90"
                                style={{ backgroundColor: "#dc2626" }}
                            >
                                <LoaderCircle className="size-3 animate-spin" />
                                <span>取消生图</span>
                            </button>
                        ) : (
                            <Tooltip
                                placement="top"
                                title={
                                    totalFramePoints != null
                                        ? frameInsufficient
                                            ? `积分不足：本次需 ${totalFramePoints} 积分，可用 ${creditsBalance}`
                                            : totalFramePoints === 0
                                              ? "本次首帧免费"
                                              : `首帧预计消耗 ${totalFramePoints} 积分（${targetFrameRows.length} 镜）`
                                        : undefined
                                }
                            >
                                <button
                                    type="button"
                                    disabled={!targetFrameRows.length || frameInsufficient}
                                    onClick={() => triggerRunFrames(validSelected.length ? validSelected : undefined)}
                                    className="inline-flex h-8 min-w-[112px] cursor-pointer items-center justify-center gap-1.5 rounded-[8px] border px-3.5 text-xs font-medium leading-none transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                                    style={{
                                        backgroundColor: isDark ? "#fafafa" : "#171717",
                                        borderColor: isDark ? "#fafafa" : "#171717",
                                        color: isDark ? "#171717" : "#ffffff",
                                    }}
                                >
                                    <span className="inline-flex items-center leading-none">{validSelected.length ? `生首帧 (${targetFrameRows.length})` : "生首帧"}</span>
                                    {totalFramePoints != null && targetFrameRows.length > 0 ? (
                                        <span className="inline-flex items-center gap-[2px] text-xs font-medium tabular-nums leading-none opacity-80">
                                            <CreditSymbol className="text-[11px]" />
                                            <span className="inline-flex items-center leading-none">{totalFramePoints}</span>
                                        </span>
                                    ) : null}
                                </button>
                            </Tooltip>
                        )}

                        {/* 生视频：仅本地部署模型支持取消，云端模型只显示禁用态生成中 */}
                        {!userFeatures.videoGen ? null : loadingVideos ? (
                            canCancelVideo ? (
                                <button
                                    type="button"
                                    onClick={() => cancelVideos()}
                                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[8px] px-3.5 text-xs font-medium leading-none text-white transition hover:opacity-90"
                                    style={{ backgroundColor: "#dc2626" }}
                                >
                                    <LoaderCircle className="size-3 animate-spin" />
                                    <span>取消视频</span>
                                </button>
                            ) : (
                                <Tooltip title="生成中无法取消，失败自动退积分">
                                    <button
                                        type="button"
                                        disabled
                                        className="inline-flex h-8 cursor-not-allowed items-center gap-1.5 rounded-[8px] border px-3.5 text-xs font-medium leading-none opacity-65"
                                        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                                    >
                                        <LoaderCircle className="size-3 animate-spin" />
                                        <span>生成中</span>
                                    </button>
                                </Tooltip>
                            )
                        ) : (
                            <Tooltip
                                placement="top"
                                title={
                                    totalVideoPoints != null
                                        ? videoInsufficient
                                            ? `积分不足：本次需 ${totalVideoPoints} 积分，可用 ${creditsBalance}`
                                            : totalVideoPoints === 0
                                              ? "本次视频免费"
                                              : `视频预计消耗 ${totalVideoPoints} 积分（${targetVideoRows.length} 镜）`
                                        : undefined
                                }
                            >
                                <button
                                    type="button"
                                    disabled={!targetVideoRows.length || videoInsufficient}
                                    onClick={() => triggerRunVideos(validSelected.length ? validSelected : undefined)}
                                    className="inline-flex h-8 min-w-[112px] cursor-pointer items-center justify-center gap-1.5 rounded-[8px] border px-3.5 text-xs font-medium leading-none transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-35"
                                    style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                                >
                                    <span className="inline-flex items-center leading-none">{validSelected.length ? `生视频 (${targetVideoRows.length})` : "生视频"}</span>
                                    {totalVideoPoints != null && targetVideoRows.length > 0 ? (
                                        <span className="inline-flex items-center gap-[2px] text-xs font-medium tabular-nums leading-none opacity-75">
                                            <CreditSymbol className="text-[11px]" />
                                            <span className="inline-flex items-center leading-none">{totalVideoPoints}</span>
                                        </span>
                                    ) : null}
                                </button>
                            </Tooltip>
                        )}
                    </div>
                </div>
            </div>

            {/* ── 分镜视频放大预览弹窗（画布与 /studio 通用） ── */}
            <Modal
                title={null}
                open={Boolean(zoomVideo)}
                onCancel={() => setZoomVideo(null)}
                closable={false}
                footer={null}
                width={900}
                centered
                destroyOnHidden
                zIndex={1400}
                styles={{
                    container: { padding: 0, overflow: "hidden", borderRadius: 14, backgroundColor: "#09090b" },
                    body: { padding: 0 },
                }}
            >
                {zoomVideo ? (
                    <div className="relative flex flex-col" data-canvas-no-zoom>
                        <div className="flex items-center justify-between px-4 py-2.5 text-white">
                            <span className="font-mono text-xs font-semibold opacity-90">{zoomVideo.title}</span>
                            <button
                                type="button"
                                aria-label="关闭"
                                onClick={() => setZoomVideo(null)}
                                className="grid size-7 cursor-pointer place-items-center rounded-lg text-white/75 transition hover:bg-white/10 hover:text-white"
                            >
                                <X className="size-4" />
                            </button>
                        </div>
                        <video
                            src={zoomVideo.url}
                            controls
                            autoPlay
                            playsInline
                            className="max-h-[75vh] w-full bg-black object-contain"
                            style={{ colorScheme: "dark" }}
                        />
                    </div>
                ) : null}
            </Modal>

            {/* ── AI 剧本拆镜弹窗（画布专属：保留追加/替换，轻巧无分割线底栏 + 外置积分） ── */}
            <Modal
                title={null}
                open={splitOpen}
                onCancel={() => {
                    if (splitting) handleCancelSplit();
                    setSplitOpen(false);
                }}
                closable={false}
                footer={null}
                width={560}
                centered
                destroyOnHidden
                transitionName=""
                maskTransitionName=""
                styles={{
                    container: { padding: 0, overflow: "hidden", borderRadius: 16 },
                    body: { padding: "16px 18px" },
                }}
            >
                <div className="flex flex-col gap-3" data-canvas-no-zoom>
                    <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                            <span className="flex size-7 items-center justify-center rounded-lg" style={{ background: subtleBtnBg, color: p.text }}>
                                <Sparkles className="size-4" />
                            </span>
                            <span className="text-[15px] font-semibold" style={{ color: p.text }}>
                                剧本拆镜
                            </span>
                        </div>
                        <div className="flex items-center gap-2">
                            <div className="w-[108px]">
                                <SettingsSegmented
                                    value={splitMode}
                                    onChange={(v) => setSplitMode(v as "append" | "replace")}
                                    items={[
                                        { key: "append", label: "追加" },
                                        { key: "replace", label: "替换" },
                                    ]}
                                />
                            </div>
                            <button
                                type="button"
                                aria-label="关闭"
                                onClick={() => {
                                    if (splitting) handleCancelSplit();
                                    setSplitOpen(false);
                                }}
                                className="flex size-7 cursor-pointer items-center justify-center rounded-lg transition-opacity hover:opacity-80"
                                style={{ color: p.muted }}
                            >
                                <X className="size-4" />
                            </button>
                        </div>
                    </div>

                    <Input.TextArea
                        rows={6}
                        value={scriptDraft}
                        onChange={(e) => setScriptDraft(e.target.value)}
                        placeholder="粘贴剧情大纲、对白或画面想法，自动拆为景别 / 运镜 / 时长 / 画面 / 台词…"
                        style={{ resize: "none", backgroundColor: inputBg, borderRadius: 12, padding: "12px 14px", fontSize: 13.5, lineHeight: 1.75 }}
                    />

                    <div className="flex items-center justify-between gap-3 pt-0.5">
                        <div className="min-w-[140px] max-w-[230px]">
                            {config ? (
                                <ModelPicker
                                    variant="ghost"
                                    plainLabel
                                    modelScope="builtin"
                                    config={config}
                                    value={effectiveSplitModel}
                                    onChange={handleSplitModelChange}
                                    capability="text"
                                    onMissingConfig={onMissingConfig}
                                    className="!h-8 !text-xs"
                                />
                            ) : null}
                        </div>

                        <div className="flex items-center gap-2.5">
                            {!splitting && splitPoints != null ? (
                                <Tooltip
                                    placement="top"
                                    title={
                                        splitInsufficient
                                            ? `积分不足：本次需 ${splitPoints} 积分，可用 ${creditsBalance}`
                                            : splitPoints === 0
                                              ? "本次免费"
                                              : `预计消耗 ${splitPoints} 积分`
                                    }
                                >
                                    <span
                                        className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${
                                            splitInsufficient ? "text-[#dc2626]" : splitPoints === 0 ? "opacity-55" : "opacity-75"
                                        }`}
                                    >
                                        <CreditSymbol className="text-[11.5px]" />
                                        <span>{splitPoints}</span>
                                        {splitInsufficient ? <span className="text-[11px]">积分不足</span> : null}
                                    </span>
                                </Tooltip>
                            ) : null}
                            {splitting ? (
                                <Tooltip placement="top" title="点击取消解析">
                                    <Button danger type="primary" autoInsertSpace={false} style={{ color: "#fff" }} icon={<Square className="size-2.5 fill-current" />} onClick={handleCancelSplit}>
                                        <span className="tabular-nums">解析中{splitElapsedSec}s</span>
                                    </Button>
                                </Tooltip>
                            ) : (
                                <Button
                                    type="primary"
                                    autoInsertSpace={false}
                                    disabled={!scriptDraft.trim() || splitInsufficient}
                                    onClick={() => void handleRunAiSplit()}
                                >
                                    解析剧本
                                </Button>
                            )}
                        </div>
                    </div>
                </div>
            </Modal>
        </>
    );
}
